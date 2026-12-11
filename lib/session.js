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
    try {
      const reg = svc('workspaceRegistry')
      out.workspaces = reg && typeof reg.list === 'function' ? reg.list().length : 0
    } catch { out.workspaces = 'err' }
    return out
  }

  /**
   * 翻译会话落在哪个工作区。
   *
   * 侧边栏是按工作区分组列出会话的：不指定 workspaceId 时 create() 用宿主默认
   * cwd（profile 目录），那个目录根本没注册成工作区，会话就挂不上树，侧边栏
   * 里什么都看不到 —— 这正是「插件跑起来了但侧栏没有 API 调用」的原因。
   *
   * 顺序：显式工作区 id → 显式路径（面板「会话工作区」）→ 插件输出目录
   * （固定成「字幕翻译」工作区，翻译会话都归到这一栏）。
   */
  async function resolveWorkspace({ workspacePath, workspaceId, fallbackPath } = {}) {
    const reg = svc('workspaceRegistry')
    if (!reg) return null
    if (workspaceId) {
      const hit = typeof reg.get === 'function' ? reg.get(workspaceId) : null
      if (hit) return hit
    }
    if (workspacePath) {
      const ws = await ensureWorkspace(workspacePath)
      if (ws) return ws
    }
    if (fallbackPath) {
      const ws = await ensureWorkspace(fallbackPath)
      if (ws) return ws
    }
    try {
      const list = typeof reg.list === 'function' ? reg.list() : []
      const dflt = list.find((w) => w && w.default === true)
      if (dflt) return dflt
      if (list.length) return list[0]
    } catch { /* ignore */ }
    return null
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
  async function open({ title, workspacePath, workspaceId, fallbackPath, agentPreset, timeoutMs = 240000, archive = false }) {
    const c = controller()
    if (!c) throw new Error('宿主没有 sessionController，无法在会话里翻译')
    const ws = await resolveWorkspace({ workspacePath, workspaceId, fallbackPath })
    const created = await c.create({ ...(ws ? { workspaceId: ws.id } : {}), agentPreset: agentPreset || undefined })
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

    /** 这个会话实际用的 provider/model（面板要显示真话，不能写死配置里的值）。 */
    const modelOf = () => {
      try {
        const m = agent?.model
        const sel = m?.selected ?? m?.current ?? m?.value ?? (m && typeof m === 'object' && m.provider ? m : null)
        if (sel && typeof sel === 'object' && sel.provider) {
          return { provider: String(sel.provider), model: sel.model === undefined ? null : String(sel.model) }
        }
      } catch { /* ignore */ }
      return null
    }

    const close = async ({ archive: doArchive = archive } = {}) => {      try { if (typeof off === 'function') off() } catch { /* ignore */ }
      for (const w of state.waiters.splice(0)) w.reject(new Error('翻译会话已关闭'))
      if (!doArchive) return
      try {
        const reg = svc('workspaceRegistry')
        if (reg && typeof reg.archive === 'function') await reg.archive(sid)
      } catch (error) {
        warn(`归档会话失败：${error.message}`)
      }
    }

    return { sessionId: sid, workspaceId: ws?.id ?? null, workspaceTitle: ws?.title ?? null, model: modelOf, ask, close }
  }

  return { available, open, probe }
}
