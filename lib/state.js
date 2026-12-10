import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, unlink, writeFile, appendFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { atomicWriteFile } from './atomic.js'

const STATE_DIR = join(homedir(), '.dsh', 'subs-state')

export function stateDir() {
  return STATE_DIR
}

const digest = (s) => createHash('sha1').update(s).digest('hex').slice(0, 8)

/**
 * 任务 key。
 *
 * 以前是「文件名去掉扩展名」，于是 G:\a\video.mp4 和 H:\b\video.mp4 共用一条任务记录，
 * 两个片子的进度、译文、错误信息互相覆盖。现在带路径时用「文件名 + 路径哈希」，
 * 同名不同目录各自独立；只给文件名或裸 key 时保持旧行为，好让老记录还能读到。
 */
const keyOf = (video) => {
  const raw = String(video ?? '').trim()
  if (!raw) return 'unknown'
  const base = basename(raw).replace(/\.[^.]+$/, '')
  if (!/[\\/]/.test(raw) && !isAbsolute(raw)) return base || 'unknown'
  // 同一条路径可能以 G:\a\b.mp4 / G:/a/b.mp4 / 大小写不同 / Unicode 组合形式不同到达，
  // 先 resolve 成绝对路径再 NFC 规范化，否则同一个视频会算出两个 key、分裂成两条记录
  let norm
  try {
    norm = resolve(raw).replace(/\//g, '\\').toLowerCase().normalize('NFC')
  } catch {
    norm = raw.replace(/\//g, '\\').toLowerCase().normalize('NFC')
  }
  return `${base}-${digest(norm)}` || 'unknown'
}

/** 旧版本留下的 key（同名不同目录会共用），只用来迁移和兼容。 */
const legacyKeyOf = (video) => basename(String(video ?? '')).replace(/\.[^.]+$/, '') || 'unknown'

function jobPath(key) {
  return join(STATE_DIR, `${key}.json`)
}

export function logPath(key) {
  return join(STATE_DIR, `${key}.log`)
}

/** A job is one video: its stage, progress, outputs and last error. */
/** Accepts a video path, a bare filename or a bare key; all resolve to the same job file. */
function normalizeKey(videoOrKey) {
  const raw = String(videoOrKey ?? '').trim()
  if (!raw) return 'unknown'
  const direct = /[\\/]/.test(raw) ? keyOf(raw) : raw.replace(/\.json$/i, '')
  if (existsSync(jobPath(direct))) return direct
  // 裸文件名（`407352-1080p.mp4`）要映射到 keyOf 得到的 `407352-1080p`，否则删不掉
  const stripped = keyOf(raw)
  if (stripped && stripped !== direct && existsSync(jobPath(stripped))) return stripped
  const legacy = legacyKeyOf(raw)
  if (legacy && legacy !== direct && existsSync(jobPath(legacy))) return legacy
  return direct
}

/** 老记录（纯文件名 key）在第一次按路径访问时搬成新 key，内容不动。 */
async function migrateLegacy(video, key) {
  const legacy = legacyKeyOf(video)
  if (!legacy || legacy === key) return
  const from = jobPath(legacy)
  const to = jobPath(key)
  if (!existsSync(from) || existsSync(to)) return
  try {
    const one = JSON.parse(await readFile(from, 'utf8'))
    // 只有确认这条老记录就是同一部片子才搬，避免把同名不同目录的记录错搬过来
    if (String(one?.video ?? '').replace(/\//g, '\\').toLowerCase()
        !== String(video).replace(/\//g, '\\').toLowerCase()) return
    await rename(from, to)
    if (existsSync(logPath(legacy))) await rename(logPath(legacy), logPath(key))
  } catch {
    // 迁移失败就当没发生，旧记录还在
  }
}

export async function readJob(videoOrKey) {
  const raw = String(videoOrKey ?? '').trim()
  const candidates = []
  if (raw) {
    candidates.push(normalizeKey(raw))
    // 只给了文件名时，key 里通常不带扩展名
    if (/\.[A-Za-z0-9]{2,5}$/.test(raw)) candidates.push(keyOf(raw))
  }
  for (const key of [...new Set(candidates.filter(Boolean))]) {
    try {
      return JSON.parse(await readFile(jobPath(key), 'utf8'))
    } catch {
      // 试下一个
    }
  }
  return null
}

export async function listJobs() {
  try {
    const files = (await readdir(STATE_DIR)).filter((f) => f.endsWith('.json'))
    const jobs = []
    for (const f of files) {
      try {
        const one = JSON.parse(await readFile(join(STATE_DIR, f), 'utf8'))
        // 这个目录里还有 config.json / queue.json 之类，只有带 key 的才是任务
        if (!one || typeof one !== 'object' || Array.isArray(one) || !one.key) continue
        jobs.push(one)
      } catch {
        // a half-written file is not worth failing the whole panel for
      }
    }
    return jobs.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  } catch {
    return []
  }
}

/**
 * All job-file writes go through one promise chain and one atomic replace.
 * Concurrent translation batches, the queue worker and the panel all read-modify-write
 * the same JSON; without this the file ends up with two payloads spliced together and
 * every reader sees a corrupt job.
 */
let writeChain = Promise.resolve()

function serialize(task) {
  const run = writeChain.then(task, task)
  writeChain = run.then(() => {}, () => {})
  return run
}

async function atomicWrite(path, text) {
  await atomicWriteFile(path, text)
}

export async function updateJob(video, patch) {
  const key = keyOf(video)
  return serialize(async () => {
    await mkdir(STATE_DIR, { recursive: true })
    await migrateLegacy(video, key)
    const prev = (await readJob(key)) ?? { key, video, createdAt: new Date().toISOString() }
    const next = { ...prev, ...patch, key, video, updatedAt: new Date().toISOString() }
    await atomicWrite(jobPath(key), JSON.stringify(next, null, 1))
    return next
  })
}

/** srt → 任务 key 的短缓存：翻译每写一行日志都要查一次，别每次都去翻整个目录。 */
let srtKeyCache = { at: 0, map: new Map() }

/** 有些调用方手里只有 srt 路径（翻译层就是这样），它得归到拥有它的那条任务上。 */
async function keyForAny(value) {
  const raw = String(value ?? '').trim()
  if (/\.srt$/i.test(raw)) {
    const norm = (p) => String(p ?? '').replace(/\//g, '\\').toLowerCase()
    const key = norm(raw)
    if (Date.now() - srtKeyCache.at > 5000) srtKeyCache = { at: Date.now(), map: new Map() }
    const hit = srtKeyCache.map.get(key)
    if (hit) return hit
    try {
      const jobs = await listJobs()
      const owner = jobs.find((j) => norm(j.srt) === key || norm(j.translated) === key)
      if (owner?.video) {
        const k = keyOf(owner.video)
        srtKeyCache.map.set(key, k)
        if (owner.translated) srtKeyCache.map.set(norm(owner.translated), k)
        return k
      }
    } catch {
      // 找不到就退回按值本身算
    }
  }
  return keyOf(raw)
}

export async function appendLog(video, text) {
  const key = await keyForAny(video)
  return serialize(async () => {
    await mkdir(STATE_DIR, { recursive: true })
    await appendFile(logPath(key), `${text}\n`, 'utf8')
  })
}

export async function readLog(video, limit = 200) {
  try {
    const key = await keyForAny(video)
    const raw = await readFile(logPath(key), 'utf8')
    const lines = raw.split(/\r?\n/).filter(Boolean)
    return lines.slice(-limit)
  } catch {
    return []
  }
}

export async function clearLog(video) {
  const key = keyOf(video)
  await mkdir(STATE_DIR, { recursive: true })
  await writeFile(logPath(key), '', 'utf8')
}

/** Translate tools only know the srt path; find the job that owns it first. */
export async function updateJobBySrt(srt, patch) {
  // 同一个文件在记录里可能写成 H:/a/b.srt，也可能是 H:\a\b.srt（python 与 node 各自
  // 产出的路径风格不同）。硬比字符串会认不出自己人，翻译进度就静默不落盘。
  const norm = (p) => String(p ?? '').replace(/\//g, '\\').toLowerCase()
  const want = norm(srt)
  const jobs = await listJobs()
  const owner = jobs.find((j) => norm(j.srt) === want)
  if (owner) return updateJob(owner.video, patch)
  return null
}

export async function forgetJob(videoOrKey) {
  const key = normalizeKey(videoOrKey)
  for (const p of [jobPath(key), logPath(key)]) {
    try {
      await unlink(p)
    } catch {
      // already gone
    }
  }
  return key
}

export { keyOf }
