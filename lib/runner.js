import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname as dirnameOf } from 'node:path'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(PLUGIN_ROOT, 'py', 'subs.py')

/**
 * Build the child-process arguments once: the python entry point plus every
 * config value the backend understands. Keeping this in one place is what lets
 * the single `spawn` below serve both the plain and the streaming callers.
 */
function buildArgs(config, argv) {
  const args = [SCRIPT, ...argv]
  if (config.ffmpegPath) args.push('--ffmpeg-path', config.ffmpegPath)
  if (config.modelRoot) args.push('--model-root', config.modelRoot)
  if (config.outDir) args.push('--out-dir', config.outDir)
  if (config.chunk) args.push('--chunk', String(config.chunk))
  if (config.priceInput) args.push('--price-in', String(config.priceInput))
  if (config.priceOutput) args.push('--price-out', String(config.priceOutput))
  if (config.priceCurrency) args.push('--price-currency', String(config.priceCurrency))
  if (config.separate) args.push('--separate')
  if (config.vad === false) args.push('--no-vad')
  if (config.autoRetryVad === false) args.push('--no-auto-retry-vad')
  if (config.autoModel === false) args.push('--no-auto-model')
  if (config.dropNonSpeech === false) args.push('--no-drop-non-speech')
  if (config.hardSubDetect === false) args.push('--no-hard-sub')
  if (config.hardSubFill === false) args.push('--no-hard-sub-fill')
  if (config.dupPolicy) args.push('--dup-policy', String(config.dupPolicy))
  if (config.resplitLong === false) args.push('--no-resplit')
  if (config.bandAuto) args.push('--band-auto')
  if (config.asrMode) args.push('--asr-mode', String(config.asrMode))
  if (config.asrDevice) args.push('--device', String(config.asrDevice))
  if (config.computeType) args.push('--compute-type', String(config.computeType))
  if (config.hardFontRatio) args.push('--hard-font-ratio', String(config.hardFontRatio))
  if (config.hardMaxLines) args.push('--hard-lines', String(config.hardMaxLines))
  if (config.hardBilingual) args.push('--hard-bilingual')
  if (config.wordTimestamps === false) args.push('--no-word-ts')
  if (config.asrMinCoverage !== undefined && config.asrMinCoverage !== null) {
    args.push('--asr-min-coverage', String(config.asrMinCoverage))
  }
  if (config.hardSubRatio !== undefined && config.hardSubRatio !== null) {
    args.push('--hard-sub-ratio', String(config.hardSubRatio))
  }
  if (config.noSpeechThreshold !== undefined && config.noSpeechThreshold !== null) {
    args.push('--no-speech-threshold', String(config.noSpeechThreshold))
  }
  if (config.ocrJpModel) args.push('--ocr-jp-model', config.ocrJpModel)
  if (config.ocrJpDict) args.push('--ocr-jp-dict', config.ocrJpDict)
  return args
}


/**
 * Windows venv launchers fail intermittently with "Unable to create process using
 * <store alias>" when the venv's base is the Microsoft Store Python. Recover by
 * running the real interpreter directly and pointing PYTHONPATH at the venv's
 * site-packages — same packages, no redirector.
 */
function storePythonFallback(python) {
  try {
    const cfg = readFileSync(join(dirnameOf(python), '..', 'pyvenv.cfg'), 'utf8')
    const home = (cfg.match(/^home\s*=\s*(.+)$/m) ?? [])[1]
    if (!home) return null
    const base = join(home.trim(), 'python.exe')
    const site = join(dirnameOf(python), '..', 'Lib', 'site-packages')
    return { python: base, env: { PYTHONPATH: site } }
  } catch {
    return null
  }
}

/** Last complete JSON line of stdout, plus captured stderr tail for diagnosis. */
function parse(stdout, stderr) {
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim().startsWith('{'))
  if (lines.length === 0) {
    throw new Error(`subs.py returned no JSON. stderr tail:\n${(stderr || '').slice(-1200)}`)
  }
  try {
    return JSON.parse(lines[lines.length - 1])
  } catch {
    throw new Error(`subs.py returned malformed JSON:\n${lines[lines.length - 1].slice(0, 800)}`)
  }
}

/**
 * Run one subs.py subcommand. argv is passed as an array — never a shell string —
 * so paths with spaces and CJK characters survive untouched. This is the only
 * place the plugin starts a process, and it only ever starts the interpreter the
 * user configured, with the plugin's own script.
 */
export function runSubs(config, argv, { signal, timeoutMs, idleMs, onLine, onProgress, _retried = false } = {}) {
  const python = config.pythonPath
  if (!python) {
    return Promise.reject(new Error(
      'dsh-subs: no Python interpreter configured. Set config.pythonPath in the plugin row '
      + '(cordis.patch.yml) or the DSH_SUBS_PYTHON environment variable.',
    ))
  }

  return new Promise((resolve, reject) => {
    // 模型/缓存一律落在 modelRoot 旁边：HuggingFace 默认写 ~/.cache，
    // 在受限环境里会被拒绝（os error 5），xet 下载器还会因此整单失败。
    const modelRoot = config.modelRoot || ''
    const hfHome = modelRoot ? join(dirname(modelRoot), 'hf') : ''
    const child = spawn(python, buildArgs(config, argv), {
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        ...(hfHome ? { HF_HOME: hfHome, HF_HUB_OFFLINE: '0' } : {}),
        HF_HUB_DISABLE_XET: '1',
        HF_HUB_DISABLE_SYMLINKS_WARNING: '1',
        ...(config.pythonEnv ?? {}),
      },
    })
    let stdout = ''
    let stderrTail = ''
    let pending = ''
    const limit = timeoutMs ?? config.timeoutMs
    const timer = limit > 0
      ? setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`dsh-subs: ${argv[0]} exceeded ${Math.round(limit / 1000)}s. `
          + 'Narrow the window with start/end, or raise config.timeoutMs.'))
      }, limit)
      : null

    // 总时长限制对长片就是个陷阱：40 分钟的片子跑 ASR 要一个多小时，一刀切 1800 秒
    // 会在 22/53 处把它砍掉。真正该防的是"卡住不动"，所以再加一条空闲看门狗：
    // 连续 idleMs 没有任何输出才杀。
    const idle = Math.max(0, Number(idleMs ?? config.idleTimeoutMs ?? 0))
    let idleTimer = null
    const armIdle = () => {
      if (idle <= 0) return
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`dsh-subs: ${argv[0]} produced no output for ${Math.round(idle / 1000)}s, killed as stuck. `
          + 'Raise config.idleTimeoutMs if the machine is simply slow.'))
      }, idle)
    }
    armIdle()

    const onAbort = () => child.kill('SIGKILL')
    signal?.addEventListener?.('abort', onAbort, { once: true })

    child.stdout.on('data', (d) => { armIdle(); stdout += d.toString('utf8') })
    child.stderr.on('data', (d) => {
      armIdle()
      const text = d.toString('utf8')
      stderrTail = (stderrTail + text).slice(-4000)
      if (!onLine && !onProgress) return
      pending += text
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        if (line.startsWith('##PROGRESS## ')) {
          try {
            onProgress?.(JSON.parse(line.slice(13)))
          } catch {
            // a malformed progress line is not worth failing the job for
          }
          continue
        }
        onLine?.(line)
      }
    })
    child.on('error', (error) => {
      if (timer) clearTimeout(timer)
      if (idleTimer) clearTimeout(idleTimer)
      reject(new Error(`dsh-subs: cannot start "${python}": ${error.message}`))
    })
    child.on('close', () => {
      if (timer) clearTimeout(timer)
      if (idleTimer) clearTimeout(idleTimer)
      signal?.removeEventListener?.('abort', onAbort)
      if (!_retried && !stdout.trim() && /Unable to create process/i.test(stderrTail)) {
        const fb = storePythonFallback(python)
        if (fb) {
          const retryConfig = { ...config, pythonPath: fb.python, pythonEnv: fb.env }
          runSubs(retryConfig, argv, { signal, timeoutMs, idleMs, onLine, onProgress, _retried: true })
            .then(resolve, reject)
          return
        }
      }
      try {
        resolve(parse(stdout, stderrTail))
      } catch (error) {
        reject(error)
      }
    })
  })
}

/** Same call, streaming stderr line by line so a panel can show progress. */
export function runSubsStreaming(config, argv, opts = {}) {
  return runSubs(config, argv, opts)
}

export { PLUGIN_ROOT, SCRIPT }
