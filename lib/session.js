/**
 * 把翻译请求交给一个真实 DSH 会话去跑，而不是直接调 ctx.llm。
 *
 * 为什么：直连调用不出现在侧边栏，用户在会话列表里看不见「这条翻译用的是哪个模型」。
 * 走 sessionController 建出来的会话就是真会话，会出现在列表里，模型跟着 preset 走。
 *
 * 做法照 dsh-aurabot-qq：ctx.get('sessionController').create({workspaceId, agentPreset})
 * → rename 标题 → agents.get(sid) 拿活 agent → followup 送消息 →
 * 监听 ctx.on('session/event') 的 assistant/message 与 turn/end 取回复。
 *
 * 任何一步不可用都抛错，调用方回落到直连（见 translate.js 的 fallbackToDirect）。
 */

const textOf = (message) => {
  const parts = []
  for (const block of message?.content ?? []) {
    if (block && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('').trim()
}

export function createSessionBridge(ctx, { warn = () => {}, getServices } = {}) {
  const svc = (name) => {
    if (typeof getServices === 'function') {
      const bag = getServices() || {}
      if (bag[name]) return bag[name]
    }
    try {
      const direct = ctx?.[name]
      if (direct) return direct
      if (typeof ctx?.get === 'function') return ctx.get(name) ?? null
      return null
    } catch {
      return null
    }
  }

  const controller = () => svc('sessionController')

  function available() {
    const c = controller()
    return Boolean(c && typeof c.create === 'function')
  }

  /** 诊断用：宿主里哪些服务能拿到。 */
  function probe() {
    const out = {}
    for (const name of ['sessionController', 'sessions', 'agents', 'workspaceRegistry', 'webServer', 'llm']) {
      const v = svc(name)
      out[name] = v ? Object.keys(v).slice(0, 6).join(',') || 'object' : null
    }
    return out
  }

  async function ensureWorkspace(path) {
    const reg = svc('workspaceRegistry')
    if (!reg || !path) return null
    try {
      const norm = (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase()
      const list = typeof reg.list === 'function' ? reg.list() : []
      const hit = list.find((w) => norm(w.path) === norm(path))
      if (hit) return hit
      if (typeof reg.create === 'function') return await reg.create(path, '字幕翻译')
    } catch (error) {
      warn(`建工作区失败：${error.message}`)
    }
    return null
  }

  /**
   * 开一个翻译会话。返回 { ask(text, {timeoutMs}), close() }。
   * ask 内部把一轮的 assistant 正文取出来；超时或这一轮没正常结束就抛错。
   */
  async function open({ title, workspacePath, agentPreset, timeoutMs = 240000 }) {
    const c = controller()
    if (!c) throw new Error('宿主没有 sessionController，无法在会话里翻译')
    const ws = workspacePath ? await ensureWorkspace(workspacePath) : null
    const created = await c.create({ agentPreset: agentPreset || undefined })
    const sid = String(created?.sessionId ?? '')
    if (!sid) throw new Error('sessionController.create 没返回 sessionId')
    try {
      await c.rename({ sessionId: sid, title })
    } catch (error) {
      warn(`改会话标题失败：${error.message}`)
    }

    let agent = null
    try {
      agent = svc('agents')?.get?.(sid) ?? null
    } catch {
      agent = null
    }
    if (!agent && typeof c.resolveAgent === 'function') {
      const r = await c.resolveAgent(sid)
      agent = r?.agent ?? null
    }
    if (!agent || typeof agent.followup !== 'function') {
      throw new Error('拿不到这个会话的活 agent')
    }

    const state = { lastText: '', turn: null, waiters: [] }
    const sidOf = (session) => String(session?.id ?? session?.sessionId ?? session?.key ?? '')
    const onEvent = (session, event) => {
      if (sidOf(session) && sidOf(session) !== sid) return
      const type = event?.type
      if (type === 'assistant/message') {
        const t = textOf(event.data?.message)
        if (t) state.lastText = t
        return
      }
      if (type === 'turn/end') {
        const completed = event.data?.reason?.kind === 'completed'
        const text = state.lastText
        state.lastText = ''
        const waiters = state.waiters.splice(0)
        for (const w of waiters) {
          if (completed && text) w.resolve(text)
          else w.reject(new Error(`这一轮没正常结束：${JSON.stringify(event.data?.reason ?? {}).slice(0, 300)}`))
        }
      }
    }

    let off = null
    try {
      off = ctx.on('session/event', onEvent)
    } catch (error) {
      warn(`挂不上会话事件：${error.message}`)
    }

    const ask = (text) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = state.waiters.findIndex((w) => w.timer === timer)
        if (idx >= 0) state.waiters.splice(idx, 1)
        reject(new Error(`会话 ${sid.slice(-8)} 一轮超时（${Math.round(timeoutMs / 1000)}s）`))
      }, timeoutMs)
      if (typeof timer?.unref === 'function') timer.unref()
      state.waiters.push({
        timer,
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      const message = {
        id: `dsh-subs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        role: 'user',
        content: [{ type: 'text', text }],
        // agent-loop 会读 message.source.kind；缺了它整轮直接挂
        source: { kind: 'dsh-subs-translate' },
      }
      Promise.resolve(agent.followup(message)).catch((error) => {
        const idx = state.waiters.findIndex((w) => w.timer === timer)
        if (idx >= 0) state.waiters.splice(idx, 1)
        clearTimeout(timer)
        reject(error)
      })
    })

    const close = async ({ archive = true } = {}) => {
      try { if (typeof off === 'function') off() } catch { /* ignore */ }
      for (const w of state.waiters.splice(0)) w.reject(new Error('翻译会话已关闭'))
      if (!archive) return
      try {
        const reg = svc('workspaceRegistry')
        if (reg && typeof reg.archive === 'function') await reg.archive(sid)
      } catch (error) {
        warn(`归档会话失败：${error.message}`)
      }
    }

    return { sessionId: sid, ask, close }
  }

  return { available, open, probe }
}
