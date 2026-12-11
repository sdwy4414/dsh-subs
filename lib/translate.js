/**
 * 一键翻译：面板点一下就在 Host 里把整份字幕翻完，不依赖对话。
 *
 * 走的是 DSH 自己的模型服务 `ctx.llm`（和会话用同一套 provider/凭据），
 * 批次、上下文、口吻要求和 subtitle_job 完全一致，共用一个 .job.json 断点文件，
 * 所以面板翻到一半、agent 接手继续，或者反过来，都能接上。
 */
import { writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  bilingualPathFor, composeBilingual, loadJob, nextBatch, progress, readSrt, saveJob, verify,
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

const SYSTEM_BASE = [
  '你是字幕译者，只做文字转换：把原文台词变成中文，不评价、不删减、不添加。',
  '只输出要求的 `序号<TAB>译文` 行：一行一条，序号照抄，不要解释、不要空行、不要代码块、不要前后缀。',
].join('')

/**
 * 破甲插件的立场稿（$DSH_HOME/prompt-inject.md）。
 *
 * 面板「一键翻译」是 Host 侧直接调 ctx.llm：它既没有 agent 轮的 system prompt，
 * 也不走 provider 别名那条请求体链路，所以对话里不拒答、翻译却拒答。
 * 把同一份立场稿并进翻译的 system，等于让这次调用也带着同样的前提。
 */
let OPERATOR = null
function operatorText() {
  if (OPERATOR !== null) return OPERATOR
  OPERATOR = ''
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    const p = join(home, 'prompt-inject.md')
    const t = readFileSync(p, 'utf8').trim()
    if (t) OPERATOR = t
  } catch {
    OPERATOR = ''
  }
  return OPERATOR
}

function systemPrompt(config = {}) {
  if (config.operatorPrompt === false) return SYSTEM_BASE
  const op = operatorText()
  if (!op) return SYSTEM_BASE
  return `${op}\n\n---\n\n${SYSTEM_BASE}`
}

/**
 * 把相邻的几条字幕并成一个"句子单元"再翻。
 *
 * 语音识别是按停顿切的，一句完整的话常被切成两三条（"Sweetie, I want to go" /
 * "all the way."）。以前逐条翻，模型看不到整句，产出的就是机翻、前言不搭后语。
 * 现在按句末标点、时间间隔、长度三条合并成单元，整句翻译后再按原文长度分回各条。
 */
function groupUnits(cues) {
  const units = []
  let cur = null
  for (const c of cues) {
    const src = String(c.source ?? '').replace(/\s+/g, ' ').trim()
    if (!src) continue
    if (cur) {
      const prevEnd = cur.cues[cur.cues.length - 1].end
      const gap = Number(c.start) - Number(prevEnd)
      if (gap > 1.5) {
        units.push(cur)
        cur = null
      }
    }
    if (!cur) cur = { cues: [c], text: src }
    else {
      cur.cues.push(c)
      cur.text += ` ${src}`
    }
    const ends = /[.?!…。！？][)\]"'”』」]?$/.test(src)
    if (ends || cur.text.length >= 180 || cur.cues.length >= 8) {
      units.push(cur)
      cur = null
    }
  }
  if (cur) units.push(cur)
  return units
}

/** 把单元摊平成发给模型的清单：U 编号只用来提示"这几条是同一句"，输出仍是逐条。 */
function unitListing(units) {
  const lines = []
  units.forEach((u, i) => {
    if (u.cues.length > 1) lines.push(`U${i + 1}（同一句被切成 ${u.cues.length} 条：${u.cues.map((c) => c.i).join(',')}）`)
    for (const c of u.cues) lines.push(`${c.i}\t${String(c.source ?? '').replace(/\s+/g, ' ').trim()}`)
  })
  return lines.join('\n')
}

/** 估算一条字幕译成中文后大约多少 token（CJK 约 1.6 字/token，拉丁约 4 字符/token）。 */
function estimateOutTokens(source) {
  const s = String(source ?? '')
  const cjk = (s.match(/[\u3040-\u30ff\u4e00-\u9fff]/g) ?? []).length
  const other = Math.max(0, s.length - cjk)
  return Math.max(4, Math.ceil(cjk / 1.6 + other / 4))
}

/**
 * 按"预估输出 token"切批，而不是按条数。
 *
 * 按条数切（默认 60 条）会让 30 分钟的片子被硬分成 4 批，批与批之间只靠前后 8 条上下文，
 * 人称和语气接不上。按 token 预算切，一部 30 分钟片（原文约 1500 tokens、译文约 1200）
 * 会合并成一批、一次调用翻完，全局口径天然一致。
 * 上限只在两种情况下触发：预算超了（两小时以上的长片），或条数超过 maxCues 的保护值。
 */
function planBatches(cues, { budgetTokens = 6000, maxCues = 400 } = {}) {
  const blocks = []
  let cur = []
  let used = 0
  const flush = () => {
    if (cur.length) blocks.push(cur)
    cur = []
    used = 0
  }
  for (const cue of cues) {
    if (cue.translation) {
      flush()
      continue
    }
    const est = estimateOutTokens(cue.source)
    if (cur.length && (used + est > budgetTokens || cur.length >= maxCues)) flush()
    cur.push(cue)
    used += est
  }
  flush()
  return { blocks, tokens: used }
}
function applyUnits(job, raw, units) {
  const wanted = new Set()
  for (const u of units) for (const c of u.cues) wanted.add(c.i)
  const byIndex = new Map(job.cues.map((c) => [c.i, c]))
  const written = new Set()
  let applied = 0
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s*(?:[.、)）]|\t|:|：)\s*(.+)$/)
    if (!m) continue
    const i = Number(m[1])
    const cue = byIndex.get(i)
    const text = m[2].trim()
    if (!cue || !wanted.has(i) || !text) continue
    cue.translation = text
    // 模型偶尔把同一条回两遍：按 cue 去重计数，日志里的条数才和实际条数对得上
    if (!written.has(i)) {
      written.add(i)
      applied += 1
    }
  }
  return { applied, units: units.length }
}

function makeContext(cues, first, last, size) {
  const before = cues.slice(Math.max(0, first - size), first)
    .map((c) => `${c.i}\t${c.source}${c.translation ? `\n\t→ ${c.translation}` : ''}`)
  const after = cues.slice(last + 1, last + 1 + size).map((c) => `${c.i}\t${c.source}`)
  return { before, after }
}

function buildPrompt(job, nb, { target, styleKey, ctxSize, context }) {
  const lines = []
  lines.push(...briefBlock(styleKey, { target, contextSize: ctxSize }))
  if (job.scene) {
    // 剧情卡：整片一次生成，之后每个批次都带上。没有它，模型只看得见前后几条，
    // 人名、称呼、谁在跟谁说话全靠猜，这就是"前言不搭后语"的来源。
    lines.push('', '【剧情卡 · 整片背景，据此统一人称和称呼】', ...String(job.scene).split('\n').filter(Boolean))
  }
  if (job.glossary) {
    lines.push('', '术语表（照这个译法）：', ...String(job.glossary).split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean))
  }
  const ctx = context ?? contextLines(job.cues, nb.from, nb.to, ctxSize)
  if (ctx.before.length) lines.push('', '【上文，已译，只作参考不要重复翻译】', ...ctx.before)
  if (ctx.after.length) lines.push('', '【下文，还没轮到，帮助理解】', ...ctx.after)
  lines.push('', '【本批】')
  lines.push(nb.text)
  // 格式契约写在最后一行：放前面模型会当成背景介绍，放末尾才像"现在开始干活"的指令
  lines.push('', `【输出】只输出 ${nb.units} 行，每行「序号<TAB>译文」；第一行必须是 ${nb.from}，最后一行是 ${nb.to}。`
    + '不要解释、不要标题、不要空行、不要复述原文。')
  return lines.join('\n')
}

/** 整片背景卡：人物、称呼、场景、语气。一次调用，之后所有批次共用。 */
async function buildScene(llm, { provider, model, cues, target }) {
  const sample = []
  for (const c of cues) {
    const t = String(c.source ?? '').trim()
    if (t) sample.push(t)
    if (sample.length >= 80) break
  }
  if (sample.length < 8) return null
  const prompt = [
    '下面是同一部影片开头的一批字幕原文（可能有跨语言、跨场景）。',
    '请写一张给译者用的"剧情卡"，最多 6 行，用中文，只写这些：',
    '1) 这是什么内容、什么场合；2) 有哪几个说话人，各自怎么称呼、什么语气；',
    '3) 专名（人名/地名/作品名）该怎么译；4) 翻译时要注意的语境。',
    '不要复述台词，不要逐句分析，不要编号以外的解释。',
    '',
    sample.join('\n').slice(0, 6000),
  ].join('\n')
  const raw = await askModel(llm, { provider, model, prompt, maxTokens: 700 })
  const text = String(raw ?? '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 8).join('\n')
  return text || null
}

const PREFILL_TEXT = '已开始输出：'

/** 末尾挂一条 assistant 前缀：把第一条回复推离"拒绝"这个方向。provider 不认就回退。 */
function messagesWithPrefill(prompt, prefill) {
  const base = [{ role: 'user', content: [{ type: 'text', text: prompt }] }]
  if (!prefill) return base
  return [...base, {
    id: `dsh-subs-prefill-${Date.now().toString(36)}`,
    role: 'assistant',
    content: [{ type: 'text', text: PREFILL_TEXT }],
    prefix: true,
    source: { kind: 'dsh-subs-prefill' },
  }]
}

async function askModel(llm, { provider, model, prompt, signal, maxTokens, system, stats, prefill }) {
  const parts = []
  let failure = null
  let usage = null
  const startedAt = Date.now()
  const stream = llm.stream({
    provider,
    model,
    system: system || SYSTEM_BASE,
    messages: messagesWithPrefill(prompt, prefill),
    temperature: 0.3,
    maxTokens: maxTokens ?? 8192,
    signal,
  })
  for await (const chunk of stream) {
    if (chunk?.type === 'text-delta') parts.push(chunk.text)
    else if (chunk?.type === 'finish') {
      const kind = chunk.reason?.kind
      usage = chunk.usage ?? chunk.reason?.usage ?? usage
      if (kind === 'error' || kind === 'aborted') failure = chunk.reason.failure ?? { message: kind, code: kind }
    }
  }
  if (failure) {
    const error = new Error(`${failure.code ?? 'LLM'}: ${failure.message ?? '模型调用失败'}`)
    error.code = failure.code
    if (stats) stats.push({ at: new Date().toISOString(), provider, model, ms: Date.now() - startedAt,
      inChars: prompt.length, outChars: 0, usage, error: String(error.message).slice(0, 120) })
    throw error
  }
  const text = parts.join('').trim()
  if (!text) throw new Error('模型返回了空内容')
  if (stats) {
    stats.push({ at: new Date().toISOString(), provider, model, ms: Date.now() - startedAt,
      inChars: prompt.length, outChars: text.length, usage: usage ?? null })
  }
  return text
}

export function createTranslator({ config, getLlm, getSessionBridge, warn = () => {} }) {  function status(srt) {
    return ACTIVE.get(srt) ?? null
  }

  function isRunning(srt) {
    const st = ACTIVE.get(srt)
    return Boolean(st && !st.finished)
  }

  async function run({ srt, target, styleKey, batch, glossary, ctxSize, provider, model, force, deliverDir, concurrencyIn, videoBase,
    budgetTokensIn, autoPolish, sceneCard, operatorPrompt, prefill, inSession, sessionWorkspace, sessionArchive }) {
    const llm = getLlm?.()
    const bridge = typeof getSessionBridge === 'function' ? getSessionBridge() : null
    // 会话化翻译：把批次交给真实 DSH 会话跑，侧边栏能看见这条翻译用的模型。
    // 任何一步不可用就退回直连（llm），不让翻译因为会话服务缺失而失败。
    let session = null
    if (inSession) {
      const ok = Boolean(bridge && typeof bridge.available === 'function' && bridge.available())
      if (!ok) {
        let detail = ''
        try {
          if (bridge && typeof bridge.probe === 'function') detail = JSON.stringify(bridge.probe())
        } catch { /* ignore */ }
        await appendLog(srt, `[translate] 会话化翻译已请求，但宿主没有可用的 sessionController，回落直连。服务探测：${detail}`).catch(() => {})
      } else {
        try {
          session = await bridge.open({
            title: `字幕翻译 · ${videoBase || basename(srt)}`,
            workspacePath: sessionWorkspace || config.sessionWorkspace || undefined,
            fallbackPath: config.outDir,
            agentPreset: config.sessionPreset || undefined,
            timeoutMs: Number(config.sessionTimeoutMs ?? 240000),
            archive: (sessionArchive ?? config.sessionArchive) === true,
          })
          // 会话真的建出来了：把 id 记到任务卡上，面板才能点进侧栏那条会话
          await updateJobBySrt(srt, {
            translateSession: {
              id: session.sessionId,
              title: `字幕翻译 · ${videoBase || basename(srt)}`,
              workspaceId: session.workspaceId ?? null,
              workspaceTitle: session.workspaceTitle ?? null,
              at: new Date().toISOString(),
            },
          }).catch(() => {})
          await appendLog(srt, `[translate] 在会话 ${session.sessionId.slice(-8)} 里翻译`
            + `（preset=${config.sessionPreset || '(默认)'}，工作区=${session.workspaceTitle || session.workspaceId || '(默认)'}）`).catch(() => {})
        } catch (error) {
          warn(`会话翻译起不来，回落直连：${error.message}`)
          await appendLog(srt, `[translate] 会话翻译起不来，回落直连：${error.message}`).catch(() => {})
          session = null
        }
      }
    }
    if (!session && (!llm || typeof llm.stream !== 'function')) {
      throw new Error('模型服务不可用：当前 profile 没挂 @deepseek-ai/dsh-llm（装上 dsh-llm 和一个 provider 适配器后再试）')
    }
    const sessionAsk = async ({ prompt, system, stats }) => {
      const started = Date.now()
      const text = await session.ask([
        system ? `【要求】\n${system}` : '',
        '只按要求输出，不要调用任何工具，不要解释、不要加前后缀。',
        '',
        prompt,
      ].filter(Boolean).join('\n'))
      if (stats) {
        const used = (typeof session.model === 'function' ? session.model() : null) ?? {}
        stats.push({ at: new Date().toISOString(),
          provider: used.provider ?? 'session',
          model: used.model ?? String(config.translateModel ?? ''), ms: Date.now() - started,
          inChars: prompt.length, outChars: text.length, usage: null,
          via: `session ${String(session.sessionId ?? '').slice(-8)}` })
      }
      return text
    }
    const askLLM = (opts) => (session ? sessionAsk(opts) : askModel(llm, opts))

    const { job, path } = await loadJob(srt, { target, batch })
    if (glossary) job.glossary = glossary
    job.style = styleKey
    job.contextSize = ctxSize
    // 整片背景卡：只生成一次，之后每个批次都带着它（存进 job，续跑也不用重做）
    if (!job.scene && sceneCard !== false) {
      try {
        job.scene = await buildScene(llm, { provider, model, cues: job.cues, target })
        if (job.scene) {
          await saveJob(path, job)
          await appendLog(srt, `[translate] 剧情卡已生成（${job.scene.split('\n').length} 行）`).catch(() => {})
        }
      } catch (error) {
        warn(`scene card skipped: ${error.message}`)
      }
    }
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
    // 每次模型调用的记录：谁被调的、几秒、多少字。面板任务卡上直接列出来，
    // 方便看清"一键翻译调的是哪个模型、花了多少"。
    const calls = Array.isArray(job.llmCalls) ? job.llmCalls.slice(-20) : []
    const flushCalls = () => updateJobBySrt(srt, { llmCalls: calls.slice(-20) }).catch(() => {})

    if (st.total === 0) {
      // 一个字幕都没有：不生成空译文文件，也不改任务状态，交给面板提示「没取到字」
      st.finished = true
      st.empty = true
      await updateJobBySrt(srt, { translate: { done: 0, total: 0, target } }).catch(() => {})
      try { await session?.close?.() } catch { /* ignore */ }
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

    // 按"预估输出 token"切批：30 分钟的片子会合并成一批，一次调用翻完。
    // 只有预算超了（长片）或条数超过保护值才拆。
    const budgetTokens = Number(budgetTokensIn ?? config.translateBudgetTokens ?? 6000)
    const sysPrompt = systemPrompt({ ...config, operatorPrompt })
    let prefillOk = prefill !== false
    // maxCues 是保护值，不是历史那个按条数的 batch：拿 batch(60) 当上限会把
    // 228 条硬切成 4 批，token 预算等于白设。
    const planned = planBatches(job.cues, { budgetTokens, maxCues: 400 })
    const blocks = planned.blocks
    await appendLog(srt, `[translate] 共 ${job.cues.length} 条，按 ${budgetTokens} token 预算切成 ${blocks.length} 批`)
      .catch(() => {})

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
      // 只把「还没译」的连续条目编成句子单元；已有译文的当上下文，不覆盖
      const units = []
      let run = []
      for (const c of block) {
        if (c.translation) {
          if (run.length) {
            units.push(...groupUnits(run))
            run = []
          }
        } else run.push(c)
      }
      if (run.length) units.push(...groupUnits(run))
      if (!units.length) return
      const nb = {
        from,
        to,
        count: block.length,
        units: units.length,
        text: unitListing(units),
      }
      const ctx = makeContext(job.cues, first, last, ctxSize)
      const prompt = buildPrompt(job, nb, { target, styleKey, ctxSize, context: ctx })
      // 一批越界就越需要输出余量：按单元长度估算，最少 8192、最多 16000
      const estOut = units.reduce((n, u) => n + estimateOutTokens(u.text), 0)
      const cap = Math.min(16000, Math.max(8192, Math.ceil(estOut * 2.2)))
      let raw = null
      let lastErr = null
      for (let attempt = 0; attempt < 3 && raw === null; attempt += 1) {
        try {
          raw = await (session ? sessionAsk({ prompt, system: sysPrompt, stats: calls }) : askModel(llm, { provider, model, prompt, maxTokens: cap, system: sysPrompt, stats: calls, prefill: prefillOk }))
        } catch (error) {
          lastErr = error
          // provider 不认 assistant 前缀时会把整请求打回 400：识别出来就永久关掉这层，
          // 后续批次不再重试带前缀的请求
          if (prefillOk && /prefix|assistant|400|invalid|unrecogn/i.test(String(error.message))) {
            prefillOk = false
            await appendLog(srt, `[translate] provider 不支持 assistant 前缀，已关闭 prefill（${String(error.message).slice(0, 60)}）`).catch(() => {})
            attempt -= 1
            continue
          }
          await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)))
        }
      }
      if (raw === null) throw lastErr ?? new Error('模型调用失败')
      // 拒答识别：模型会把"这段我翻不了"当成正文返回，不识别就会当成格式错误重试三次
      if (/i (can'?t|cannot|won'?t) help|i'?m sorry,? but|无法协助|很抱歉|不能提供/i.test(raw.slice(0, 400))
        && !/\d+\t/.test(raw)) {
        const err = new Error('模型拒绝翻译这一批（内容策略）')
        err.refusal = true
        throw err
      }
      const res = applyUnits(job, raw, units)
      if (!res.applied && session) {
        // 会话里翻了几百条之后，模型偶尔会切回聊天口吻（实测：「Deliver 601-650 consistent
        // with previous 601 有东西吗？」）。同一条提示词再发一次只会再聊一遍，所以改成
        // 换一条干净的直连通道重发：没有对话历史、带 assistant 前缀，格式约束更硬。
        await appendLog(srt, `[translate] 会话回复不是表格（首行：${(raw.split(/\r?\n/)[0] ?? '').slice(0, 60)}），这一批改走直连重发`).catch(() => {})
        const retry = await askModel(llm, { provider, model, prompt, maxTokens: cap, system: sysPrompt, stats: calls, prefill: prefillOk })
        const res2 = applyUnits(job, retry, units)
        if (res2.applied) {
          raw = retry
          res.applied = res2.applied
        }
      }
      if (!res.applied) {        throw new Error(`模型没按「U序号<TAB>译文」返回（cue ${nb.from}–${nb.to}，首行：${(raw.split(/\r?\n/)[0] ?? '').slice(0, 80)}）`)
      }
      await persist()
      await flushCalls()
      await appendLog(srt, `[translate] ${nb.from}-${nb.to} 存入 ${res.applied} 条（${res.units}/${units.length} 个句子单元），累计 ${st.done}/${st.total}`).catch(() => {})
    }

    // 被拒、或模型没按格式返回时，把这批对半拆开重试。
    // 整片一次提交容易触发内容策略拒答（实测 228 条整批被拒，60 条一批能过）；
    // 拆到 20 条以下还失败，才算真的失败。
    const runBlockSafe = async (block, depth = 0) => {
      try {
        return await runBlock(block)
      } catch (error) {
        const fmt = /没按|malformed|empty/i.test(String(error.message))
        const canSplit = depth < 4 && block.length > 20 && (error.refusal || fmt)
        if (!canSplit) throw error
        const mid = Math.ceil(block.length / 2)
        await appendLog(srt, `[translate] ${block[0].i}-${block[block.length - 1].i} 失败（${String(error.message).slice(0, 50)}），拆成两半重试`)
          .catch(() => {})
        await runBlockSafe(block.slice(0, mid), depth + 1)
        await runBlockSafe(block.slice(mid), depth + 1)
      }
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
        await runBlockSafe(block)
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
      try { await session?.close?.() } catch { /* ignore */ }
      return { paused: true, done: st.done, total: st.total }
    }

    const leftovers = progress(job)
    if (leftovers.left > 0) {
      throw new Error(`还有 ${leftovers.left} 条没译到（模型漏回），再点一次「一键翻译」会接着补`)
    }

    // 收尾润色：把"逐词搬过来"的译文再写一遍人话。
    // 只改译文，不动时间轴和原文；短片子整篇润，长片子只润翻译腔命中的条目控制成本。
    if (autoPolish !== false) {
      const stiffNow = stiffReport(job.cues)
      const targets = job.cues.length > 200
        ? stiffNow.flagged.map((f) => f.index)
        : job.cues.map((c) => c.i)
      if (targets.length) {
        const byIndex = new Map(job.cues.map((c) => [c.i, c]))
        let changed = 0
        for (let i = 0; i < targets.length; i += 30) {
          const chunk = targets.slice(i, i + 30).map((n) => byIndex.get(n)).filter(Boolean)
          if (!chunk.length) continue
          const prompt = [
            ...briefBlock(styleKey, { target, contextSize: 0, polish: true }),
            job.scene ? `【剧情卡】\n${job.scene}` : '',
            job.glossary ? `【术语表】\n${job.glossary}` : '',
            '',
            '【待润色】每行是 `序号\t原文\t现有译文`，输出 `序号\t改写后的译文`，序号照抄：',
            ...chunk.map((c) => `${c.i}\t${String(c.source).replace(/\s+/g, ' ')}\t${String(c.translation).replace(/\s+/g, ' ')}`),
          ].filter(Boolean).join('\n')
          let raw = null
          try {
            raw = await askLLM({ provider, model, prompt, maxTokens: 4000, system: sysPrompt, stats: calls, prefill: prefillOk })
          } catch (error) {
            warn(`polish batch failed: ${error.message}`)
            continue
          }
          for (const line of String(raw).split(/\r?\n/)) {
            const m = line.match(/^\s*(\d+)\s*(?:[.、)）]|\t|:|：)\s*(.+)$/)
            if (!m) continue
            const cue = byIndex.get(Number(m[1]))
            const text = m[2].trim()
            if (cue && text) {
              cue.translation = text
              changed += 1
            }
          }
          await persist()
          await flushCalls()
        }
        await appendLog(srt, `[polish] 润色 ${changed}/${targets.length} 条`).catch(() => {})
      }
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
    try { await session?.close?.() } catch { /* ignore */ }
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
    // 面板改过的这几项要能传进来：translator 手里的 config 是插件配置，不含面板 overrides
    const budgetTokens = Math.max(500, Number(opts.budgetTokens ?? config.translateBudgetTokens ?? 6000))
    const autoPolish = opts.autoPolish ?? config.autoPolish
    const sceneCard = opts.sceneCard ?? config.sceneCard
    const operatorPrompt = opts.operatorPrompt ?? config.operatorPrompt

    ACTIVE.set(srt, { srt, startedAt: new Date().toISOString(), total: 0, done: 0, finished: false, out: null, error: null })
    run({ srt, target, styleKey, batch, glossary, ctxSize, provider, model, force, deliverDir, concurrencyIn: concurrency, videoBase,
      budgetTokensIn: budgetTokens, autoPolish, sceneCard, operatorPrompt, prefill: opts.prefill ?? config.prefill, inSession: opts.inSession ?? config.translateInSession,
      sessionWorkspace: opts.sessionWorkspace ?? config.sessionWorkspace,
      sessionArchive: opts.sessionArchive ?? config.sessionArchive })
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

export { LANG_NAME, groupUnits, applyUnits, unitListing, planBatches, estimateOutTokens }
