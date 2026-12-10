import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, extname, join } from 'node:path'
import { atomicWriteFile } from './atomic.js'

const TIMING = /(\d{1,2}):(\d\d):(\d\d)[,.](\d{3})\s*-->\s*(\d{1,2}):(\d\d):(\d\d)[,.](\d{3})/

export function fmtTs(sec) {
  // 毫秒取整可能到 1000（1.9996 -> ",1000"），SRT 里毫秒上限是 999，
  // 所以这里取整后要回进位到秒，不能直接拼
  const totalMs = Math.max(0, Math.round(sec * 1000))
  const h = Math.floor(totalMs / 3600000)
  const m = Math.floor((totalMs % 3600000) / 60000)
  const s = Math.floor((totalMs % 60000) / 1000)
  const ms = totalMs % 1000
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`
}

function toSec(h, m, s, ms) {
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000
}

export function parseSrt(text) {
  const cues = []
  for (const block of text.replace(/\r\n/g, '\n').trim().split(/\n\s*\n/)) {
    const lines = block.split('\n').filter((l) => l.trim() !== '')
    if (lines.length < 2) continue
    const head = lines.findIndex((l) => l.includes('-->'))
    if (head < 0) continue
    const m = TIMING.exec(lines[head])
    if (!m) continue
    cues.push({
      index: cues.length + 1,
      start: toSec(m[1], m[2], m[3], m[4]),
      end: toSec(m[5], m[6], m[7], m[8]),
      text: lines.slice(head + 1).join('\n').trim(),
    })
  }
  return cues
}

export function toSrt(cues) {
  return cues.map((c, i) => `${i + 1}\n${fmtTs(c.start)} --> ${fmtTs(c.end)}\n${c.text}`).join('\n\n') + '\n'
}

export async function readSrt(path) {
  if (!existsSync(path)) throw new Error(`dsh-subs: no such subtitle file: ${path}`)
  return parseSrt(await readFile(path, 'utf8'))
}

export function jobPathFor(srt) {
  return `${srt}.job.json`
}

/** 字幕内容的指纹：重新抽字之后，旧译文必须作废，否则时间轴会错位。 */
function fingerprint(cues) {
  const h = createHash('sha1')
  for (const c of cues) h.update(`${Math.round(c.start * 1000)}|${Math.round(c.end * 1000)}|${c.text}\n`)
  return h.digest('hex').slice(0, 16)
}

function sameSkeleton(jobCues, cues) {
  if (jobCues.length !== cues.length) return false
  for (let i = 0; i < cues.length; i += 1) {
    const a = jobCues[i]
    if (!a) return false
    if (Number(a.i) !== cues[i].index) return false
    if (Math.abs(Number(a.start) - cues[i].start) > 0.001) return false
    if (Math.abs(Number(a.end) - cues[i].end) > 0.001) return false
    if (String(a.source ?? '') !== cues[i].text) return false
  }
  return true
}

const EMPTY_JOB = (srt, target, batch) => ({
  version: 1, srt, target, batch, createdAt: new Date().toISOString(), cues: [],
})

export async function loadJob(srt, { target = null, batch = 60 } = {}) {
  const path = jobPathFor(srt)
  const source = await readSrt(srt)
  const fp = fingerprint(source)
  const build = (tgt, size) => {
    const job = EMPTY_JOB(srt, tgt ?? 'zh', size)
    job.fingerprint = fp
    job.cues = source.map((c) => ({ i: c.index, start: c.start, end: c.end, source: c.text, translation: null }))
    return job
  }
  if (existsSync(path)) {
    const job = JSON.parse(await readFile(path, 'utf8'))
    // 旧版本写的 job 没有指纹：时间轴和原文都对得上才认，否则按新字幕重建
    const subtitleChanged = job.fingerprint ? job.fingerprint !== fp : !sameSkeleton(job.cues ?? [], source)
    // 目标语言换了，旧译文不能顶用（否则 .en.srt 里会是中文）
    const langChanged = Boolean(target && job.target && job.target !== target)
    if (subtitleChanged || langChanged) {
      const rebuilt = build(target ?? job.target, job.batch ?? batch)
      rebuilt.rebuiltFrom = {
        reason: subtitleChanged ? 'subtitle-changed' : 'target-changed',
        previousTarget: job.target ?? null,
        previousCues: (job.cues ?? []).length,
        createdAt: job.createdAt ?? null,
      }
      return { job: rebuilt, path, fresh: true, stale: true }
    }
    if (!job.fingerprint) job.fingerprint = fp
    return { job, path, fresh: false }
  }
  return { job: build(target, batch), path, fresh: true }
}

export async function saveJob(path, job) {
  // 原子替换 + 重试：翻译批次、队列和面板可能同时落盘，覆盖会写出半截 JSON
  await atomicWriteFile(path, JSON.stringify(job, null, 1))
  return path
}

export function progress(job) {
  const done = job.cues.filter((c) => c.translation).length
  return { total: job.cues.length, done, left: job.cues.length - done }
}

/** Next contiguous block of untranslated cues, rendered as `i<TAB>text` lines. */
export function nextBatch(job, size = job.batch) {
  const startAt = job.cues.findIndex((c) => !c.translation)
  if (startAt < 0) return null
  const slice = job.cues.slice(startAt, startAt + size)
  return {
    from: slice[0].i,
    to: slice[slice.length - 1].i,
    count: slice.length,
    text: slice.map((c) => `${c.i}\t${c.source.replace(/\n/g, ' ')}`).join('\n'),
  }
}

/**
 * Accept `i<TAB>译文` lines (one per cue). Returns what was applied and what was
 * rejected, so a malformed batch never silently loses cues.
 */
export function applyTranslations(job, raw) {
  const applied = []
  const invalid = []
  const byIndex = new Map(job.cues.map((c) => [c.i, c]))
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const m = line.match(/^\s*\[?(\d+)\]?[\s\t:：.、]+(.*)$/)
    if (!m) { invalid.push(line.slice(0, 60)); continue }
    const cue = byIndex.get(Number(m[1]))
    const text = m[2].trim()
    if (!cue) { invalid.push(`no cue ${m[1]}`); continue }
    if (!text) { invalid.push(`empty text for ${m[1]}`); continue }
    cue.translation = text
    applied.push(cue.i)
  }
  return { applied, invalid }
}

export function composeBilingual(job) {
  const cues = job.cues.map((c) => ({
    start: c.start, end: c.end, text: c.translation ? `${c.source}\n${c.translation}` : c.source,
  }))
  return toSrt(cues)
}

export function bilingualPathFor(srt, target = 'zh') {
  const ext = extname(srt)
  const stem = basename(srt, ext)
  return join(dirname(srt), `${stem}.${target}${ext}`)
}

function cps(text, start, end) {
  const dur = Math.max(0.2, end - start)
  return text.replace(/\s+/g, '').length / dur
}

/**
 * Hard checks only: cue alignment, empty or untranslated lines, timing drift,
 * reading speed. Semantic accuracy is not something this can prove.
 */
export function verify(source, target, { maxCps = 17, maxDrift = 0.05, target_lang = 'zh', glossary = '' } = {}) {
  const pairs = String(glossary || '').split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean)
    .map((x) => x.split(/=|=>/).map((y) => y.trim()))
    .filter((p) => p.length === 2 && p[0] && p[1])
  const issues = []
  if (source.length !== target.length) {
    issues.push({ kind: 'cue-count', level: 'error', detail: `source ${source.length} vs target ${target.length} cues` })
  }
  const n = Math.min(source.length, target.length)
  let untranslated = 0
  let emptied = 0
  const fast = []
  const drift = []
  for (let i = 0; i < n; i += 1) {
    const s = source[i]
    const t = target[i]
    if (Math.abs(s.start - t.start) > maxDrift || Math.abs(s.end - t.end) > maxDrift) {
      drift.push(`${t.index} ${fmtTs(s.start)}/${fmtTs(t.start)}`)
    }
    const lines = t.text.split('\n')
    const tgt = lines.length > 1 ? lines[lines.length - 1] : lines[0]
    if (!tgt.trim()) emptied += 1
    else if (tgt.trim() === s.text.trim()) untranslated += 1
    const rate = cps(tgt, t.start, t.end)
    if (rate > maxCps) fast.push(`${t.index} ${fmtTs(t.start)} ${rate.toFixed(1)}cps`)
    if (target_lang === 'zh') {
      const kana = (tgt.match(/[\u3040-\u30ff]/g) ?? []).length
      const cjk = (tgt.match(/[\u3040-\u30ff\u4e00-\u9fff]/g) ?? []).length
      if (cjk >= 4 && kana / cjk > 0.3) issues.push({ kind: 'kana-residue', level: 'warn', detail: `${t.index} ${fmtTs(t.start)} ${tgt.slice(0, 40)}` })
    }
  }
  if (pairs.length) {
    const missed = []
    for (let i = 0; i < n; i += 1) {
      const s = source[i]; const tt = target[i]
      const tgt = tt.text.split('\n').slice(-1)[0]
      for (const [from, to] of pairs) {
        if (s.text.includes(from) && !tgt.includes(to)) missed.push(`${tt.index} ${from}→${to}`)
      }
    }
    if (missed.length) issues.push({ kind: 'glossary', level: 'warn', detail: `${missed.length} cue(s) not using the agreed term: ${missed.slice(0, 5).join('; ')}` })
  }
  if (emptied) issues.push({ kind: 'empty-translation', level: 'error', detail: `${emptied} cue(s)` })
  const stiffRatio = n ? target.filter((t) => /进行|使得|旨在|致力于|与此同时|不仅仅|极大地|显著地|在一定程度上|需要注意的是|总的来说/.test(t.text)).length / n : 0
  if (stiffRatio >= 0.15) {
    issues.push({ kind: 'translationese', level: 'warn', detail: `${(stiffRatio * 100).toFixed(0)}% 的条目含书面腔词，建议跑 subtitle_job action=polish` })
  }
  if (untranslated) issues.push({ kind: 'untranslated', level: 'warn', detail: `${untranslated} cue(s) identical to source` })
  if (drift.length) issues.push({ kind: 'timing-drift', level: 'error', detail: `${drift.length} cue(s): ${drift.slice(0, 5).join(', ')}` })
  if (fast.length) issues.push({ kind: 'reading-speed', level: 'warn', detail: `${fast.length} cue(s): ${fast.slice(0, 5).join(', ')}` })
  return {
    ok: !issues.some((x) => x.level === 'error'),
    cues: { source: source.length, target: target.length },
    issues,
    notes: 'Hard checks only; wording quality is not judged here.',
  }
}
