/**
 * 一键翻译：面板点一下就在 Host 里把整份字幕翻完，不依赖对话。
 *
 * 走的是 DSH 自己的模型服务 `ctx.llm`（和会话用同一套 provider/凭据），
 * 批次、上下文、口吻要求和 subtitle_job 完全一致，共用一个 .job.json 断点文件，
 * 所以面板翻到一半、agent 接手继续，或者反过来，都能接上。
 */
import { writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  applyTranslations, bilingualPathFor, composeBilingual, loadJob, nextBatch, progress, readSrt, saveJob, verify,
} from './srt.js'
import { appendLog, updateJobBySrt } from './state.js'
import { briefBlock, contextLines, stiffReport, STYLES } from './style.js'

/** 全插件共享：哪个 srt 正在被翻译。subtitle_job 工具也查它，避免两边同时写 job.json。 */
const ACTIVE = new Map()

export function translateActive(srt) {
  const st = ACTIVE.get(srt)
  return Boolean(st && !st.finished)
}

const LANG_NAME = { zh: '中文', en: '英文', ja: '日文', ko: '韩文' }

/** 术语表起草：从抽样字幕里挑专名，返回 `原文=译文` 行。 */
export async function draftGlossary({ llm, provider, model, text, target = 'zh', limit = 25 }) {
  if (!llm || typeof llm.stream !== 'function') throw new Error('模型服务不可用')
  const lang = LANG_NAME[target] ?? '中文'
  const prompt = [
    `下面是同一部影片的字幕片段（按时间抽样）。目标语言是${lang}。`,
    '请挑出需要统一译法的专有名词：人名、地名、机构名、品牌、作品名、频道用语、反复出现的关键名词。',
    '每行输出一条，格式严格为 `原文=译文`，最多 ' + limit + ' 条。',
    '不要编号、不要解释、不要空行、不要收普通词汇或整句。',
    '原文里没有值得统一的词就返回空。',
    '',
    '【字幕片段】',
    String(text ?? '').slice(0, 14000),
  ].join('\n')
  const raw = await askModel(llm, { provider, model, prompt, maxTokens: 1200 })
  const lines = []
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = line.trim().replace(/^[-*\d.、)\s]+/, '').replace(/[＝]/g, '=')
    if (!cleaned || !cleaned.includes('=')) continue
    const [from, ...rest] = cleaned.split('=')
    const to = rest.join('=').trim()
    if (!from.trim() || !to) continue
    if (from.trim().length > 60 || to.length > 60) continue
    lines.push(`${from.trim()}=${to}`)
  }
  return [...new Set(lines)].slice(0, limit)
}

const SYSTEM = '你是一个专业的字幕译者。只输出要求的 `序号<TAB>译文` 行：一行一条，序号照抄，不要解释、不要空行、不要代码块、不要前后缀。'

function makeContext(cues, first, last, size) {
  const before = cues.slice(Math.max(0, first - size), first)
    .map((c) => `${c.i}\t${c.source}${c.translation ? `\n\t→ ${c.translation}` : ''}`)
  const after = cues.slice(last + 1, last + 1 + size).map((c) => `${c.i}\t${c.source}`)
  return { before, after }
}

function buildPrompt(job, nb, { target, styleKey, ctxSize, context }) {
  const lines = []
  lines.push(...briefBlock(styleKey, { target, contextSize: ctxSize }))
  if (job.glossary) {
    lines.push('', '术语表（照这个译法）：', ...String(job.glossary).split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean))
  }
  const ctx = context ?? contextLines(job.cues, nb.from, nb.to, ctxSize)
  if (ctx.before.length) lines.push('', '【上文，已译，只作参考不要重复翻译】', ...ctx.before)
  if (ctx.after.length) lines.push('', '【下文，还没轮到，帮助理解】', ...ctx.after)
  lines.push('', '【本批】')
  lines.push(nb.text)
  return lines.join('\n')
}

async function askModel(llm, { provider, model, prompt, signal, maxTokens }) {
  const parts = []
  let failure = null
  const stream = llm.stream({
    provider,
    model,
    system: SYSTEM,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    temperature: 0.3,
    maxTokens: maxTokens ?? 8192,
    signal,
  })
  for await (const chunk of stream) {
    if (chunk?.type === 'text-delta') parts.push(chunk.text)
    else if (chunk?.type === 'finish') {
      const kind = chunk.reason?.kind
      if (kind === 'error' || kind === 'aborted') failure = chunk.reason.failure ?? { message: kind, code: kind }
    }
  }
  if (failure) {
    const error = new Error(`${failure.code ?? 'LLM'}: ${failure.message ?? '模型调用失败'}`)
    error.code = failure.code
    throw error
  }
  const text = parts.join('').trim()
  if (!text) throw new Error('模型返回了空内容')
  return text
}

export function createTranslator({ config, getLlm, warn = () => {} }) {  function status(srt) {
    return ACTIVE.get(srt) ?? null
  }

  function isRunning(srt) {
    const st = ACTIVE.get(srt)
    return Boolean(st && !st.finished)
  }

  async function run({ srt, target, styleKey, batch, glossary, ctxSize, provider, model, force, deliverDir, concurrencyIn, videoBase }) {
    const llm = getLlm?.()
    if (!llm || typeof llm.stream !== 'function') {
      throw new Error('模型服务不可用：当前 profile 没挂 @deepseek-ai/dsh-llm（装上 dsh-llm 和一个 provider 适配器后再试）')
    }
    const { job, path } = await loadJob(srt, { target, batch })
    if (glossary) job.glossary = glossary
    job.style = styleKey
    job.contextSize = ctxSize
    if (force) {
      // 重新翻译：旧译文整份作废，按当前目标语言和口吻重来
      for (const cue of job.cues) cue.translation = null
      await saveJob(path, job)
    }

    const st = {
      srt, target, provider, model,
      startedAt: new Date().toISOString(),
      total: progress(job).total,
      done: progress(job).done,
      out: null, error: null, finished: false,
    }
    ACTIVE.set(srt, st)

    if (st.total === 0) {
      // 一个字幕都没有：不生成空译文文件，也不改任务状态，交给面板提示「没取到字」
      st.finished = true
      st.empty = true
      await updateJobBySrt(srt, { translate: { done: 0, total: 0, target } }).catch(() => {})
      return { empty: true, total: 0 }
    }

    const publish = async () => {
      const p = progress(job)
      st.done = p.done
      st.total = p.total
      await saveJob(path, job)
      await updateJobBySrt(srt, {
        stage: 'translate',
        status: 'running',
        translate: { done: p.done, total: p.total, target },
      }).catch(() => {})
    }
    await publish()

    const pauseFile = join(dirname(srt), 'PAUSE')
    const concurrency = Math.max(1, Math.min(4, Number(concurrencyIn ?? config.translateConcurrency ?? 2)))
    st.concurrency = concurrency

    // 按条数切块，块与块之间不重叠；只保留还有未译条目的块
    const blocks = []
    for (let i = 0; i < job.cues.length; i += batch) {
      const slice = job.cues.slice(i, i + batch)
      if (slice.some((c) => !c.translation)) blocks.push(slice)
    }

    // 写盘串行化：并发 worker 只改内存，落盘排成一条链，避免互相截断
    let writeChain = Promise.resolve()
    const persist = () => {
      writeChain = writeChain.then(() => publish())
      return writeChain
    }

    let stopped = false
    const runBlock = async (block) => {
      const from = block[0].i
      const to = block[block.length - 1].i
      const first = job.cues.indexOf(block[0])
      const last = job.cues.indexOf(block[block.length - 1])
      const nb = {
        from,
        to,
        count: block.length,
        text: block.map((c) => `${c.i}\t${c.source.replace(/\n/g, ' ')}`).join('\n'),
      }
      const ctx = makeContext(job.cues, first, last, ctxSize)
      const prompt = buildPrompt(job, nb, { target, styleKey, ctxSize, context: ctx })
      let raw = null
      let lastErr = null
      for (let attempt = 0; attempt < 3 && raw === null; attempt += 1) {
        try {
          raw = await askModel(llm, { provider, model, prompt })
        } catch (error) {
          lastErr = error
          await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)))
        }
      }
      if (raw === null) throw lastErr ?? new Error('模型调用失败')
      const { applied } = applyTranslations(job, raw)
      if (!applied.length) {
        throw new Error(`模型没按「序号<TAB>译文」返回（cue ${nb.from}–${nb.to}，首行：${(raw.split(/\r?\n/)[0] ?? '').slice(0, 80)}）`)
      }
      await persist()
      await appendLog(srt, `[translate] ${nb.from}-${nb.to} 存入 ${applied.length} 条，累计 ${st.done}/${st.total}`).catch(() => {})
    }

    const worker = async (queue, cursorBox) => {
      while (!stopped) {
        if (existsSync(pauseFile)) {
          stopped = true
          return
        }
        const index = cursorBox.n
        cursorBox.n += 1
        const block = queue[index]
        if (!block) return
        await runBlock(block)
      }
    }
    const runBlocks = async (queue) => {
      const cursorBox = { n: 0 }
      await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker(queue, cursorBox)))
      await writeChain
    }
    await runBlocks(blocks)

    // 并发块里模型偶尔漏回几条：对剩下的条目再排几轮，而不是直接判失败
    for (let round = 1; !stopped && progress(job).left > 0 && round <= 4; round += 1) {
      const pending = job.cues.filter((c) => !c.translation)
      const retry = []
      for (let i = 0; i < pending.length; i += batch) retry.push(pending.slice(i, i + batch))
      await appendLog(srt, `[translate] 补译第 ${round} 轮：剩 ${pending.length} 条`).catch(() => {})
      await runBlocks(retry)
    }

    if (stopped) {
      st.paused = true
      st.finished = true
      await saveJob(path, job)
      await updateJobBySrt(srt, {
        stage: 'paused',
        status: 'paused',
        translate: { done: st.done, total: st.total, target },
      }).catch(() => {})
      await appendLog(srt, `[translate] 已暂停在 ${st.done}/${st.total}，点「继续」清掉暂停标记后再点「一键翻译」接着翻`).catch(() => {})
      return { paused: true, done: st.done, total: st.total }
    }

    const leftovers = progress(job)
    if (leftovers.left > 0) {
      throw new Error(`还有 ${leftovers.left} 条没译到（模型漏回），再点一次「一键翻译」会接着补`)
    }

    const out = bilingualPathFor(srt, target)
    await writeFile(out, composeBilingual(job), 'utf8')
    st.out = out
    st.finished = true

    // 成品目录里也要有译文，别只留在工作区；文件名用视频名，免得多个任务都叫 asr.zh.srt 互相覆盖
    if (deliverDir) {
      try {
        const { copyFile, mkdir } = await import('node:fs/promises')
        await mkdir(deliverDir, { recursive: true })
        const name = videoBase ? `${videoBase}.${target}.srt` : basename(out)
        const dest = join(deliverDir, name)
        await copyFile(out, dest)
        st.delivered = dest
      } catch (error) {
        warn(`copy to deliverDir failed: ${error.message}`)
      }
    }

    let report = null
    try {
      report = verify(await readSrt(srt), await readSrt(out), { maxCps: 17, target_lang: target, glossary: job.glossary ?? '' })
    } catch (error) {
      warn(`verify skipped: ${error.message}`)
    }
    const stiff = stiffReport(job.cues)
    await updateJobBySrt(srt, {
      stage: 'translated',
      status: 'done',
      translate: { done: st.total, total: st.total, target },
      translated: out,
      translateReport: report ? { ok: report.ok, issues: report.issues.map((x) => x.kind) } : null,
      stiff: stiff.warn ? { ratio: stiff.ratio, sample: stiff.flagged.slice(0, 3).map((x) => x.index) } : null,
      error: null,
      translateError: null,
    }).catch(() => {})
    await appendLog(srt, `[translate] ##DONE## ${out}${report ? ` verify=${report.ok ? 'PASS' : 'FAIL'}` : ''}`).catch(() => {})
    return { out, report, stiff }
  }

  /** 后台起一次翻译；已经在跑就返回 running。 */
  function start(opts) {
    const srt = opts.srt
    if (!srt) return { started: false, error: 'no srt yet' }
    if (isRunning(srt)) return { started: false, running: true }
    const target = String(opts.target ?? 'zh').trim() || 'zh'
    const batch = Math.max(5, Math.min(200, Number(opts.batch ?? config.translateBatch ?? 60)))
    const styleKey = STYLES[opts.styleKey] ? opts.styleKey : (config.style ?? 'natural')
    const ctxSize = Math.max(0, Math.min(10, Number(opts.ctxSize ?? config.context ?? 3)))
    const provider = String(opts.provider ?? config.translateProvider ?? '').trim() || 'deepseek-official'
    const model = String(opts.model ?? config.translateModel ?? '').trim() || 'deepseek-flash'
    const glossary = String(opts.glossary ?? config.glossary ?? '').trim()
    const force = Boolean(opts.force)
    const deliverDir = String(opts.deliverDir ?? config.deliverDir ?? '').trim()
    const concurrency = Math.max(1, Math.min(4, Number(opts.concurrency ?? config.translateConcurrency ?? 2)))
    const videoBase = String(opts.videoBase ?? '').trim()

    ACTIVE.set(srt, { srt, startedAt: new Date().toISOString(), total: 0, done: 0, finished: false, out: null, error: null })
    run({ srt, target, styleKey, batch, glossary, ctxSize, provider, model, force, deliverDir, concurrencyIn: concurrency, videoBase })
      .catch((error) => {
        const st = ACTIVE.get(srt)
        if (st) {
          st.error = error.message
          st.finished = true
        }
        warn(`translate failed: ${error.message}`)
        updateJobBySrt(srt, { stage: 'translate-failed', translateError: error.message }).catch(() => {})
        appendLog(srt, `[translate] ##ERROR## ${error.message}`).catch(() => {})
      })
    return { started: true, provider, model, target, force, concurrency }
  }

  return { start, status, isRunning }
}

export { LANG_NAME }
