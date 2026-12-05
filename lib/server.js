import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { runSubsStreaming } from './runner.js'
import { loadOverrides as loadOv, saveOverrides as saveOv } from './overrides.js'
import { appendLog, clearLog, forgetJob, listJobs, readJob, readLog, stateDir, updateJob } from './state.js'
import { bilingualPathFor, loadJob, nextBatch, progress, readSrt, verify } from './srt.js'

const CFG_FILE = () => join(stateDir(), 'config.json')

function json(res, code, body) {
  const text = JSON.stringify(body)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

function loopbackOnly(req) {
  const addr = req.socket?.remoteAddress ?? ''
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr === ''
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw.trim()) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}


/** Effective settings for one call: plugin config, then panel overrides. */
function effective(config, overrides) {
  return { ...config, ...overrides }
}

async function doctor(config) {
  const checks = []
  const py = config.pythonPath
  checks.push({ name: 'python', ok: Boolean(py) && existsSync(py), detail: py ?? 'not configured' })
  const modelRoot = config.modelRoot
  const hasModel = modelRoot && existsSync(join(modelRoot, 'models--Systran--faster-whisper-small'))
  checks.push({ name: 'whisper-small', ok: Boolean(hasModel), detail: modelRoot ?? '' })
  checks.push({ name: 'ocr-ja-model', ok: existsSync(config.ocrJpModel ?? ''), detail: config.ocrJpModel ?? '' })
  checks.push({ name: 'ocr-ja-dict', ok: existsSync(config.ocrJpDict ?? ''), detail: config.ocrJpDict ?? '' })
  let outOk = false
  try {
    await mkdir(config.outDir ?? stateDir(), { recursive: true })
    const probe = join(config.outDir ?? stateDir(), '.write-test')
    await writeFile(probe, '1', 'utf8')
    outOk = true
  } catch {
    outOk = false
  }
  checks.push({ name: 'output-dir', ok: outOk, detail: config.outDir ?? stateDir() })
  return checks
}


/**
 * Move a finished file into the user's output folder. The sandboxed child process
 * can only write inside the workspace, but this host process can write anywhere the
 * user can — so the file is produced locally and moved here afterwards.
 */
async function deliverTo(file, dir) {
  const target = String(dir ?? '').trim()
  if (!target || !file) return { path: file, moved: false }
  try {
    await mkdir(target, { recursive: true })
    const dst = join(target, basename(file))
    if (dst === file) return { path: file, moved: false }
    try {
      await rename(file, dst)
    } catch {
      await copyFile(file, dst)
      await unlink(file).catch(() => {})
    }
    return { path: dst, moved: true }
  } catch (error) {
    return { path: file, moved: false, error: `无法移动到 ${target}：${error.message}` }
  }
}


/**
 * The panel may carry only a file name (a drop that lost its path, or state written before
 * the path was absolute). Resolve it to a real file before anything tries to open it.
 */
async function resolveVideo(input, cfg) {
  const raw = String(input ?? '').trim()
  if (!raw) return raw
  if (/[\\/]/.test(raw)) return raw
  const job = await readJob(raw)
  if (job?.video && /[\\/]/.test(job.video)) return job.video
  const dirs = [cfg.deliverDir, cfg.downloadDir, join(process.cwd(), "downloads"),
    join(process.cwd(), "subs-output"), dirname(String(job?.srt ?? ""))]
  for (const dir of dirs) {
    if (!dir) continue
    const guess = join(String(dir), raw)
    if (existsSync(guess)) return guess
  }
  return raw
}

const running = new Set()
const queue = []
const MAX_PARALLEL = 1

/** Start one extraction in the background; progress lands in the job state file. */
function startExtract(config, video, opts) {
  if (running.has(video)) return { started: false, reason: 'already running' }
  if (running.size >= MAX_PARALLEL) {
    if (!queue.includes(video)) queue.push(video)
    updateJob(video, { stage: 'queued', status: 'queued', error: null }).catch(() => {})
    return { started: false, queued: true, position: queue.indexOf(video) + 1 }
  }
  running.add(video)
  const argv = ['text', video, '--source', opts.source ?? 'auto',
    '--lang-asr', opts.lang ?? 'auto', '--lang-ocr', opts.lang ?? 'auto',
    '--interval', String(opts.interval ?? 1), '--crop', String(opts.crop ?? 0.30),
    '--min-score', '0.45']
  if (opts.start !== undefined) argv.push('--start', String(opts.start))
  if (opts.end !== undefined) argv.push('--end', String(opts.end))
  if (opts.band) argv.push('--band', String(opts.band))
  if (opts.maxStrips) argv.push('--max-strips', String(opts.maxStrips))
  if (opts.stripStep) argv.push('--strip-step', String(opts.stripStep))
  if (opts.model) argv.push('--model', String(opts.model))

  updateJob(video, { stage: 'starting', status: 'running', progress: null, error: null, source: opts.source ?? 'auto' })
  clearLog(video).catch(() => {})

  runSubsStreaming(config, argv, {
    onLine: (line) => { appendLog(video, line).catch(() => {}) },
    onProgress: (p) => {
      const pct = p.total ? Math.max(0, Math.min(100, Math.round((p.done / p.total) * 100))) : null
      updateJob(video, { stage: p.stage, status: 'running', progress: { ...p, pct } }).catch(() => {})
    },
  }).then((result) => {
    if (result.ok === false) {
      updateJob(video, { stage: 'failed', status: 'failed',
        error: String(result.error ?? 'extract failed') + (result.detail ? '：' + result.detail : '') }).catch(() => {})
      appendLog(video, `##ERROR## ${result.error}
${result.detail ?? ''}`).catch(() => {})
      return
    }
    const chosen = result.result ?? {}
    const p = chosen.srt ? { stage: 'done', pct: 100 } : null
    updateJob(video, {
      stage: chosen.engine ?? 'none',
      status: result.status === 'applied' ? 'done' : 'failed',
      progress: p,
      srt: chosen.srt ?? null,
      cues: chosen.cues ?? null,
      image: chosen.image ?? null,
      frames: chosen.frames ?? null,
      suspect: chosen.suspect ?? null,
      suspectSrt: chosen.suspectSrt ?? null,
      tried: result.tried ?? [],
      error: result.status === 'applied' ? null : (result.reason ?? 'no text source'),
    }).catch(() => {})
    appendLog(video, `##DONE## ${result.status}`).catch(() => {})
  }).catch((error) => {
    updateJob(video, { stage: 'failed', status: 'failed', error: error.message }).catch(() => {})
    appendLog(video, `##ERROR## ${error.message}`).catch(() => {})
  }).finally(() => {
    running.delete(video)
    const next = queue.shift()
    if (next) startExtract(config, next, { source: 'auto' })
  })

  return { started: true }
}

export function createStateRoutes(config) {
  return [
    {
      kind: 'exact',
      path: '/api/dsh-subs/state',
      handler: async (req, res) => {
        if (!loopbackOnly(req)) return json(res, 403, { error: 'loopback only' })
        if (req.method !== 'GET') return json(res, 405, { error: 'GET only' })
        const overrides = await loadOv()
        const cfg = effective(config, overrides)
        json(res, 200, {
          ok: true,
          jobs: (await listJobs()).map((job) => (
            job.status === 'running' && !running.has(job.video)
              ? { ...job, status: 'stopped', stage: job.srt ? (job.stage ?? 'done') : 'stopped', note: job.note ?? '上次没跑完，已停' }
              : job
          )),
          overrides,
          settings: {
            source: overrides.source ?? 'auto',
            lang: overrides.lang ?? 'auto',
            interval: overrides.interval ?? cfg.ocrInterval,
            crop: overrides.crop ?? cfg.ocrCrop,
            batch: overrides.batch ?? cfg.translateBatch,
            target: overrides.target ?? 'zh',
            maxCue: overrides.maxCue ?? cfg.maxCue,
            model: overrides.model ?? cfg.whisperModel,
            glossary: overrides.glossary ?? cfg.glossary ?? '',
            priceInput: overrides.priceInput ?? cfg.priceInput ?? 0,
            priceOutput: overrides.priceOutput ?? cfg.priceOutput ?? 0,
            allowFetch: Boolean(overrides.allowFetch ?? cfg.allowFetch ?? false),
            allowLive: Boolean(overrides.allowLive ?? cfg.allowLive ?? false),
            separate: Boolean(overrides.separate ?? cfg.separate ?? false),
            cookiesFile: overrides.cookiesFile ?? cfg.cookiesFile ?? '',
            cookiesBrowser: overrides.cookiesBrowser ?? cfg.cookiesBrowser ?? '',
            maxHeight: overrides.maxHeight ?? cfg.maxHeight ?? 1080,
            deliverDir: overrides.deliverDir ?? cfg.deliverDir ?? '',
            downloadDir: overrides.downloadDir ?? cfg.downloadDir ?? '',
            fsAccess: overrides.fsAccess ?? cfg.fsAccess ?? 'workspace',
            pythonPath: cfg.pythonPath ?? '',
            style: overrides.style ?? cfg.style ?? 'natural',
            context: overrides.context ?? cfg.context ?? 3,
          },
          doctor: await doctor(cfg),
          running: [...running],
        })
      },
    },
    {
      kind: 'exact',
      path: '/api/dsh-subs/log',
      handler: async (req, res) => {
        if (!loopbackOnly(req)) return json(res, 403, { error: 'loopback only' })
        if (req.method !== 'GET') return json(res, 405, { error: 'GET only' })
        const url = new URL(req.url ?? '/', 'http://x')
        const video = url.searchParams.get('video') ?? ''
        if (!video) return json(res, 400, { error: 'video required' })
        json(res, 200, { ok: true, lines: await readLog(video, 300) })
      },
    },
    {
      kind: 'exact',
      path: '/api/dsh-subs/config',
      handler: async (req, res) => {
        if (!loopbackOnly(req)) return json(res, 403, { error: 'loopback only' })
        if (req.method !== 'POST') return json(res, 405, { error: 'POST only' })
        const patch = await readBody(req)
        const saved = await saveOv(patch)
        await appendLog('panel', `config ${JSON.stringify(patch)}`).catch(() => {})
        json(res, 200, { ok: true, overrides: saved })
      },
    },
    {
      kind: 'exact',
      path: '/api/dsh-subs/action',
      handler: async (req, res) => {
        if (!loopbackOnly(req)) return json(res, 403, { error: 'loopback only' })
        if (req.method !== 'POST') return json(res, 405, { error: 'POST only' })
        const body = await readBody(req)
        const overrides = await loadOv()
        const cfg = effective(config, overrides)
        const action = body.action
        const video = await resolveVideo(body.video, cfg)

        try {
          if (action === 'extract') {
            if (!video) return json(res, 400, { error: 'video required' })
            return json(res, 200, { ok: true, ...startExtract(cfg, video, { ...overrides, ...body }) })
          }
          if (action === 'verify') {
            if (!video) return json(res, 400, { error: 'video required' })
            const job = await readJob(video)
            const srt = body.srt ?? job?.srt
            if (!srt) return json(res, 400, { error: 'no srt yet' })
            const target = bilingualPathFor(srt, job?.target ?? overrides.target ?? 'zh')
            if (!existsSync(target)) return json(res, 400, { error: `no translated file yet: ${target}` })
            const [src, tgt] = await Promise.all([readSrt(srt), readSrt(target)])
            const report = verify(src, tgt, { maxCps: 17, target_lang: job?.target ?? 'zh' })
            await updateJob(video, { verify: report })
            return json(res, 200, { ok: true, report, target })
          }
          if (action === 'pause' || action === 'resume') {
            if (!video) return json(res, 400, { error: 'video required' })
            const job = await readJob(video)
            const dir = job?.srt ? dirname(job.srt) : join(cfg.outDir ?? stateDir(), 'subs_' + (video.split(/[\\/]/).pop() ?? '').replace(/\.[^.]+$/, ''))
            const flag = join(dir, 'PAUSE')
            if (action === 'pause') {
              await mkdir(dir, { recursive: true })
              await writeFile(flag, '1', 'utf8')
              await updateJob(video, { stage: 'pausing', status: 'paused' })
            } else {
              try { await unlink(flag) } catch { /* already gone */ }
              await updateJob(video, { stage: 'running', status: 'running' })
            }
            return json(res, 200, { ok: true, paused: action === 'pause', dir })
          }
          if (action === 'band') {
            if (!video) return json(res, 400, { error: 'video required' })
            const out = join(cfg.outDir ?? stateDir(), 'band_' + (video.split(/[\\/]/).pop() ?? '').replace(/\.[^.]+$/, ''))
            const parsed = await runSubsStreaming(cfg, ['band', video, '--out', out], {})
            if (!parsed.ok) return json(res, 200, { ok: false, error: parsed.error ?? 'no text detected', detail: parsed.detail })
            await saveOv({ band: parsed.band.join(',') })
            return json(res, 200, { ok: true, band: parsed.band, boxes: parsed.boxes, confidence: parsed.confidence })
          }
          if (action === 'export') {
            if (!video) return json(res, 400, { error: 'video required' })
            const job = await readJob(video)
            const srt = body.srt ?? job?.srt
            if (!srt) return json(res, 400, { error: 'no srt yet' })
            const kind = String(body.kind ?? 'ass')
            let argv
            let dir2 = ''
            let direct = false
            if (kind === 'ass' || kind === 'vtt' || kind === 'srt') {
              argv = ['convert', srt, '--format', kind]
            } else if (kind === 'soft' || kind === 'hard') {
              const target2 = String(body.target ?? overrides.target ?? 'zh')
              const base2 = String(video).split(/[\\/]/).pop().replace(/\.[^.]+$/, '')
              const name2 = base2 + '.' + target2 + '-' + (kind === 'hard' ? 'hard' : 'soft') + '.mp4'
              dir2 = String(body.outDir ?? cfg.deliverDir ?? '').trim()
              direct = String(cfg.fsAccess ?? 'workspace') === 'any'
              const tmpOut = direct && dir2 ? join(dir2, name2) : srt.replace(/\.[^.]+$/, '.' + kind + '.mp4')
              await mkdir(dirname(tmpOut), { recursive: true })
              argv = ['mux', video, '--sub', srt, '--out', tmpOut]
              if (kind === 'hard') argv.push('--hard')
            } else {
              return json(res, 400, { error: 'unknown export kind: ' + kind })
            }
            let parsed
            try {
              parsed = await runSubsStreaming(cfg, argv, {})
            } catch (error) {
              if (!direct || !dir2) throw error
              // 直接写目标目录被系统挡下时，退回“先写工作区再搬”的老路
              const fallback = ['mux', video, '--sub', srt,
                '--out', srt.replace(/\.[^.]+$/, '.' + kind + '.mp4')]
              if (kind === 'hard') fallback.push('--hard')
              parsed = await runSubsStreaming(cfg, fallback, {})
              const moved = await deliverTo(parsed.out, dir2)
              return json(res, 200, { ok: parsed.ok !== false, out: moved.path, bytes: parsed.bytes, moved: moved.moved,
                note: '直接写入被拒，已改为生成后搬运' })
            }
            if (direct && dir2 && parsed.ok === false) {
              // 直接写目标目录被系统拒绝（子进程只能写工作区）：退回“生成后搬运”
              const fallback = ['mux', video, '--sub', srt,
                '--out', srt.replace(/\.[^.]+$/, '.' + kind + '.mp4')]
              if (kind === 'hard') fallback.push('--hard')
              const retry = await runSubsStreaming(cfg, fallback, {})
              if (retry.ok === false) return json(res, 500, { ok: false, error: retry.error ?? 'mux failed' })
              const moved = await deliverTo(retry.out, dir2)
              return json(res, 200, { ok: true, out: moved.path, bytes: retry.bytes, moved: moved.moved,
                note: '直接写入被系统拒绝，已改为生成后搬运' })
            }
            let finalOut = parsed.out
            if (parsed.out && dir2 && parsed.out !== join(dir2, name2)) {
              const moved = await deliverTo(parsed.out, dir2)
              finalOut = moved.path
            }
            return json(res, 200, { ok: parsed.ok !== false, out: finalOut, bytes: parsed.bytes,
              error: parsed.ok === false ? (parsed.error ?? 'mux failed') : null,
              detail: parsed.ok === false ? (parsed.detail ?? null) : null })
          }
          if (action === 'live') {
            if (!cfg.allowLive) {
              return json(res, 400, { error: '实时字幕默认关闭：先在面板打开「实时字幕」开关，并确认已装 soundcard' })
            }
            const seconds = Math.max(5, Math.min(600, Number(body.seconds ?? 60)))
            const parsed = await runSubsStreaming(cfg, ['live', video ?? 'live', '--by', String(seconds),
              '--lang-asr', String(body.lang ?? cfg.defaultLangAsr ?? 'auto')], {
              onLine: (line) => { appendLog(video ?? 'live', line).catch(() => {}) },
              onProgress: (p) => {
                appendLog(video ?? 'live', `${p.done}s ${p.text ?? ''}`).catch(() => {})
              },
            })
            return json(res, 200, { ok: parsed.ok !== false, lines: parsed.lines, out: parsed.out })
          }
          if (action === 'link') {
            if (!cfg.allowFetch) {
              return json(res, 400, { error: '联网下载已关闭：先在面板勾上「允许联网下载」，或给插件配 allowFetch: true' })
            }
            const url = String(body.url ?? '').trim()
            if (!url) return json(res, 400, { error: 'url required' })
            const dir = String(body.out ?? cfg.downloadDir ?? '').trim()
            const argv = ['fetch', url, '--max-height', String(Number(body.maxHeight ?? cfg.maxHeight ?? 1080))]
            if (dir) argv.push('--out', dir)
            if (body.cookiesBrowser ?? cfg.cookiesBrowser) argv.push('--cookies-browser', String(body.cookiesBrowser ?? cfg.cookiesBrowser))
            else if (body.cookies ?? cfg.cookiesFile) argv.push('--cookies', String(body.cookies ?? cfg.cookiesFile))
            if (body.proxy ?? cfg.proxy) argv.push('--proxy', String(body.proxy ?? cfg.proxy))
            if (body.subsLang) argv.push('--sub-lang', String(body.subsLang))
            const parsed = await runSubsStreaming(cfg, argv, {
              onLine: (line) => appendLog(url, line).catch(() => {}),
            })
            if (parsed.ok === false) return json(res, 500, { ok: false, error: parsed.error ?? 'download failed', detail: parsed.detail })
            let video = parsed.video
            let moved = false
            let moveError = null
            if (video) {
              const dest = await deliverTo(video, cfg.deliverDir || cfg.downloadDir)
              video = dest.path
              moved = dest.moved
              moveError = dest.error ?? null
            }
            if (video && !parsed.subtitle && String(cfg.autoExtract ?? 'true') !== 'false') {
              // 下载完直接接着取字，省掉“再点一次”的这一步
              startExtract(cfg, video, { source: 'auto' })
            }
            if (video) {
              const job = await updateJob(video, {
                video,
                stage: parsed.subtitle ? 'downloaded-with-subs' : 'downloaded',
                status: 'done', source: 'link', url,
                srt: parsed.subtitle ?? null,
                note: parsed.subtitle ? '带字幕轨，直接用' : '无字幕轨，需取字',
              })
              return json(res, 200, { ok: true, video, subtitle: parsed.subtitle ?? null, key: job.key })
            }
            return json(res, 500, { ok: false, error: '下载完成但没找到视频文件' })
          }
          if (action === 'forget') {
            const key = await forgetJob(video ?? body.key ?? '')
            return json(res, 200, { ok: true, removed: key })
          }
          if (action === 'clearlog') {
            await clearLog(video ?? 'panel')
            return json(res, 200, { ok: true })
          }
          if (action === 'progress') {
            if (!video) return json(res, 400, { error: 'video required' })
            const job = await readJob(video)
            const srt = body.srt ?? job?.srt
            if (!srt) return json(res, 400, { error: 'no srt yet' })
            const { job: tjob } = await loadJob(srt, { target: overrides.target ?? 'zh', batch: cfg.translateBatch })
            const p = progress(tjob)
            const nb = nextBatch(tjob, tjob.batch)
            return json(res, 200, { ok: true, progress: p, next: nb ? { from: nb.from, to: nb.to, count: nb.count } : null })
          }
          if (action === 'reveal') {
            if (!video) return res.writeHead(400) && res.end('video required')
            const job = await readJob(video)
            const dir = dirname(job?.srt ?? video)
            return json(res, 200, { ok: true, dir })
          }
          return json(res, 400, { error: `unknown action: ${action}` })
        } catch (error) {
          await appendLog(video ?? 'panel', `##ERROR## ${error.message}`).catch(() => {})
          return json(res, 500, { ok: false, error: error.message })
        }
      },
    },
    {
      kind: 'exact',
      path: '/api/dsh-subs/estimate',
      handler: async (req, res) => {
        if (!loopbackOnly(req)) return json(res, 403, { error: 'loopback only' })
        const url = new URL(req.url ?? '/', 'http://x')
        let video = url.searchParams.get('video') ?? ''
        if (!video) return json(res, 400, { error: 'video required' })
        if (!/[\\/]/.test(video)) {
          // 只给了文件名（拖拽没拿到路径、或手输不完整）：去任务表里找它的完整路径
          const known = await readJob(video)
          if (known?.video) video = known.video
        }
        try {
        const parsed = await runSubsStreaming(effective(config, await loadOv()), ['estimate', video], {})
          if (parsed.ok === false) {
            return json(res, 400, { ok: false, error: parsed.error ?? 'estimate failed', detail: parsed.detail ?? null })
          }
          if (!parsed.estimate) return json(res, 500, { ok: false, error: 'estimate returned nothing' })
          json(res, 200, { ok: true, estimate: parsed.estimate })
        } catch (error) {
          json(res, 500, { ok: false, error: error.message })
        }
      },
    },
    {
      kind: 'exact',
      path: '/api/dsh-subs/doctor',
      handler: async (req, res) => {
        if (!loopbackOnly(req)) return json(res, 403, { error: 'loopback only' })
        const cfg = effective(config, await loadOv())
        json(res, 200, { ok: true, checks: await doctor(cfg) })
      },
    },
  ]
}

export { stateDir }
