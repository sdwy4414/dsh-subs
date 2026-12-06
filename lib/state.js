import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, unlink, writeFile, appendFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { atomicWriteFile } from './atomic.js'

const STATE_DIR = join(homedir(), '.dsh', 'subs-state')

export function stateDir() {
  return STATE_DIR
}

const keyOf = (video) => basename(String(video)).replace(/\.[^.]+$/, '') || 'unknown'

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
  const base = /[\\/]/.test(raw) ? keyOf(raw) : raw.replace(/\.json$/i, '')
  if (existsSync(jobPath(base))) return base
  // 裸文件名（`407352-1080p.mp4`）要映射到 keyOf 得到的 `407352-1080p`，否则删不掉
  const stripped = keyOf(raw)
  if (stripped && stripped !== base && existsSync(jobPath(stripped))) return stripped
  return base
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
    const prev = (await readJob(key)) ?? { key, video, createdAt: new Date().toISOString() }
    const next = { ...prev, ...patch, key, video, updatedAt: new Date().toISOString() }
    await atomicWrite(jobPath(key), JSON.stringify(next, null, 1))
    return next
  })
}

export async function appendLog(video, text) {
  const key = keyOf(video)
  return serialize(async () => {
    await mkdir(STATE_DIR, { recursive: true })
    await appendFile(logPath(key), `${text}\n`, 'utf8')
  })
}

export async function readLog(video, limit = 200) {
  try {
    const raw = await readFile(logPath(keyOf(video)), 'utf8')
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
  const jobs = await listJobs()
  const owner = jobs.find((j) => j.srt === srt)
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
