import { spawn } from 'node:child_process'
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
  if (config.ocrJpModel) args.push('--ocr-jp-model', config.ocrJpModel)
  if (config.ocrJpDict) args.push('--ocr-jp-dict', config.ocrJpDict)
  return args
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
export function runSubs(config, argv, { signal, timeoutMs, onLine, onProgress } = {}) {
  const python = config.pythonPath
  if (!python) {
    return Promise.reject(new Error(
      'dsh-subs: no Python interpreter configured. Set config.pythonPath in the plugin row '
      + '(cordis.patch.yml) or the DSH_SUBS_PYTHON environment variable.',
    ))
  }

  return new Promise((resolve, reject) => {
    const child = spawn(python, buildArgs(config, argv), {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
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

    const onAbort = () => child.kill('SIGKILL')
    signal?.addEventListener?.('abort', onAbort, { once: true })

    child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d) => {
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
      reject(new Error(`dsh-subs: cannot start "${python}": ${error.message}`))
    })
    child.on('close', () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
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
