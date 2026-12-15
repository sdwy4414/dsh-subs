import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { runSubsStreaming } from './runner.js'
import { loadOverrides as loadOv, saveOverrides as saveOv } from './overrides.js'
import { appendLog, clearLog, forgetJob, listJobs, readJob, readLog, stateDir, updateJob } from './state.js'
import { bilingualPathFor, loadJob, nextBatch, progress, readSrt, verify } from './srt.js'
import { createTranslator, draftGlossary } from './translate.js'
import { downloadModel, downloadStatus, listModels, MODELS } from './models.js'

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

let doctorCache = { at: 0, value: null }

async function doctor(config) {
  // 面板每 2 秒拉一次 state；体检结果缓存 30 秒，别每次都往磁盘写探针文件
  if (doctorCache.value && Date.now() - doctorCache.at < 30000) return doctorCache.value
  const checks = []
  const py = config.pythonPath
  checks.push({ name: 'python', ok: Boolean(py) && existsSync(py), detail: py ?? 'not configured' })
  for (const m of await listModels(config)) {
    checks.push({ name: m.label, ok: m.present, detail: m.detail, model: m.id, note: m.note })
  }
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
  // 子进程受沙箱限制：配置的 outDir 在别的盘上时常常写不进去，srt 和中间产物
  // 实际落在工作区的 subs-output。两个都报出来，省得对着一个用不上的路径找文件。
  const childOut = join(process.cwd(), 'subs-output')
  let childOk = false
  try {
    await mkdir(childOut, { recursive: true })
    await writeFile(join(childOut, '.write-test'), '1', 'utf8')
    childOk = true
  } catch {
    childOk = false
  }
  if (childOut !== (config.outDir ?? '')) {
    checks.push({ name: '输出目录（子进程实际）', ok: childOk, detail: childOut,
      note: '写不进配置目录时，srt 与中间产物落在这里' })
  }
  doctorCache = { at: Date.now(), value: checks }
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
const VIDEO_EXT = /\.(mp4|mkv|mov|webm|flv|avi|m4v|ts)$/i
const SKIP_DIR = /^(Windows|Program Files|Program Files \(x86\)|ProgramData|System Volume Information|\$Recycle\.Bin|Users|Recovery|PerfLogs)$/i

/**
 * 拖拽进面板的文件拿不到绝对路径（Electron 32+ 去掉了 File.path，DSH 也没暴露 webUtils），
 * 只能拿到文件名。这里按名字去常见目录和各个盘的前两层找一遍，够快也够用。
 */
async function findByName(name, cfg) {
  const bare = String(name ?? '').trim()
  if (!bare) return null
  const known = [
    cfg.deliverDir, cfg.downloadDir, cfg.outDir,
    process.cwd(), join(process.cwd(), 'downloads'), join(process.cwd(), 'subs-output'),
    join(homedir(), 'Downloads'), join(homedir(), 'Desktop'), join(homedir(), 'Videos'),
  ].filter(Boolean)
  for (const dir of known) {
    const guess = join(String(dir), bare)
    if (existsSync(guess)) return guess
  }
  const roots = []
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${letter}:\\`
    if (existsSync(root)) roots.push(root)
  }
  const hits = []
  const deadline = Date.now() + 10000
  const same = (a, b) => a.toLowerCase() === b.toLowerCase()
  for (const root of roots) {
    if (Date.now() > deadline) break
    let level1 = []
    try { level1 = await readdir(root, { withFileTypes: true }) } catch { continue }
    for (const entry of level1) {
      if (Date.now() > deadline) break
      if (!entry.isDirectory()) {
        if (same(entry.name, bare)) hits.push(root + entry.name)
        continue
      }
      // 拖进来的是文件夹时，名字也能对上目录本身
      if (same(entry.name, bare)) hits.push(join(root, entry.name))
      if (SKIP_DIR.test(entry.name)) continue
      const dir = join(root, entry.name)
      const direct = join(dir, bare)
      if (existsSync(direct)) hits.push(direct)
      let level2 = []
      try { level2 = await readdir(dir, { withFileTypes: true }) } catch { continue }
      for (const sub of level2) {
        if (!sub.isDirectory()) continue
        if (same(sub.name, bare)) hits.push(join(dir, sub.name))
        const deep = join(dir, sub.name, bare)
        if (existsSync(deep)) hits.push(deep)
        if (Date.now() > deadline) break
      }
    }
  }
  if (!hits.length) return null
  if (hits.length === 1) return hits[0]
  // 同名多个时优先「里面真的有视频」的那个目录
  let best = hits[0]
  let bestCount = -1
  for (const hit of hits.slice(0, 6)) {
    let count = 0
    try {
      const info = await stat(hit)
      if (info.isDirectory()) {
        const names = await readdir(hit)
        count = names.filter((n) => VIDEO_EXT.test(n)).length
      } else {
        count = 0.5
      }
    } catch { count = 0 }
    if (count > bestCount) { bestCount = count; best = hit }
  }
  return best
}

/** 一键翻译的实例：整个插件一份，HTTP 面板和自动翻译共用。 */
let translator = null
let llmGetter = () => null
let bridgeGetter = () => null

function ensureTranslator(config) {
  if (!translator) {
    translator = createTranslator({
      config,
      getLlm: () => llmGetter(),
      getSessionBridge: () => bridgeGetter(),
      warn: (message) => console.warn(`[dsh-subs] ${message}`),
    })
  }
  return translator
}

// ---------------- 批量队列 ----------------
// 一条链：抽字 → 翻译 → 压软字幕，串行跑，一次可以排好几个视频。
const batch = { items: [], running: false, current: null }
const qsleep = (ms) => new Promise((r) => setTimeout(r, ms))
const queueFile = () => join(stateDir(), 'queue.json')

async function loadQueue() {
  try {
    const raw = JSON.parse(await readFile(queueFile(), 'utf8'))
    if (Array.isArray(raw)) {
      batch.items = raw.map((item, i) => {
        const one = { id: item.id ?? `q${i + 1}`, ...item }
        // 插件重载/应用重启时不可能还有真在跑的任务，把 running 收回队列
        if (one.status === 'running') {
          one.status = 'queued'
          one.step = 'queued'
          one.note = '上次没跑完，已重新排队'
        }
        return one
      })
    }
  } catch {
    // 没有队列文件就从空队列开始
  }
}

async function saveQueue() {
  try {
    await writeFile(queueFile(), JSON.stringify(batch.items, null, 1), 'utf8')
  } catch (error) {
    console.warn(`[dsh-subs] queue save failed: ${error.message}`)
  }
}

/** 压软字幕：先试直接写目标目录，被子进程权限挡下就写在工作区再搬过去。 */
async function muxWithFallback(cfg, { video, sub, outDir, baseName, target }) {
  const direct = String(cfg.fsAccess ?? 'workspace') === 'any'
  const name = `${baseName}.${target}-soft.mp4`
  const local = join(dirname(sub), name)
  if (direct && outDir) {
    try {
      await mkdir(outDir, { recursive: true })
      const parsed = await runSubsStreaming(cfg, ['mux', video, '--sub', sub, '--out', join(outDir, name)], {})
      if (parsed.ok !== false) return { out: join(outDir, name), parsed }
    } catch {
      // 落到下面走搬运
    }
  }
  const parsed = await runSubsStreaming(cfg, ['mux', video, '--sub', sub, '--out', local], {})
  if (parsed.ok === false) throw new Error(parsed.error ?? '压片失败')
  if (!outDir) return { out: local, parsed }
  const moved = await deliverTo(local, outDir)
  if (!moved.moved && existsSync(local)) {
    try {
      await copyFile(local, join(outDir, name))
      return { out: join(outDir, name), parsed }
    } catch {
      // 搬不动就把本地路径报出去
    }
  }
  return { out: moved.path, parsed }
}

async function waitStage(video, since, doneStatuses) {
  for (let i = 0; i < 10800; i += 1) {
    await qsleep(1000)
    const job = await readJob(video)
    if (!job) continue
    const touched = job.updatedAt ? new Date(job.updatedAt).getTime() >= since : false
    if (touched && doneStatuses.includes(job.status)) return job
  }
  return null
}

async function runQueue(config) {
  if (batch.running) return
  batch.running = true
  try {
    for (;;) {
      const item = batch.items.find((x) => x.status === 'queued')
      if (!item) break
      batch.current = item.id
      item.status = 'running'
      item.error = null
      const cfg = effective(config, await loadOv())
      try {
        const since = Date.now()
        item.step = 'extract'
        item.updatedAt = new Date().toISOString()
        await saveQueue()
        const started = await startExtract(cfg, item.video, { source: 'auto' })
        if (started.started === false && started.queued) {
          await waitStage(item.video, since, ['done', 'failed', 'stopped', 'paused'])
        }
        const job = await waitStage(item.video, since, ['done', 'failed', 'stopped', 'paused'])
        if (!job || !job.srt) throw new Error(job?.error ?? '没取到字幕')
        if (job.status === 'failed') throw new Error(job.error ?? '抽字失败')

        const srt = job.srt
        item.step = 'translate'
        item.updatedAt = new Date().toISOString()
        await saveQueue()
        const tr = ensureTranslator(cfg)
        const alreadyDone = job.translate && job.translate.total && job.translate.done === job.translate.total
        if (!alreadyDone) {
          if (!tr.isRunning(srt)) {
            tr.start({
              srt,
              target: cfg.target ?? 'zh',
              batch: cfg.batch ?? cfg.translateBatch,
              styleKey: cfg.style,
              ctxSize: cfg.context,
              glossary: cfg.glossary,
              provider: cfg.translateProvider,
              model: cfg.translateModel,
              deliverDir: cfg.deliverDir,
              concurrency: cfg.translateConcurrency,
              videoBase: String(item.video).split(/[\\/]/).pop().replace(/\.[^.]+$/, ''),
            })
          }
          let live = null
          for (let i = 0; i < 4 * 60 * 60; i += 1) {
            await qsleep(1000)
            live = tr.status(srt)
            if (live && live.finished) break
          }
          if (!live || !live.finished) throw new Error('翻译超时未结束')
          if (live.error) throw new Error(live.error)
        }

        item.step = 'export'
        item.updatedAt = new Date().toISOString()
        await saveQueue()
        const target = cfg.target ?? 'zh'
        const zhSrt = bilingualPathFor(srt, target)
        const sub = existsSync(zhSrt) ? zhSrt : srt
        const outDir = String(cfg.deliverDir ?? '').trim()
        const baseName = String(item.video).split(/[\\/]/).pop().replace(/\.[^.]+$/, '')
        const muxed = await muxWithFallback(cfg, { video: item.video, sub, outDir, baseName, target })
        item.out = muxed.out

        item.status = 'done'
        item.step = 'done'
        item.updatedAt = new Date().toISOString()
      } catch (error) {
        item.status = 'failed'
        item.step = 'failed'
        item.error = error.message
        item.updatedAt = new Date().toISOString()
      }
      await saveQueue()
    }
  } finally {
    batch.running = false
    batch.current = null
    await saveQueue()
  }
}

/** Start one extraction in the background; progress lands in the job state file. */
async function startExtract(config, video, opts) {
  if (running.has(video)) {
    // 插件重载可能留下僵尸：集合里有，但子进程早没了。超过 3 分钟没更新就清掉重跑。
    const stale = await readJob(video)
    const age = stale?.updatedAt ? Date.now() - new Date(stale.updatedAt).getTime() : Infinity
    if (age < 180000) return { started: false, reason: 'already running' }
    running.delete(video)
  }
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
    // 取字是这条链上唯一的长时间步骤：40 分钟的片子 ASR 要一个多小时，1800 秒的
    // 默认总超时会在半路把它砍掉（实测在 22/53 挂掉）。总超时放宽到 6 小时，
    // 真正防卡死交给空闲看门狗：连续 15 分钟没有任何输出才算卡住。
    timeoutMs: Math.max(Number(config.timeoutMs ?? 0), 6 * 3600 * 1000),
    idleMs: Math.max(120000, Number(config.idleTimeoutMs ?? 900000)),
    onLine: (line) => { appendLog(video, line).catch(() => {}) },
    onProgress: (p) => {
      const pct = p.total ? Math.max(0, Math.min(100, Math.round((p.done / p.total) * 100))) : null
      updateJob(video, { stage: p.stage, status: 'running', progress: { ...p, pct } }).catch(() => {})
    },
  }).then(async (result) => {
    if (result.ok === false) {
      updateJob(video, { stage: 'failed', status: 'failed',
        error: String(result.error ?? 'extract failed') + (result.detail ? '：' + result.detail : '') }).catch(() => {})
      appendLog(video, `##ERROR## ${result.error}
${result.detail ?? ''}`).catch(() => {})
      return
    }
    const chosen = result.result ?? {}
    // 抽到 0 条也不算成功：让面板说「没取到字」，而不是「字幕已就绪，待翻译」
    const empty = result.status === 'applied' && Number(chosen.cues ?? 0) === 0
    const p = chosen.srt && !empty ? { stage: 'done', pct: 100 } : null
    updateJob(video, {
      stage: chosen.engine ?? 'none',
      status: result.status === 'applied' && !empty ? 'done' : 'failed',
      progress: p,
      srt: empty ? null : (chosen.srt ?? null),
      cues: chosen.cues ?? null,
      image: chosen.image ?? null,
      frames: chosen.frames ?? null,
      suspect: chosen.suspect ?? null,
      suspectSrt: chosen.suspectSrt ?? null,
      tried: result.tried ?? [],
      error: empty
        ? '没识别到可用的文字（静音、纯音乐，或字幕不在识别范围内）'
        : (result.status === 'applied' ? null : (result.reason ?? 'no text source')),
    }).catch(() => {})
    appendLog(video, `##DONE## ${result.status}`).catch(() => {})
    // 取到字就顺手翻：面板不用再点一下，失败也不影响已到手的字幕
    if (chosen.srt && Number(chosen.cues ?? 0) > 0 && String(config.autoTranslate ?? 'true') !== 'false') {
      try {
        ensureTranslator(config).start({
          srt: chosen.srt,
          target: config.target ?? 'zh',
          batch: config.batch ?? config.translateBatch,
          styleKey: config.style,
          ctxSize: config.context,
          glossary: config.glossary,
          provider: config.translateProvider,
          model: config.translateModel,
          deliverDir: config.deliverDir,
          concurrency: config.translateConcurrency,
          videoBase: String(video).split(/[\\/]/).pop().replace(/\.[^.]+$/, ''),
        })
      } catch (error) {
        appendLog(video, `[translate] 自动翻译没起来：${error.message}`).catch(() => {})
      }
    }
  }).catch((error) => {
    updateJob(video, { stage: 'failed', status: 'failed', error: error.message }).catch(() => {})
    appendLog(video, `##ERROR## ${error.message}`).catch(() => {})
  }).finally(() => {
    running.delete(video)
    const next = queue.shift()
    if (next) startExtract(config, next, { source: 'auto' }).catch(() => {})
  })

  return { started: true }
}

export function createStateRoutes(config, deps = {}) {
  if (typeof deps.getLlm === 'function') llmGetter = deps.getLlm
  if (typeof deps.sessionBridge === 'function') bridgeGetter = deps.sessionBridge
  ensureTranslator(config)
  loadQueue().catch(() => {})
  return [
    {
      kind: 'exact',
      path: '/api/dsh-subs/state',
      handler: async (req, res, peer) => {
        // 0.3.0 起 webserver 对路由默认要求认证，认证通过的 peer 会作为第三个参数传进来。
        // 远程 GUI 的 socket 地址不是 loopback，只认 IP 会把已经登录的远程面板挡成 403。
        if (!peer && !loopbackOnly(req)) return json(res, 403, { error: 'loopback only' })
        if (req.method !== 'GET') return json(res, 405, { error: 'GET only' })
        const overrides = await loadOv()
        const cfg = effective(config, overrides)
        const jobsNow = (await listJobs()).map((job) => {
            const base = job.status === 'running' && !running.has(job.video)
              ? { ...job, status: 'stopped', stage: job.srt ? (job.stage ?? 'done') : 'stopped', note: job.note ?? '上次没跑完，已停' }
              : job
            // 翻译在 Host 里跑，job 文件只在批次边界落盘；这里把内存里的实时状态一起给面板
            const live = job.srt ? translator?.status(job.srt) : null
            if (live && !live.finished) {
              return {
                ...base,
                stage: 'translate',
                status: 'running',
                translate: { done: live.done ?? 0, total: live.total ?? base.cues ?? 0, target: live.target ?? 'zh' },
              }
            }
            return base
          })
        // doctor 的「子进程实际目录」只能是猜的：沙箱给每个子进程挑一个能写的目录。
        // 有任务记录时按记录报真实路径，别让人对着猜出来的路径找 srt。
        const doctorChecks = (await doctor(cfg)).map((c) => ({ ...c }))
        const newest = jobsNow
          .filter((j) => j.srt && String(j.updatedAt ?? '').length)
          .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0]
        if (newest?.srt) {
          const i = doctorChecks.findIndex((c) => c.name === '输出目录（子进程实际）')
          if (i >= 0) {
            doctorChecks[i] = { ...doctorChecks[i], detail: dirname(newest.srt), ok: true,
              note: '最近一个任务实际写 srt 的位置' }
          }
        }
        json(res, 200, {
          ok: true,
          jobs: jobsNow,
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
            autoTranslate: String(overrides.autoTranslate ?? cfg.autoTranslate ?? 'true') !== 'false',
            chunk: overrides.chunk ?? cfg.chunk ?? 600,
            translateConcurrency: overrides.translateConcurrency ?? cfg.translateConcurrency ?? 2,
            fontDir: overrides.fontDir ?? cfg.fontDir ?? '',
            dupPolicy: overrides.dupPolicy ?? cfg.dupPolicy ?? 'drop',
            resplitLong: String(overrides.resplitLong ?? cfg.resplitLong ?? 'true') !== 'false',
            bandAuto: String(overrides.bandAuto ?? cfg.bandAuto ?? 'false') === 'true',
            asrMode: overrides.asrMode ?? cfg.asrMode ?? 'vad',
            asrDevice: overrides.asrDevice ?? cfg.asrDevice ?? 'auto',
            computeType: overrides.computeType ?? cfg.computeType ?? 'auto',
            modelRoot: overrides.modelRoot ?? cfg.modelRoot ?? '',
            hardFontRatio: overrides.hardFontRatio ?? cfg.hardFontRatio ?? 0.030,
            hardMaxLines: overrides.hardMaxLines ?? cfg.hardMaxLines ?? 2,
            hardBilingual: String(overrides.hardBilingual ?? cfg.hardBilingual ?? 'false') === 'true',
            translateBudgetTokens: overrides.translateBudgetTokens ?? cfg.translateBudgetTokens ?? 6000,
            autoPolish: String(overrides.autoPolish ?? cfg.autoPolish ?? 'true') !== 'false',
            sceneCard: String(overrides.sceneCard ?? cfg.sceneCard ?? 'true') !== 'false',
            wordTimestamps: String(overrides.wordTimestamps ?? cfg.wordTimestamps ?? 'true') !== 'false',
            prefill: String(overrides.prefill ?? cfg.prefill ?? 'true') !== 'false',
            translateInSession: String(overrides.translateInSession ?? cfg.translateInSession ?? 'true') === 'true',
            sessionPreset: overrides.sessionPreset ?? cfg.sessionPreset ?? '',
            sessionWorkspace: overrides.sessionWorkspace ?? cfg.sessionWorkspace ?? '',
            sessionArchive: String(overrides.sessionArchive ?? cfg.sessionArchive ?? 'false') === 'true',
            timeoutMs: overrides.timeoutMs ?? cfg.timeoutMs ?? 1800000,
            idleTimeoutMs: overrides.idleTimeoutMs ?? cfg.idleTimeoutMs ?? 900000,
            translateProvider: cfg.translateProvider ?? '',
            translateModel: cfg.translateModel ?? '',
          },
          doctor: doctorChecks,
          running: [...running],
          queue: { items: batch.items, running: batch.running, current: batch.current },
        })
      },
    },
    {
      kind: 'exact',
      path: '/api/dsh-subs/log',
      handler: async (req, res, peer) => {
        // 0.3.0 起 webserver 对路由默认要求认证，认证通过的 peer 会作为第三个参数传进来。
        // 远程 GUI 的 socket 地址不是 loopback，只认 IP 会把已经登录的远程面板挡成 403。
        if (!peer && !loopbackOnly(req)) return json(res, 403, { error: 'loopback only' })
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
      handler: async (req, res, peer) => {
        // 0.3.0 起 webserver 对路由默认要求认证，认证通过的 peer 会作为第三个参数传进来。
        // 远程 GUI 的 socket 地址不是 loopback，只认 IP 会把已经登录的远程面板挡成 403。
        if (!peer && !loopbackOnly(req)) return json(res, 403, { error: 'loopback only' })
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
      handler: async (req, res, peer) => {
        // 0.3.0 起 webserver 对路由默认要求认证，认证通过的 peer 会作为第三个参数传进来。
        // 远程 GUI 的 socket 地址不是 loopback，只认 IP 会把已经登录的远程面板挡成 403。
        if (!peer && !loopbackOnly(req)) return json(res, 403, { error: 'loopback only' })
        if (req.method !== 'POST') return json(res, 405, { error: 'POST only' })
        const body = await readBody(req)
        const overrides = await loadOv()
        const cfg = effective(config, overrides)
        const action = body.action
        const video = await resolveVideo(body.video, cfg)

        try {
          if (action === 'extract') {
            if (!video) return json(res, 400, { error: 'video required' })
            const started = await startExtract(cfg, video, { ...overrides, ...body, band: body.band })
            return json(res, 200, { ok: true, ...started })
          }
          if (action === 'verify') {
            if (!video) return json(res, 400, { error: 'video required' })
            const job = await readJob(video)
            const srt = body.srt ?? job?.srt
            if (!srt) return json(res, 400, { error: 'no srt yet' })
            const target = bilingualPathFor(srt, job?.target ?? overrides.target ?? 'zh')
            if (!existsSync(target)) return json(res, 400, { error: `还没有译文（缺 ${basename(target)}）：点「一键翻译」翻完再校验` })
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
            const baseSrt = String(body.srt ?? job?.srt ?? '').trim()
            if (!baseSrt) return json(res, 400, { error: 'no srt yet' })
            const kind = String(body.kind ?? 'ass')
            const target2 = String(body.target ?? job?.target ?? overrides.target ?? 'zh')
            // 有译文就用译文（双语版），别把原文烧进画面
            const transSrt = bilingualPathFor(baseSrt, target2)
            const srt = existsSync(transSrt) ? transSrt : baseSrt
            let argv
            let dir2 = ''
            let direct = false
            let name2 = ''
            if (kind === 'ass' || kind === 'vtt' || kind === 'srt') {
              argv = ['convert', srt, '--format', kind]
            } else if (kind === 'soft' || kind === 'hard') {
              const base2 = String(video).split(/[\\/]/).pop().replace(/\.[^.]+$/, '')
              name2 = base2 + '.' + target2 + '-' + (kind === 'hard' ? 'hard' : 'soft') + '.mp4'
              dir2 = String(body.outDir ?? cfg.deliverDir ?? '').trim()
              direct = String(cfg.fsAccess ?? 'workspace') === 'any'
              // 成品目录里也要有字幕，但放进子目录：同目录同名 srt 会被播放器自动加载，
              // 和画面里烧死的字幕叠在一起，观感很差
              if (dir2) {
                try {
                  const srtDir = join(dir2, '字幕')
                  await mkdir(srtDir, { recursive: true })
                  await copyFile(baseSrt, join(srtDir, `${base2}.srt`))
                  if (srt !== baseSrt && existsSync(srt)) await copyFile(srt, join(srtDir, `${base2}.${target2}.srt`))
                } catch (error) {
                  console.warn(`[dsh-subs] copy subtitles to deliverDir failed: ${error.message}`)
                }
              }
              const tmpOut = direct && dir2 ? join(dir2, name2) : join(dirname(baseSrt), name2)
              await mkdir(dirname(tmpOut), { recursive: true })
              argv = ['mux', video, '--sub', srt, '--out', tmpOut]
              if (kind === 'hard') {
                argv.push('--hard')
                const fonts = String(body.fontDir ?? cfg.fontDir ?? '').trim()
                if (fonts && existsSync(fonts)) argv.push('--font-dir', fonts)
              }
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
                '--out', join(dirname(baseSrt), name2)]
              if (kind === 'hard') fallback.push('--hard')
              parsed = await runSubsStreaming(cfg, fallback, {})
              const moved = await deliverTo(parsed.out, dir2)
              return json(res, 200, { ok: parsed.ok !== false, out: moved.path, bytes: parsed.bytes, moved: moved.moved,
                note: '直接写入被拒，已改为生成后搬运' })
            }
            if (direct && dir2 && parsed.ok === false) {
              // 直接写目标目录被系统拒绝（子进程只能写工作区）：退回“生成后搬运”
              const fallback = ['mux', video, '--sub', srt,
                '--out', join(dirname(baseSrt), name2)]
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
          if (action === 'translate') {
            if (!video) return json(res, 400, { error: 'video required' })
            const job = await readJob(video)
            const srt = String(body.srt ?? job?.srt ?? '').trim()
            if (!srt || !existsSync(srt)) {
              return json(res, 400, { error: '还没有字幕文件：先把视频拖进来取字' })
            }
            const tr = ensureTranslator(config)
            const started = tr.start({
              srt,
              target: body.target ?? overrides.target ?? 'zh',
              batch: body.batch ?? overrides.batch ?? cfg.translateBatch,
              styleKey: body.style ?? overrides.style ?? cfg.style,
              ctxSize: body.context ?? overrides.context ?? cfg.context,
              glossary: body.glossary ?? overrides.glossary ?? cfg.glossary,
              provider: body.provider ?? cfg.translateProvider,
              model: body.model ?? cfg.translateModel,
              force: Boolean(body.force),
              deliverDir: cfg.deliverDir,
              concurrency: body.concurrency ?? overrides.translateConcurrency ?? cfg.translateConcurrency,
              budgetTokens: body.budgetTokens ?? overrides.translateBudgetTokens ?? cfg.translateBudgetTokens,
              autoPolish: overrides.autoPolish ?? cfg.autoPolish,
              sceneCard: overrides.sceneCard ?? cfg.sceneCard,
              operatorPrompt: overrides.operatorPrompt ?? cfg.operatorPrompt,
              prefill: overrides.prefill ?? cfg.prefill,
              inSession: Boolean(body.inSession ?? overrides.translateInSession ?? cfg.translateInSession),
              sessionWorkspace: body.sessionWorkspace ?? overrides.sessionWorkspace ?? cfg.sessionWorkspace,
              sessionArchive: body.sessionArchive ?? overrides.sessionArchive ?? cfg.sessionArchive,
              videoBase: String(video).split(/[\\/]/).pop().replace(/\.[^.]+$/, ''),
            })
            return json(res, 200, { ok: true, srt, ...started })
          }
          if (action === 'translateStatus') {
            if (!video) return json(res, 400, { error: 'video required' })
            const job = await readJob(video)
            const srt = String(body.srt ?? job?.srt ?? '').trim()
            if (!srt) return json(res, 400, { error: 'no srt yet' })
            const { job: tjob } = await loadJob(srt, { target: overrides.target ?? 'zh', batch: cfg.translateBatch })
            return json(res, 200, {
              ok: true,
              progress: progress(tjob),
              running: ensureTranslator(config).isRunning(srt),
              live: ensureTranslator(config).status(srt),
              out: bilingualPathFor(srt, overrides.target ?? 'zh'),
              exists: existsSync(bilingualPathFor(srt, overrides.target ?? 'zh')),
            })
          }
          if (action === 'preview') {
            if (!video) return json(res, 400, { error: 'video required' })
            const job = await readJob(video)
            const srt = String(body.srt ?? job?.srt ?? '').trim()
            if (!srt || !existsSync(srt)) return json(res, 400, { error: '还没有字幕文件' })
            const target = String(body.target ?? job?.target ?? overrides.target ?? 'zh')
            const zhSrt = bilingualPathFor(srt, target)
            const source = await readSrt(srt)
            const translated = existsSync(zhSrt) ? await readSrt(zhSrt) : []
            const limit = Math.max(1, Math.min(100, Number(body.limit ?? 20)))
            const offset = Math.max(0, Math.min(source.length, Number(body.offset ?? 0)))
            const rows = source.slice(offset, offset + limit).map((cue, i) => {
              const other = translated[offset + i]
              const lines = other ? other.text.split('\n') : []
              return {
                i: cue.index,
                start: cue.start,
                end: cue.end,
                source: cue.text,
                translation: lines.length > 1 ? lines[lines.length - 1] : '',
              }
            })
            return json(res, 200, {
              ok: true,
              total: source.length,
              offset,
              limit,
              hasTranslation: translated.length > 0,
              target,
              rows,
            })
          }
          if (action === 'glossary') {
            if (!video) return json(res, 400, { error: 'video required' })
            const job = await readJob(video)
            const srt = String(body.srt ?? job?.srt ?? '').trim()
            if (!srt || !existsSync(srt)) return json(res, 400, { error: '还没有字幕文件，先取字' })
            const source = await readSrt(srt)
            const target = String(body.target ?? job?.target ?? overrides.target ?? 'zh')
            const want = 160
            const step = Math.max(1, Math.floor(source.length / want))
            const picked = []
            for (let i = 0; i < source.length && picked.length < want; i += step) picked.push(source[i].text)
            try {
              const lines = await draftGlossary({
                llm: llmGetter(),
                provider: cfg.translateProvider,
                model: cfg.translateModel,
                text: picked.join('\n'),
                target,
              })
              return json(res, 200, { ok: true, lines, count: lines.length, sampled: picked.length })
            } catch (error) {
              return json(res, 200, { ok: false, error: error.message })
            }
          }
          if (action === 'resolve') {
            const names = Array.isArray(body.names) ? body.names : null
            if (names) {
              const results = []
              for (const entry of names.slice(0, 50)) {
                const name = String(entry ?? '').trim()
                if (!name) continue
                if (/[\\/]/.test(name) && existsSync(name)) { results.push({ name, path: name }); continue }
                results.push({ name, path: await findByName(name, cfg) })
              }
              return json(res, 200, { ok: true, results })
            }
            const name = String(body.name ?? body.video ?? '').trim()
            if (!name) return json(res, 400, { error: 'name required' })
            if (/[\\/]/.test(name) && existsSync(name)) return json(res, 200, { ok: true, path: name })
            const found = await findByName(name, cfg)
            return json(res, 200, { ok: true, path: found, name })
          }
          if (action === 'queueAdd') {
            const raw = body.videos ?? body.video ?? ''
            const list = Array.isArray(raw) ? raw : String(raw).split(/\r?\n/)
            const added = []
            const missing = []
            const push = async (video) => {
              const dup = batch.items.some((x) => x.video === video && (x.status === 'queued' || x.status === 'running'))
              if (dup) return
              const item = {
                id: `q${Date.now().toString(36)}${batch.items.length}`,
                video,
                status: 'queued',
                step: 'queued',
                addedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              }
              batch.items.push(item)
              added.push(item)
            }
            for (const entry of list) {
              const text = String(entry ?? '').trim().replace(/^"|"$/g, '')
              if (!text) continue
              let info = null
              try { info = await stat(text) } catch { info = null }
              // 给的是文件夹：把里面的视频全部加进来
              if (info?.isDirectory()) {
                let names = []
                try { names = await readdir(text) } catch { names = [] }
                for (const name of names.sort()) {
                  if (!VIDEO_EXT.test(name)) continue
                  const abs = join(text, name)
                  try { if (!(await stat(abs)).isFile()) continue } catch { continue }
                  await push(abs)
                }
                if (!names.some((n) => VIDEO_EXT.test(n))) missing.push(`${text}（文件夹里没有视频）`)
                continue
              }
              if (info?.isFile()) { await push(text); continue }
              // 裸文件名：先从任务表和已知目录补全，补不到就挡下来，别让它进队列后必然失败
              const resolved = (await resolveVideo(text, cfg)) ?? ''
              let resolvedInfo = null
              try { resolvedInfo = await stat(resolved) } catch { resolvedInfo = null }
              if (resolvedInfo?.isFile()) await push(resolved)
              else missing.push(text)
            }
            await saveQueue()
            if (added.length) runQueue(config).catch((error) => console.warn(`[dsh-subs] queue: ${error.message}`))
            return json(res, 200, {
              ok: true, added: added.length, missing, queue: batch.items, running: batch.running,
              hint: missing.length
                ? '这些没找到，请给完整路径或直接给文件夹：只给文件名时插件不知道它在哪个盘。'
                : undefined,
            })
          }
          if (action === 'queueList') {
            return json(res, 200, { ok: true, queue: batch.items, running: batch.running, current: batch.current })
          }
          if (action === 'queueClear') {
            batch.items = batch.items.filter((x) => x.status === 'running')
            await saveQueue()
            return json(res, 200, { ok: true, queue: batch.items })
          }
          if (action === 'queueRemove') {
            const id = String(body.id ?? '')
            batch.items = batch.items.filter((x) => x.id !== id || x.status === 'running')
            await saveQueue()
            return json(res, 200, { ok: true, queue: batch.items })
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
              await startExtract(cfg, video, { source: 'auto' })
            }
            if (video) {
              const height = Number(parsed.height ?? 0) || null
              const bestAvailable = Number(parsed.bestAvailable ?? 0) || null
              const quality = height
                ? (bestAvailable && height < bestAvailable
                  ? `${height}p（该地址最高 ${bestAvailable}p，更高要大会员）`
                  : `${height}p`)
                : null
              const job = await updateJob(video, {
                video,
                stage: parsed.subtitle ? 'downloaded-with-subs' : 'downloaded',
                status: 'done', source: 'link', url,
                srt: parsed.subtitle ?? null,
                height,
                bestAvailable,
                note: [quality, parsed.subtitle ? '带字幕轨，直接用' : '无字幕轨，需取字'].filter(Boolean).join(' · '),
              })
              return json(res, 200, { ok: true, video, subtitle: parsed.subtitle ?? null,
                height, bestAvailable, note: parsed.note ?? null, key: job.key })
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
      handler: async (req, res, peer) => {
        // 0.3.0 起 webserver 对路由默认要求认证，认证通过的 peer 会作为第三个参数传进来。
        // 远程 GUI 的 socket 地址不是 loopback，只认 IP 会把已经登录的远程面板挡成 403。
        if (!peer && !loopbackOnly(req)) return json(res, 403, { error: 'loopback only' })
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
      handler: async (req, res, peer) => {
        // 0.3.0 起 webserver 对路由默认要求认证，认证通过的 peer 会作为第三个参数传进来。
        // 远程 GUI 的 socket 地址不是 loopback，只认 IP 会把已经登录的远程面板挡成 403。
        if (!peer && !loopbackOnly(req)) return json(res, 403, { error: 'loopback only' })
        const cfg = effective(config, await loadOv())
        json(res, 200, { ok: true, checks: await doctor(cfg) })
      },
    },
    {
      kind: 'exact',
      path: '/api/dsh-subs/models',
      handler: async (req, res, peer) => {
        // 0.3.0 起 webserver 对路由默认要求认证，认证通过的 peer 会作为第三个参数传进来。
        // 远程 GUI 的 socket 地址不是 loopback，只认 IP 会把已经登录的远程面板挡成 403。
        if (!peer && !loopbackOnly(req)) return json(res, 403, { error: 'loopback only' })
        const cfg = effective(config, await loadOv())
        const models = await listModels(cfg)
        const downloads = {}
        for (const id of Object.keys(MODELS)) {
          const st = downloadStatus(id)
          if (st) downloads[id] = st
        }
        json(res, 200, { ok: true, models, downloads, modelRoot: cfg.modelRoot ?? '' })
      },
    },
    {
      kind: 'exact',
      path: '/api/dsh-subs/modelDownload',
      handler: async (req, res, peer) => {
        // 0.3.0 起 webserver 对路由默认要求认证，认证通过的 peer 会作为第三个参数传进来。
        // 远程 GUI 的 socket 地址不是 loopback，只认 IP 会把已经登录的远程面板挡成 403。
        if (!peer && !loopbackOnly(req)) return json(res, 403, { error: 'loopback only' })
        const cfg = effective(config, await loadOv())
        let body
        try {
          body = await readBody(req)
        } catch {
          return json(res, 400, { error: 'invalid body' })
        }
        const id = String(body.model ?? '').trim()
        if (!MODELS[id]) return json(res, 400, { error: `没有这个模型：${id || '(空)'}` })
        // 面板可以指定装到哪：先落盘成 modelRoot（后续 ASR 也用它），再往那里下
        const wantedRoot = String(body.root ?? '').trim()
        if (wantedRoot) {
          try {
            await mkdir(wantedRoot, { recursive: true })
            const probe = join(wantedRoot, '.write-test')
            await writeFile(probe, '1', 'utf8')
            await unlink(probe)
          } catch (error) {
            return json(res, 200, { ok: false, error: `这个目录写不进去：${wantedRoot}（${error.message}）` })
          }
          await saveOv({ ...(await loadOv()), modelRoot: wantedRoot })
          doctorCache = { at: 0, value: null }
        }
        try {
          const state = await downloadModel(cfg, id, { force: Boolean(body.force), root: wantedRoot || undefined })
          doctorCache = { at: 0, value: null }
          return json(res, 200, { ok: true, state })
        } catch (error) {
          return json(res, 200, { ok: false, error: error.message })
        }
      },
    },
  ]
}

export { stateDir }
