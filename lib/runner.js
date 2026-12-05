import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(PLUGIN_ROOT, 'py', 'subs.py')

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
 * so paths with spaces and CJK characters survive untouched.
 */
export function runSubs(config, argv, { signal, timeoutMs } = {}) {
  const python = config.pythonPath
  if (!python) {
    return Promise.reject(new Error(
      'dsh-subs: no Python interpreter configured. Set config.pythonPath in the plugin row '
      + '(cordis.patch.yml) or the DSH_SUBS_PYTHON environment variable.',
    ))
  }
  const args = [SCRIPT, ...argv]
  const extra = []
  if (config.ffmpegPath) extra.push('--ffmpeg-path', config.ffmpegPath)
  if (config.modelRoot) extra.push('--model-root', config.modelRoot)
  if (config.outDir) extra.push('--out-dir', config.outDir)
  if (config.chunk) extra.push('--chunk', String(config.chunk))
  if (config.priceInput) extra.push('--price-in', String(config.priceInput))
  if (config.priceOutput) extra.push('--price-out', String(config.priceOutput))
  if (config.priceCurrency) extra.push('--price-currency', String(config.priceCurrency))
  if (config.separate) extra.push('--separate')
  if (config.ocrJpModel) extra.push('--ocr-jp-model', config.ocrJpModel)
  if (config.ocrJpDict) extra.push('--ocr-jp-dict', config.ocrJpDict)

  return new Promise((resolve, reject) => {
    const child = spawn(python, [...args, ...extra], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    let stdout = ''
    let stderr = ''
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
    child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
    child.on('error', (error) => {
      if (timer) clearTimeout(timer)
      reject(new Error(`dsh-subs: cannot start "${python}": ${error.message}`))
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      let parsed
      try {
        parsed = parse(stdout, stderr)
      } catch (error) {
        reject(error)
        return
      }
      if (parsed.ok === false) {
        const err = new Error(`dsh-subs ${argv[0]} failed: ${parsed.error ?? 'unknown'}`
          + (parsed.detail ? `\n${parsed.detail}` : ''))
        err.result = parsed
        reject(err)
        return
      }
      resolve({ result: parsed, stderr, code })
    })
  })
}

export { PLUGIN_ROOT, SCRIPT }

/**
 * Same call, but streams stderr line by line so a panel can show progress.
 * `onLine(line)` receives every non-progress line; `onProgress(obj)` receives
 * the parsed `##PROGRESS## {...}` payloads.
 */
export function runSubsStreaming(config, argv, { onLine, onProgress, timeoutMs } = {}) {
  const python = config.pythonPath
  if (!python) return Promise.reject(new Error('dsh-subs: no Python interpreter configured.'))
  const extra = []
  if (config.ffmpegPath) extra.push('--ffmpeg-path', config.ffmpegPath)
  if (config.outDir) extra.push('--out-dir', config.outDir)
  if (config.chunk) extra.push('--chunk', String(config.chunk))
  if (config.priceInput) extra.push('--price-in', String(config.priceInput))
  if (config.priceOutput) extra.push('--price-out', String(config.priceOutput))
  if (config.priceCurrency) extra.push('--price-currency', String(config.priceCurrency))
  if (config.separate) extra.push('--separate')
  if (config.modelRoot) extra.push('--model-root', config.modelRoot)
  if (config.ocrJpModel) extra.push('--ocr-jp-model', config.ocrJpModel)
  if (config.ocrJpDict) extra.push('--ocr-jp-dict', config.ocrJpDict)

  return new Promise((resolve, reject) => {
    const child = spawn(python, [SCRIPT, ...argv, ...extra], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    let stdout = ''
    let stderrTail = ''
    let pending = ''
    const limit = timeoutMs ?? config.timeoutMs
    const timer = limit > 0 ? setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`dsh-subs: ${argv[0]} exceeded ${Math.round(limit / 1000)}s`))
    }, limit) : null

    child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d) => {
      const text = d.toString('utf8')
      stderrTail = (stderrTail + text).slice(-4000)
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
      try {
        resolve(parse(stdout, stderrTail))
      } catch (error) {
        reject(error)
      }
    })
  })
}
