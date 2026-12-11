window.__ModuleLoader__.load({
  id: 'dsh-subs',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState, useCallback, useRef } = React

    const PANEL_ID = 'dsh-subs-panel'
    const API = '/api/dsh-subs'

    const S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 12, padding: 16, fontSize: 13, height: '100%', overflow: 'auto', boxSizing: 'border-box', color: 'var(--dsw-alias-text, inherit)' },
      row: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
      card: { border: '1px solid rgba(127,127,127,.28)', borderRadius: 10, padding: 12, display: 'flex', flexDirection: 'column', gap: 8, background: 'var(--dsw-alias-bg-card, rgba(255,255,255,.55))' },
      field: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 108 },
      label: { fontSize: 12, opacity: 0.75 },
      hint: { fontSize: 11, opacity: 0.55, lineHeight: 1.35 },
      input: { padding: '6px 8px', borderRadius: 6, border: '1px solid rgba(127,127,127,.35)', background: 'transparent', color: 'inherit', fontSize: 12 },
      select: { padding: '5px 6px', borderRadius: 6, border: '1px solid rgba(127,127,127,.35)', background: 'transparent', color: 'inherit', fontSize: 12 },
      button: { padding: '6px 10px', borderRadius: 6, border: '1px solid rgba(127,127,127,.4)', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 12 },
      primary: { padding: '6px 12px', borderRadius: 6, border: '1px solid #3b82f6', background: '#3b82f6', color: '#fff', cursor: 'pointer', fontSize: 12 },
      bar: { height: 6, borderRadius: 3, background: 'rgba(127,127,127,.25)', overflow: 'hidden' },
      fill: { height: '100%', background: '#3b82f6', transition: 'width .3s' },
      badge: { fontSize: 11, padding: '1px 6px', borderRadius: 999, border: '1px solid rgba(127,127,127,.4)' },
      log: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 11, whiteSpace: 'pre-wrap', maxHeight: 180, overflow: 'auto', opacity: 0.85 },
      err: { color: '#dc2626', fontSize: 12 },
      ok: { color: '#16a34a', fontSize: 12 },
      title: { fontSize: 13, fontWeight: 600 },
      drop: { display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 10px', borderRadius: 8, border: '1px dashed rgba(127,127,127,.45)', transition: 'border-color .15s, background .15s' },
    }

    // 界面上的值都换成中文，代码里仍用原始值
    const SOURCES = [
      ['auto', '自动判断', '先找内嵌字幕；没有就转写语音；还不行才认画面文字。多数片子用这个。'],
      ['embedded', '内嵌字幕轨', '视频文件里本来就带文字字幕，1 秒抽出来，不花时间。'],
      ['asr', '语音转写', '听声音转文字。口播内容通常就等于字幕，最干净。'],
      ['ocr', '画面硬字幕', '字幕烧在画面里时用。按间隔抽帧识别，比转写慢，遇到花体字会错。'],
      ['strip', '字幕拼图', '把画面底部若干行字幕拼成一张图给模型直接看，花体、竖排、描边重的片子用它。'],
    ]
    const LANGS = [['auto', '自动识别'], ['zh', '中文'], ['ja', '日语'], ['en', '英语']]
    const MODELS = [['tiny', '极速（最省，错得多）'], ['base', '基础'], ['small', '标准（推荐）'], ['medium', '精准（慢一倍）']]
    const TARGETS = [['zh', '中文'], ['en', '英语'], ['ja', '日语']]
    const STAGES = {
      queued: '排队中', starting: '准备中', asr: '语音转写中', ocr: '画面识别中',
      embedded: '抽取字幕轨', strip: '生成字幕拼图', done: '已完成', failed: '失败',
      pausing: '正在暂停', paused: '已暂停', none: '没取到字',
      applied: '字幕已就绪', 'rapid-ch': '画面识别完成', 'japan-crnn': '画面识别完成',
      downloaded: '已下载，未取字', 'downloaded-with-subs': '已下载，自带字幕',
      stopped: '已停止', link: '已下载',
      translate: '正在翻译', translated: '已翻译', 'translate-failed': '翻译失败',
    }
    const QUEUE_STEP = { queued: '排队中', extract: '正在取字', translate: '正在翻译', export: '正在压片', done: '完成', failed: '失败' }
    const stageText = (job) => {
      if (job.status === 'stopped') return '上次没跑完'
      if (job.translated || (job.translate && job.translate.done === job.translate.total && job.translate.total)) return '已完成'
      if (job.stage === 'translate') return '正在翻译'
      if (job.status === 'done' && job.srt) return '字幕已就绪，待翻译'
      if (job.status === 'done' && !job.srt) return '已下载，待取字'
      return STAGES[job.stage] ?? STAGES[job.status] ?? job.stage ?? job.status ?? '—'
    }
    const labelOf = (pairs, value) => (pairs.find((p) => p[0] === value) ?? [value, value])[1]

    async function getJSON(path) {
      const r = await fetch(path, { headers: { accept: 'application/json' } })
      let body = null
      try { body = await r.json() } catch { /* 非 JSON 响应 */ }
      if (!r.ok) {
        const reason = body?.error || `HTTP ${r.status}`
        throw new Error(reason)
      }
      return body
    }
    async function postJSON(path, body) {
      const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return r.json()
    }
    const fmtDur = (sec) => {
      const s = Math.max(0, Math.round(sec))
      const m = Math.floor(s / 60)
      return m >= 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m} 分 ${s % 60} 秒`
    }
    const fmtTime = (sec) => {
      const s = Math.max(0, Math.round(sec))
      return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
    }

    function Hint({ children }) {
      return h('div', { style: S.hint }, children)
    }

    function Field({ label, hint, children }) {
      return h('div', { style: S.field }, h('div', { style: S.label }, label), children, hint ? h(Hint, null, hint) : null)
    }

    /** 可折叠分组：标题一行，点开才看细节，免得面板一屏塞满二十个控件。 */
    function Group({ title, hint, open: defaultOpen = false, children }) {
      const [open, setOpen] = useState(defaultOpen)
      return h('div', { style: { ...S.card, padding: '10px 12px' } },
        h('div', {
          style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', userSelect: 'none' },
          onClick: () => setOpen((v) => !v),
        },
          h('span', { style: S.title }, `${open ? '▾' : '▸'} ${title}`),
          hint ? h('span', { style: S.hint }, hint) : null,
          h('span', { style: { ...S.hint, marginLeft: 'auto' } }, open ? '收起' : '展开'),
        ),
        open ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 } }, children) : null,
      )
    }

    function JobCard({ job, onChanged }) {
      const [log, setLog] = useState(null)
      const [msg, setMsg] = useState(null)
      const [preview, setPreview] = useState(null)
      const [previewBusy, setPreviewBusy] = useState(false)
      const pct = job.progress?.pct
      const act = useCallback(async (action, extra = {}) => {
        setMsg('…')
        try {
          const out = await postJSON(`${API}/action`, { action, video: job.video, ...extra })
          if (out.out) setMsg(`已生成：${out.out}`)
          if (out.error) setMsg(`失败：${out.error}`)
          else if (out.report) setMsg(out.report.ok ? '校验通过' : `校验未通过：${out.report.issues.map((i) => i.kind).join('、')}`)
          else if (out.running) setMsg('已经在翻了，等它跑完')
          else if (out.started) setMsg(`翻译已开始（${out.model ?? ''}），进度会自己刷新`)
          else if (out.progress) setMsg(`已译 ${out.progress.done}/${out.progress.total} 条${out.exists ? '，译文已生成' : ''}`)
          else if (out.queued) setMsg(`已排队，前面还有 ${out.position - 1} 个`)
          else if (out.out === undefined) setMsg('已提交')
          onChanged?.()
        } catch (e) { setMsg(`失败：${e.message}`) }
      }, [job.video, onChanged])

      const showLog = useCallback(async () => {
        try {
          const out = await getJSON(`${API}/log?video=${encodeURIComponent(job.video)}`)
          setLog((out.lines ?? []).join('\n') || '（日志为空）')
        } catch (e) { setLog(`读取日志失败：${e.message}`) }
      }, [job.video])

      const showPreview = useCallback(async (offset = 0) => {
        setPreviewBusy(true)
        try {
          const out = await postJSON(`${API}/action`, { action: 'preview', video: job.video, offset, limit: 20 })
          if (out.error) { setMsg(`失败：${out.error}`); return }
          setPreview((prev) => (offset === 0 || !prev
            ? out
            : { ...out, offset: prev.offset, rows: [...prev.rows, ...out.rows] }))
        } catch (e) { setMsg(`失败：${e.message}`) } finally { setPreviewBusy(false) }
      }, [job.video])

      const paused = job.status === 'paused' || job.stage === 'paused'

      return h('div', { style: S.card },
        h('div', { style: S.row },
          h('span', { style: S.title }, job.key ?? job.video),
          h('span', { style: S.badge }, stageText(job)),
          job.status === 'failed' ? h('span', { style: S.err }, '失败') : null,
          h('span', { style: { ...S.label, marginLeft: 'auto' } }, job.updatedAt?.slice(11, 19)),
          h('button', {
            style: { ...S.button, padding: '0 6px', lineHeight: '18px', color: '#dc2626', borderColor: 'rgba(220,38,38,.4)' },
            title: '删除这条记录和它的日志',
            onClick: async () => {
              if (!window.confirm(`删除「${job.key}」的记录和日志？字幕文件不动。`)) return
              await postJSON(`${API}/action`, { action: 'forget', video: job.video, key: job.key })
              onChanged?.()
            },
          }, '✕'),
        ),
        pct !== null && pct !== undefined ? h('div', { style: S.bar }, h('div', { style: { ...S.fill, width: `${pct}%` } })) : null,
        h('div', { style: S.label }, [
          job.cues ? `${job.cues} 条字幕` : null,
          job.progress?.total ? `进度 ${fmtTime(job.progress.done)} / ${fmtTime(job.progress.total)}` : null,
          job.translate ? `译文 ${job.translate.done}/${job.translate.total}` : null,
          job.suspect ? `低置信 ${job.suspect} 条` : null,
        ].filter(Boolean).join(' · ') || (job.srt ? '字幕已就绪，还没翻译' : job.url ? '已下载，还没取字' : '还没开始')),
        job.error
          ? h('div', { style: S.err, title: job.error },
            job.error.length > 240 ? `${job.error.slice(0, 240)}…（完整内容看日志）` : job.error)
          : null,
        job.translateError ? h('div', { style: S.err }, `翻译失败：${job.translateError}`) : null,
        job.translateReport
          ? h('div', { style: job.translateReport.ok ? S.label : S.err },
            job.translateReport.ok
              ? `校验通过（${job.translate?.total ?? job.cues ?? '?'} 条，时间轴与条数对得上）`
              : `校验未通过：${(job.translateReport.issues ?? []).join('、')}`)
          : null,
        job.stiff ? h('div', { style: S.label },
          `书面腔命中 ${Math.round((job.stiff.ratio ?? 0) * 100)}%（${(job.stiff.sample ?? []).slice(0, 3).join('/')} 条），想更口语就跑润色`) : null,
        job.translateSession?.id
          ? h('div', { style: { ...S.label, whiteSpace: 'pre-wrap', fontFamily: 'ui-monospace, Consolas, monospace' } },
            `翻译会话：${job.translateSession.id.slice(-8)}` +
            `（${job.translateSession.workspaceTitle || job.translateSession.workspaceId || '默认工作区'}）\n` +
            `  侧边栏「${job.translateSession.title ?? '字幕翻译'}」这一行就是它；看不到说明挂了别的工作区，去设置里填「会话工作区」`)
          : null,
        Array.isArray(job.llmCalls) && job.llmCalls.length
          ? h('div', { style: { ...S.label, whiteSpace: 'pre-wrap', fontFamily: 'ui-monospace, Consolas, monospace' } },
            `AI 调用（最近 ${Math.min(3, job.llmCalls.length)} 次，共 ${job.llmCalls.length} 次）\n` +
            job.llmCalls.slice(-3).map((c) => {
              const secs = Math.max(1, Math.round((c.ms ?? 0) / 1000))
              const tok = c.usage?.totalTokens ?? c.usage?.total_tokens
              const size = tok ? `${tok} tok` : `${c.inChars ?? '?'}→${c.outChars ?? '?'} 字`
              return `  ${c.model ?? '?'} · ${secs}s · ${size}${c.error ? ` · 失败：${c.error}` : ''}`
            }).join('\n'))
          : null,
        job.srt ? h('div', { style: { ...S.label, wordBreak: 'break-all' } }, `字幕文件：${job.srt}`) : null,
        h('div', { style: S.row },
          h('button', { style: { ...S.button, fontWeight: 600 }, onClick: () => act('translate') }, '一键翻译'),
          h('button', { style: S.button, onClick: () => {
            if (!window.confirm('重新翻译会用当前目标语言和口吻把整份字幕重写一遍，现有译文被覆盖。继续？')) return
            act('translate', { force: true })
          } }, '重新翻译'),
          h('button', { style: S.button, onClick: () => act('progress') }, '看翻译进度'),
          h('button', { style: S.button, onClick: () => act('verify') }, '校验译文'),
          h('button', { style: S.button, onClick: () => act(paused ? 'resume' : 'pause') }, paused ? '继续' : '暂停'),
          h('button', { style: S.button, onClick: () => act('export', { kind: 'ass' }) }, '导出 ASS'),
          h('button', { style: S.button, onClick: () => act('export', { kind: 'soft' }) }, '压成软字幕'),
          h('button', { style: S.button, onClick: () => act('export', { kind: 'hard' }) }, '压成硬字幕'),
          h('button', { style: S.button, onClick: () => (preview ? setPreview(null) : showPreview(0)) }, preview ? '收起译文' : '看译文'),
          h('button', { style: S.button, onClick: showLog }, '看日志'),
          msg ? h('span', { style: S.label }, msg) : null,
        ),
        h(Hint, null, '取到字之后会自动开始翻译（设置里关掉「自动翻译」就不自动跑）；中途断了点「一键翻译」从断点接着翻。'),
        h(Hint, null, paused
          ? '暂停已生效：转写会在当前分块结束后停下，已完成的字幕已存盘；点「继续」从断点接着跑。'
          : '暂停在分块边界生效（默认每 10 分钟一块），已经转好的部分不会重做。'),
        h(Hint, null, '译文读着有翻译腔？让我跑一次润色（subtitle_job action=polish），会按「口吻」重写已译条目。'),
        preview ? h('div', { style: S.card },
          h('div', { style: S.row },
            h('span', { style: S.title }, '双语对照'),
            h('span', { style: S.hint }, `${preview.offset + 1}–${preview.offset + preview.rows.length} / ${preview.total} 条`),
            !preview.hasTranslation ? h('span', { style: S.err }, '还没有译文') : null,
            h('button', { style: { ...S.button, marginLeft: 'auto' }, onClick: () => setPreview(null) }, '收起'),
          ),
          ...preview.rows.map((row) => h('div', {
            key: row.i,
            style: { display: 'flex', flexDirection: 'column', gap: 2, padding: '5px 0', borderTop: '1px solid rgba(127,127,127,.15)' },
          },
            h('div', { style: { ...S.hint, opacity: 0.45 } }, `${row.i} · ${fmtTime(row.start)} → ${fmtTime(row.end)}`),
            h('div', null, row.source),
            h('div', { style: { color: '#2563eb' } }, row.translation || '（未译）'),
          )),
          preview.offset + preview.rows.length < preview.total
            ? h('button', {
              style: S.button, disabled: previewBusy,
              onClick: () => showPreview(preview.offset + preview.rows.length),
            }, previewBusy ? '读取中…' : '再看 20 条')
            : h('div', { style: S.hint }, '到底了'),
        ) : null,
        log ? h('div', { style: S.card },          h('div', { style: S.row },
            h('span', { style: S.label }, '日志'),
            h('button', {
              style: S.button,
              onClick: async () => {
                await postJSON(`${API}/action`, { action: 'clearlog', video: job.video })
                setLog('（已清空）')
              },
            }, '清空日志'),
            h('button', { style: S.button, onClick: () => setLog(null) }, '收起'),
          ),
          h('div', { style: S.log }, log),
        ) : null,
      )
    }

    function Panel() {
      const [state, setState] = useState(null)
      const [video, setVideo] = useState('')
      const [estimate, setEstimate] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const [draft, setDraft] = useState({})
      const [bandInfo, setBandInfo] = useState(null)
      const [dragOver, setDragOver] = useState(false)
      const fileInput = useRef(null)
      const [liveMsg, setLiveMsg] = useState(null)
      const [url, setUrl] = useState('')
      const [urlMsg, setUrlMsg] = useState(null)
      const [showTut, setShowTut] = useState(false)
      const [queueText, setQueueText] = useState('')
      const [queueDrag, setQueueDrag] = useState(false)
      /** 模型下载进度：下载在宿主进程里跑，面板只轮询百分比。 */
      const [dl, setDl] = useState({})

      useEffect(() => {
        let alive = true
        const tick = async () => {
          try {
            const r = await fetch(`${API}/models`).then((x) => x.json())
            if (alive) setDl(r.downloads ?? {})
          } catch {
            // 下载显示是锦上添花，拉不到就静默
          }
        }
        tick()
        const timer = setInterval(tick, 2500)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      /** 拖进队列区：浏览器只给文件名，交给宿主按名找路径（文件和文件夹都认）。 */
      const dropQueue = async (e) => {
        e.preventDefault()
        setQueueDrag(false)
        const files = Array.from(e.dataTransfer?.files ?? [])
        const names = files.map((f) => f?.name).filter(Boolean)
        if (!names.length) { setError('拖进来的内容读不到名字，请直接粘贴路径'); return }
        setError(null)
        setUrlMsg(`正在识别 ${names.length} 项…`)
        try {
          const out = await postJSON(`${API}/action`, { action: 'resolve', names })
          const found = (out.results ?? []).filter((r) => r.path).map((r) => r.path)
          const lost = (out.results ?? []).filter((r) => !r.path).map((r) => r.name)
          if (!found.length) {
            setError(`没找到：${lost.slice(0, 3).join('、')}。文件埋在更深目录时，请直接粘贴文件夹路径。`)
            return
          }
          const added = await postJSON(`${API}/action`, { action: 'queueAdd', videos: found })
          setUrlMsg(`已加入 ${added.added} 项${lost.length ? `，${lost.length} 项没找到` : ''}`)
          if (lost.length) setError(`没找到：${lost.slice(0, 3).join('、')}`)
          refresh()
        } catch (err) { setError(`加入失败：${err.message}`) }
      }

      const addQueue = async () => {
        const text = queueText.trim()
        if (!text) { setError('先填至少一个视频路径，每行一个'); return }
        try {
          const out = await postJSON(`${API}/action`, {
            action: 'queueAdd',
            videos: text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean),
          })
          if (out.error) setError(out.error)
          else if (out.missing && out.missing.length) {
            setError(`${out.missing.length} 个没找到：${out.missing.slice(0, 3).join('、')}${out.missing.length > 3 ? ' …' : ''}。${out.hint ?? ''}`)
            if (out.added) setUrlMsg(`另有 ${out.added} 个已加入队列`)
            refresh()
          } else { setQueueText(''); setUrlMsg(`已加入 ${out.added} 个，会自动跑完取字→翻译→压片`); refresh() }
        } catch (e) { setError(`加入队列失败：${e.message}`) }
      }
      const removeQueue = async (id) => {
        await postJSON(`${API}/action`, { action: 'queueRemove', id })
        refresh()
      }
      const clearQueue = async () => {
        await postJSON(`${API}/action`, { action: 'queueClear' })
        refresh()
      }

      const downloadUrl = async () => {
        if (!url.trim()) { setUrlMsg('先贴链接'); return }
        setBusy(true); setUrlMsg('下载中，B 站大文件要几分钟…')
        try {
          const out = await postJSON(`${API}/action`, { action: 'link', url: url.trim() })
          if (out.error) setUrlMsg(`失败：${out.error}`)
          else setUrlMsg(`已下载：${out.video}${out.subtitle ? '（自带字幕，可直接翻译）' : '（无字幕，要点「开始取字幕」）'}`)
          refresh()
        } catch (e) { setUrlMsg(`失败：${e.message}`) }
        setBusy(false)
      }
      const timer = useRef(null)

      const refresh = useCallback(async () => {
        try {
          setState(await getJSON(`${API}/state`))
          setError(null)
        } catch (e) { setError(`连不上后台服务：${e.message}`) }
      }, [])

      useEffect(() => {
        refresh()
        timer.current = setInterval(refresh, 2000)
        return () => clearInterval(timer.current)
      }, [refresh])

      const settings = { ...(state?.settings ?? {}), ...draft }
      const pyHint = settings.pythonPath || 'python'
      const setCfg = async (patch) => { await postJSON(`${API}/config`, patch); refresh() }

      const detectBand = async () => {
        if (!video.trim()) { setError('先填视频路径再检测'); return }
        setBusy(true); setError(null)
        try {
          const out = await postJSON(`${API}/action`, { action: 'band', video: video.trim() })
          if (out.ok) {
            setBandInfo(`字幕带检测：${(out.band[0] * 100).toFixed(0)}%–${(out.band[1] * 100).toFixed(0)}%（${out.boxes} 个文字块）；已开启「按画面自动定位字幕带」，每个视频各自检测，不会再套用别的片子的位置`)
            // 存的是单个全局值，直接套给所有视频会错位（实测套到另一部片子上只剩 1 条），
            // 所以这里只打开"按片自动检测"，不做全局硬套
            setCfg({ bandAuto: true })
            refresh()
          }
          else setError(out.error === 'no text detected' ? '画面里没找到文字，可能是纯人物/风景镜头' : `检测失败：${out.error}`)
        } catch (e) { setError(`检测失败：${e.message}`) }
        setBusy(false)
      }

      const doEstimate = async () => {
        const target = video.trim()
        if (!target) { setError('先选一个视频文件再预估'); return }
        if (/^https?:/i.test(target)) { setError('这是链接不是本地文件：先点「下载」，再从任务卡上预估'); return }
        setBusy(true); setEstimate(null); setError(null)
        try {
          const out = await getJSON(`${API}/estimate?video=${encodeURIComponent(target)}`)
          if (out.error) setError(`预估失败：${out.error}`)
          else if (!out.estimate) setError('预估没有返回数据，换个文件试试')
          else setEstimate(out.estimate)
        } catch (e) { setError(`预估失败：${e.message}`) }
        setBusy(false)
      }

      const draftGloss = async () => {
        if (!video.trim()) { setError('先填视频路径，或把视频拖进来'); return }
        setBusy(true); setError(null)
        try {
          const out = await postJSON(`${API}/action`, { action: 'glossary', video: video.trim() })
          if (out.error) setError(`起草失败：${out.error}`)
          else if (!out.lines || !out.lines.length) setError('模型没给出可用条目，手写几条更靠谱')
          else {
            const joined = out.lines.join('\n')
            setDraft({ glossary: joined })
            await setCfg({ glossary: joined })
            setBandInfo(`已起草 ${out.lines.length} 条术语（抽样 ${out.sampled} 条字幕），可以在框里改`)
          }
        } catch (e) { setError(`起草失败：${e.message}`) } finally { setBusy(false) }
      }

      /** 拖拽/浏览进来的文件：能拿到绝对路径就直接用，拿不到就让宿主按文件名去找。 */
      const pickFile = async (file) => {
        const direct = file?.path || ''
        if (direct) { setVideo(direct); setEstimate(null); setUrlMsg(`已选：${direct}`); return }
        const name = file?.name || ''
        if (!name) { setError('这个环境没把文件路径交给我，请直接粘贴完整路径'); return }
        setError(null)
        setUrlMsg(`正在按文件名查找 ${name}…`)
        try {
          const out = await postJSON(`${API}/action`, { action: 'resolve', name })
          if (out.path) { setVideo(out.path); setEstimate(null); setUrlMsg(`已找到：${out.path}`) }
          else setError(`没找到 ${name}。把它所在的文件夹填进下面的「批量队列」一次处理，或粘贴完整路径。`)
        } catch (e) { setError(`查找失败：${e.message}`) }
      }

      const start = async () => {
        if (!video.trim()) return
        const out = await postJSON(`${API}/action`, { action: 'extract', video: video.trim() })
        if (out.error) setError(out.error)
        refresh()
      }

      return h('div', { style: S.wrap },
        h('div', { style: S.row, justifyContent: 'space-between' },
          h('span', { style: S.title }, '视频字幕'),
          h('div', { style: S.row },
            h('button', { style: S.button, onClick: refresh }, '刷新'),
            h('button', {
              style: S.button,
              onClick: async () => {
                if (!window.confirm('清掉所有已完成/已停止的记录和日志？字幕文件不动。')) return
                for (const j of (state?.jobs ?? [])) {
                  if (j.status !== 'running') await postJSON(`${API}/action`, { action: 'forget', video: j.video, key: j.key })
                }
                refresh()
              },
            }, '清理已完成'),
          ),
        ),
        h(Hint, null, '这里的活全在本机跑，模型只收到文字。先填路径点「预估」，看清要花多少时间、多少 token，再决定跑不跑。'),
        error ? h('div', { style: S.err }, error) : null,

        h('div', { style: S.card },
          h('div', { style: S.field },
            h('div', { style: S.label }, '视频文件'),
            h('div', {
              style: {
                ...S.drop, borderColor: dragOver ? '#3b82f6' : 'rgba(127,127,127,.45)',
                background: dragOver ? 'rgba(59,130,246,.10)' : 'transparent',
              },
              onDragOver: (e) => { e.preventDefault(); setDragOver(true) },
              onDragLeave: () => setDragOver(false),
              onDrop: (e) => {
                e.preventDefault()
                setDragOver(false)
                pickFile(e.dataTransfer?.files?.[0])
              },
            },
              h('input', {
                style: { ...S.input, border: 'none', background: 'transparent' },
                placeholder: '把视频从资源管理器拖到这里，或直接粘贴路径',
                value: video, onChange: (e) => { setVideo(e.target.value); setEstimate(null) },
              }),
              h('div', { style: S.row },
                h('button', {
                  style: S.button,
                  onClick: () => fileInput.current?.click(),
                }, '浏览…'),
                h('input', {
                  ref: fileInput, type: 'file', accept: 'video/*,.mp4,.mkv,.mov,.webm,.flv,.avi',
                  style: { display: 'none' },
                  onChange: (e) => {
                    pickFile(e.target.files?.[0])
                  },
                }),
              ),
              h(Hint, null, dragOver ? '松手即可' : '支持拖拽或点「浏览…」；取到的是本机绝对路径，也可以直接粘贴。'),
            ),
          ),
          h('div', { style: S.row },
            h('button', { style: S.primary, onClick: doEstimate, disabled: busy }, busy ? '预估中…' : '预估'),
            h('button', { style: S.button, onClick: start }, '直接开始'),
          ),

          estimate ? h('div', { style: { ...S.card, background: 'rgba(59,130,246,.08)' } },
            h('div', { style: S.title }, '预估结果'),
            h('div', { style: S.label },
              `片长 ${fmtDur(estimate.duration)} · 建议走「${labelOf(SOURCES, estimate.source)}」· 预计 ${estimate.cues} 条字幕`),
            h('div', { style: S.label },
              `翻译约 ${estimate.tokens} token（${estimate.batches} 批，每批 ${estimate.batchSize} 条）· 本地耗时约 ${fmtDur(estimate.seconds)}`),
            estimate.cost ? h('div', { style: S.label },
              `按你填的单价折算：约 ${estimate.cost} ${estimate.currency}`) : null,
            ...(estimate.steps ?? []).map((s) => h('div', { key: s.step, style: S.hint },
              `${labelOf(SOURCES, s.step)}：约 ${fmtDur(s.seconds)} — ${s.note}`)),
            h(Hint, null, estimate.note ?? ''),
          ) : null,

          h(Group, { title: '常用', open: true },
            h('div', { style: S.row, alignItems: 'flex-start' },
              h(Field, { label: '取字来源', hint: '不确定就用「自动判断」。' },
                h('select', { style: S.select, value: settings.source, onChange: (e) => setCfg({ source: e.target.value }) },
                  SOURCES.map(([v, t]) => h('option', { key: v, value: v }, t)))),
              h(Field, { label: '片内语言', hint: '画面/口播是什么语言。' },
                h('select', { style: S.select, value: settings.lang, onChange: (e) => setCfg({ lang: e.target.value }) },
                  LANGS.map(([v, t]) => h('option', { key: v, value: v }, t)))),
              h(Field, { label: '语音模型', hint: '越大越准也越慢。' },
                h('select', { style: S.select, value: settings.model, onChange: (e) => setCfg({ model: e.target.value }) },
                  MODELS.map(([v, t]) => h('option', { key: v, value: v }, t)))),
              h(Field, { label: '目标语言', hint: '译文写进 .zh.srt 文件名。' },
                h('select', { style: S.select, value: settings.target, onChange: (e) => setCfg({ target: e.target.value }) },
                  TARGETS.map(([v, t]) => h('option', { key: v, value: v }, t)))),
              h(Field, { label: '口吻', hint: '决定我按什么语气写：口语、直播、正式还是字幕组。' },
                h('select', { style: S.select, value: settings.style ?? 'natural',
                  onChange: (e) => setCfg({ style: e.target.value }) },
                  [['natural', '自然口语'], ['spoken', '直播口播'], ['formal', '正式纪录'], ['subtitle', '字幕组']]
                    .map(([v, t]) => h('option', { key: v, value: v }, t)))),
              h(Field, { label: '自动翻译', hint: '取到字就自己开始翻。关掉就只出原文，等你点任务卡上的「一键翻译」。' },
                h('input', { type: 'checkbox', checked: settings.autoTranslate !== false,
                  onChange: (e) => setCfg({ autoTranslate: e.target.checked }) })),
            ),
          ),

          h(Group, { title: '翻译' },
            h('div', { style: S.row, alignItems: 'flex-start' },
              h(Field, {
                label: '在会话里翻译',
                hint: '把翻译批次交给一个真实 DSH 会话跑，侧边栏会出现「字幕翻译 · 片名」这一行，能看见它用的模型。代价是原文与译文会进该会话的上下文。会话服务不可用时自动回落直连。',
              },
                h('select', { style: S.select, value: settings.translateInSession === false ? 'off' : 'on',
                  onChange: (e) => setCfg({ translateInSession: e.target.value === 'on' }) },
                  [['on', '走会话（默认，侧栏可见）'], ['off', '直连（不占对话上下文，侧栏看不到）']]
                    .map(([v, t]) => h('option', { key: v, value: v }, t)))),
              h(Field, { label: '会话工作区', hint: '翻译会话挂在哪个工作区下面。留空就用最近活动的工作区；填一个目录（如 H:\\ds）就固定挂在那里。侧边栏按工作区分组，挂错地方就看不见。' },
                h('input', { style: { ...S.input, minWidth: 200 }, value: settings.sessionWorkspace ?? '',
                  placeholder: '留空 = 最近活动的工作区',
                  onChange: (e) => setCfg({ sessionWorkspace: e.target.value }) })),
              h(Field, { label: '跑完归档翻译会话', hint: '归档会把「字幕翻译 · 片名」从侧栏收起来。想在侧栏里留着看调用记录就别勾。' },
                h('input', { type: 'checkbox', checked: settings.sessionArchive === true,
                  onChange: (e) => setCfg({ sessionArchive: e.target.checked }) })),
              h(Field, { label: '单批输出预算（token）', hint: '按"译文预计占多少 token"切批，不是按条数。30 分钟的片子原文约 1500 token，会整片一次翻完；调小就切得更碎（更稳但更碎）。' },
                h('input', { style: { ...S.input, maxWidth: 90 }, type: 'number', step: '500', min: '500', value: settings.translateBudgetTokens ?? 6000,
                  onChange: (e) => setCfg({ translateBudgetTokens: Number(e.target.value) }) })),
              h(Field, { label: '补译批大小', hint: '主流程漏条后补译时，一次交给模型多少条。跟上面的预算无关。' },
                h('input', { style: { ...S.input, maxWidth: 80 }, type: 'number', value: settings.batch,
                  onChange: (e) => setCfg({ batch: Number(e.target.value) }) })),
              h(Field, { label: '翻译并发', hint: '同时跑几批。2 大约省一半时间；3–4 更快，但相邻批次同时开译，跨批人称偶尔跳。' },
                h('select', { style: S.select, value: settings.translateConcurrency ?? 2,
                  onChange: (e) => setCfg({ translateConcurrency: Number(e.target.value) }) },
                  [[1, '1（串行，最稳）'], [2, '2（推荐）'], [3, '3'], [4, '4（最快）']].map(([v, t]) => h('option', { key: v, value: v }, t)))),
            ),
            h('div', { style: S.field },
              h('div', { style: S.label }, '术语表（可选）'),
              h('textarea', {
                style: { ...S.input, minHeight: 54, resize: 'vertical' },
                placeholder: '小鸟=小鸟\n木香氏=木香氏\nGKS=GKS 公司\n每行一条，原文=固定译法',
                value: settings.glossary ?? '',
                onChange: (e) => setDraft({ glossary: e.target.value }),
                onBlur: (e) => setCfg({ glossary: e.target.value }),
              }),
              h(Hint, null, '名字、品牌、专有名词写进来，每批翻译前都会看到，整片译法不会漂。'),
              h('div', { style: S.row },
                h('button', { style: S.button, onClick: draftGloss, disabled: busy }, busy ? '起草中…' : '自动起草术语表'),
                h(Hint, null, '抽查一批原文字幕，让模型挑出人名/地名/品牌并给中文译法，结果填进上面的框，你可以再改。'),
              ),
            ),
            h('div', { style: S.row, alignItems: 'flex-start' },
              h(Field, { label: '模型输入单价（元/百万 token）', hint: '「输入」=模型读进去的原文；不知道就点下面按钮自动填。' },
                h('input', { style: { ...S.input, maxWidth: 100 }, type: 'number', value: settings.priceInput ?? 0,
                  onChange: (e) => setCfg({ priceInput: Number(e.target.value) }) })),
              h(Field, { label: '模型输出单价（元/百万 token）', hint: '「输出」=模型写回的译文；两格都有才折成金额。' },
                h('input', { style: { ...S.input, maxWidth: 100 }, type: 'number', value: settings.priceOutput ?? 0,
                  onChange: (e) => setCfg({ priceOutput: Number(e.target.value) }) })),
            ),
            h('div', { style: S.row },
              h('button', { style: S.button, onClick: () => setCfg({ priceInput: 2, priceOutput: 8 }) }, '按 DeepSeek 官方价填入 2 / 8'),
              h(Hint, null, '这两个数只把 token 换算成钱，不参与翻译、不联网。留 0 就只显示 token。'),
            ),
          ),

          h(Group, { title: '识别微调', hint: 'OCR 与转写细节' },
            h('div', { style: S.row, alignItems: 'flex-start' },
              h(Field, { label: 'OCR 间隔（秒）', hint: '越小抓得越全、越慢。' },
                h('input', { style: { ...S.input, maxWidth: 80 }, type: 'number', step: '0.5', value: settings.interval,
                  onChange: (e) => setCfg({ interval: Number(e.target.value) }) })),
              h(Field, { label: '字幕带高度', hint: '只裁底部这块去认字，0.3 表示下 30%。不确定就点右边的「自动检测」。' },
                h('div', { style: S.row },
                  h('input', { style: { ...S.input, maxWidth: 80 }, type: 'number', step: '0.05', value: settings.crop,
                    onChange: (e) => setCfg({ crop: Number(e.target.value) }) }),
                  h('button', { style: S.button, onClick: detectBand }, '自动检测'),
                )),
              h(Field, { label: '长句切分（秒）', hint: '一条字幕超过这么久就切开。' },
                h('input', { style: { ...S.input, maxWidth: 80 }, type: 'number', value: settings.maxCue,
                  onChange: (e) => setCfg({ maxCue: Number(e.target.value) }) })),
              h(Field, { label: '转写分块（秒）', hint: '每块多少秒存一次盘。调小＝进度更新更勤、中途被杀少丢，代价是块边界可能切句。600 适合长片，120 适合边看边等。' },
                h('input', { style: { ...S.input, maxWidth: 80 }, type: 'number', step: '30', min: '30', value: settings.chunk ?? 600,
                  onChange: (e) => setCfg({ chunk: Number(e.target.value) }) })),
              h(Field, {
                label: '转写方式',
                hint: '按语音区间：先切出真正有说话的片段再逐块识别，最不容易漏台词（默认）；固定时长：按下面的秒数切，逐块更稳但可能整段跳过；整段：一次性交给模型，最快也最容易漏。',
              },
                h('select', { style: S.select, value: settings.asrMode ?? 'vad',
                  onChange: (e) => setCfg({ asrMode: e.target.value }) },
                  [['vad', '按语音区间（默认）'], ['chunk', '固定时长'], ['full', '整段']]
                    .map(([v, t]) => h('option', { key: v, value: v }, t)))),
              h(Field, {
                label: '长段重转',
                hint: '识别软件偶尔把上百秒压成一句，中段就没字幕了。打开后会对这种超长段就地重转，能救回内容，代价是偶尔把一句拆成几小段。',
              },
                h('select', { style: S.select, value: settings.resplitLong === false ? 'off' : 'on',
                  onChange: (e) => setCfg({ resplitLong: e.target.value === 'on' }) },
                  [['on', '开启（默认）'], ['off', '关闭']]
                    .map(([v, t]) => h('option', { key: v, value: v }, t)))),
              h(Field, { label: '卡死判定（分钟）', hint: '连续这么久没有任何输出才算卡住并杀掉。长片转写本来就慢，别调太小；默认 15 分钟。' },
                h('input', { style: { ...S.input, maxWidth: 80 }, type: 'number', step: '1', min: '2',
                  value: Math.round((settings.idleTimeoutMs ?? 900000) / 60000),
                  onChange: (e) => setCfg({ idleTimeoutMs: Math.max(120000, Number(e.target.value) * 60000) }) })),
              h(Field, { label: '取字总超时（分钟）', hint: '整段取字最多跑多久，默认 24 小时，实际很少用到；真正防卡死的是上一条。' },
                h('input', { style: { ...S.input, maxWidth: 80 }, type: 'number', step: '10', min: '10',
                  value: Math.round((settings.timeoutMs ?? 1800000) / 60000),
                  onChange: (e) => setCfg({ timeoutMs: Math.max(600000, Number(e.target.value) * 60000) }) })),
              h(Field, {
                label: '算力设备',
                hint: '自动：检测到可用的 NVIDIA 显卡和 CUDA 运行库就用 GPU（float16），否则 CPU。显卡存在但缺 cublas/cuDNN 会自动退回 CPU，不会白跑。',
              },
                h('select', { style: S.select, value: settings.asrDevice ?? 'auto',
                  onChange: (e) => setCfg({ asrDevice: e.target.value }) },
                  [['auto', '自动（推荐）'], ['cuda', '强制 GPU'], ['cpu', '只用 CPU']]
                    .map(([v, t]) => h('option', { key: v, value: v }, t)))),
              h(Field, {
                label: '数值精度',
                hint: '自动：GPU 用 float16、CPU 用 int8。显存小的卡可以试 int8_float16；只想最稳就 int8。',
              },
                h('select', { style: S.select, value: settings.computeType ?? 'auto',
                  onChange: (e) => setCfg({ computeType: e.target.value }) },
                  [['auto', '自动（推荐）'], ['float16', 'float16'], ['int8_float16', 'int8_float16'], ['int8', 'int8'], ['float32', 'float32']]
                    .map(([v, t]) => h('option', { key: v, value: v }, t)))),
              h(Field, {
                label: '跨语言重复去重',
                hint: '画面硬字幕补进来的英文，和紧挨着的日语是同一句，翻译后会重复一次。去掉：删掉那条英文，同时留一份 .dup.srt 备份；只标：写备份但主字幕不动；不处理：完全不管。',
              },
                h('select', { style: S.select, value: settings.dupPolicy ?? 'drop',
                  onChange: (e) => setCfg({ dupPolicy: e.target.value }) },
                  [['drop', '去掉英文那条（默认）'], ['mark', '只标不删'], ['off', '不处理']]
                    .map(([v, t]) => h('option', { key: v, value: v }, t)))),
            ),
          ),
          h(Group, { title: '文件与输出', hint: '写盘范围、成品位置、硬字幕字体' },
            h('div', { style: S.row, alignItems: 'flex-start' },
              h(Field, {
                label: '文件访问范围',
                hint: '工作区内：先写工作区再搬到目标目录，最稳；任意目录：直接往目标目录写，被系统挡下时自动退回搬运。',
              },
                h('select', { style: S.select, value: settings.fsAccess ?? 'workspace',
                  onChange: (e) => setCfg({ fsAccess: e.target.value }) },
                  [['workspace', '工作区内（默认）'], ['any', '任意目录（直接写）']]
                    .map(([v, t]) => h('option', { key: v, value: v }, t)))),
              h(Field, {
                label: '成品输出文件夹',
                hint: '翻好的视频（软字幕/烧录）和字幕文件都存到这里；留空就存在字幕旁边。',
              },
                h('div', { style: S.row },
                  h('input', {
                    style: { ...S.input, minWidth: 260 }, placeholder: '例如 D:\\videos\\deliver（留空=字幕旁边）',
                    value: settings.deliverDir ?? '',
                    onChange: (e) => setDraft({ deliverDir: e.target.value }),
                    onBlur: (e) => setCfg({ deliverDir: e.target.value.trim() }),
                  }),
                  h('button', {
                    style: S.button,
                    onClick: async () => {
                      const base = settings.deliverDir || '（未设置，成品存在字幕旁边）'
                      await postJSON(`${API}/action`, { action: 'reveal', video: video.trim() || 'x.mp4' })
                      setBandInfo(`成品会存到：${base}`)
                    },
                  }, '看当前设置'),
                )),
              h(Field, { label: '硬字幕字体目录', hint: '把中文烧进画面时用的字体文件夹。默认 Windows 自带字体，出方块才需要换。' },
                h('input', { style: { ...S.input, minWidth: 200 }, value: settings.fontDir ?? '',
                  onChange: (e) => setCfg({ fontDir: e.target.value }) })),
              h(Field, {
                label: '硬字幕字号',
                hint: '占画面高度的百分比，默认 3.4%（1080p 约 37 px）。还会按最长那句台词再压一次，保证最多两行、不顶到画面边上。嫌小就往大调，嫌挡画面就往小调。',
              },
                h('div', { style: S.row },
                  h('input', {
                    style: { ...S.input, maxWidth: 90 }, type: 'number', step: '0.2', min: '1.5', max: '6',
                    value: Number((settings.hardFontRatio ?? 0.034) * 100).toFixed(1),
                    onChange: (e) => setCfg({ hardFontRatio: Math.max(0.015, Math.min(0.06, Number(e.target.value) / 100)) }),
                  }),
                  h('span', { style: S.label }, '%'),
                  h('span', { style: S.label },
                    `（1080p ≈ ${Math.round(1080 * (settings.hardFontRatio ?? 0.034))} px · 最多 ${settings.hardMaxLines ?? 2} 行）`))),
              h(Field, {
                label: '硬字幕双语',
                hint: '默认只烧译文，一行不挡画面；勾上会把原文和译文都烧进去，两行叠着占更多高度。',
              },
                h('input', { type: 'checkbox', checked: settings.hardBilingual === true,
                  onChange: (e) => setCfg({ hardBilingual: e.target.checked }) })),
            ),
          ),
        ),

        h(Group, { title: '批量队列', hint: '一次丢多个视频，自动取字→翻译→压软字幕', open: (state?.queue?.items ?? []).length > 0 },
          h('div', {
            style: {
              ...S.drop,
              padding: 8,
              borderColor: queueDrag ? '#3b82f6' : 'rgba(127,127,127,.45)',
              background: queueDrag ? 'rgba(59,130,246,.10)' : 'transparent',
            },
            onDragOver: (e) => { e.preventDefault(); setQueueDrag(true) },
            onDragLeave: () => setQueueDrag(false),
            onDrop: dropQueue,
          },
            h('textarea', {
              style: { ...S.input, minHeight: 54, resize: 'vertical' },
              placeholder: '把文件或文件夹拖到这里，或每行贴一个路径\nG:\\新建文件夹\nD:\\videos\\b.mkv',
              value: queueText,
              onChange: (e) => setQueueText(e.target.value),
            }),
            h('div', { style: S.row },
              h('button', { style: S.primary, onClick: addQueue }, '加入队列'),
              h(Hint, null, queueDrag ? '松手即加入' : '拖文件/文件夹进来，或粘贴路径。给文件夹会把里面的视频全排上。'),
            ),
          ),
          (state?.queue?.items ?? []).length
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('div', { style: S.row },
                h('span', { style: S.hint }, `${state.queue.items.filter((x) => x.status === 'queued').length} 个排队中${state.queue.running ? ' · 正在跑' : ''}`),
                h('button', { style: { ...S.button, marginLeft: 'auto' }, onClick: clearQueue }, '清掉已结束'),
              ),
              ...state.queue.items.map((item) => h('div', {
                key: item.id,
                style: { display: 'flex', flexDirection: 'column', gap: 2, padding: '5px 0', borderTop: '1px solid rgba(127,127,127,.15)' },
              },
                h('div', { style: S.row },
                  h('span', { style: { wordBreak: 'break-all' } }, item.video.split(/[\\/]/).pop()),
                  h('span', { style: S.badge }, QUEUE_STEP[item.step] ?? item.step),
                  h('button', {
                    style: { ...S.button, padding: '0 6px', marginLeft: 'auto' },
                    onClick: () => removeQueue(item.id),
                  }, '移除'),
                ),
                item.out ? h('div', { style: S.hint }, `成品：${item.out}`) : null,
                item.error ? h('div', { style: S.err }, item.error) : null,
              )),
            )
            : null,
        ),

        h('div', {
          style: { ...S.hint, fontFamily: 'ui-monospace, Consolas, monospace' },
          title: '「一键翻译」用的模型。面板翻译走 Host 侧的 ctx.llm，不占用对话上下文。',
        },
          `翻译模型：${settings.translateProvider ?? '?'} / ${settings.translateModel ?? '?'}` +
          ` · 单批预算 ${settings.translateBudgetTokens ?? 6000} tok` +
          ` · ${settings.prefill === false ? '前缀锚定关' : '前缀锚定开'}` +
          ` · ${settings.autoPolish === false ? '不润色' : '收尾润色'}`),

        (state?.jobs ?? []).length === 0
          ? h(Hint, null, '还没有任务。填路径点「预估」，再点「直接开始」。')
          : (state.jobs ?? []).map((job) => h(JobCard, { key: job.key ?? job.video, job, onChanged: refresh })),

        h(Group, { title: 'B 站链接直取', hint: '贴链接下载' },
          h(Hint, null, '贴一个 B 站视频链接（或 b23.tv 短链），下载到本地再接着取字。前提：先打开下面「允许联网下载」，并且本机装了 yt-dlp。'),
          h('div', { style: S.row },
            h('input', {
              style: S.input, placeholder: 'https://www.bilibili.com/video/BV...',
              value: url, onChange: (e) => setUrl(e.target.value),
            }),
            h('button', { style: S.primary, onClick: downloadUrl, disabled: busy }, busy ? '下载中…' : '下载'),
          ),
          h('div', { style: S.row },
            h(Field, { label: '画质上限', hint: '720 免登录；1080 一般要 cookie。' },
              h('select', { style: S.select, value: settings.maxHeight ?? 1080,
                onChange: (e) => setCfg({ maxHeight: Number(e.target.value) }) },
                [[720, '720p'], [1080, '1080p'], [480, '480p']].map(([v, t]) => h('option', { key: v, value: v }, t)))),
            h(Field, { label: 'cookie 来源（浏览器直读，优先）', hint: '你在这个浏览器里登录过 B 站就行，不用导文件。' },
              h('select', { style: S.select, value: settings.cookiesBrowser ?? '',
                onChange: (e) => setCfg({ cookiesBrowser: e.target.value }) },
                [['', '不用 cookie'], ['edge', 'Edge'], ['chrome', 'Chrome'], ['firefox', 'Firefox']]
                  .map(([v, t2]) => h('option', { key: v, value: v }, t2)))),
            h(Field, { label: 'cookies.txt（次选）', hint: '浏览器读不到时，才手动导出这份文件。' },
              h('input', { style: { ...S.input, minWidth: 200 }, placeholder: 'C:\...\cookies.txt',
                value: settings.cookiesFile ?? '', onChange: (e) => setCfg({ cookiesFile: e.target.value }) })),
          ),
          h('button', { style: S.button, onClick: () => setShowTut(!showTut) }, showTut ? '收起教程' : '看教程：yt-dlp 和 cookie 怎么弄'),
          showTut ? h('div', { style: { ...S.card, background: 'rgba(59,130,246,.07)' } },
            h('div', { style: S.title }, '一、yt-dlp 是什么，要钱吗'),
            h(Hint, null, '免费的下载工具，开源、不要账号、不收费。插件用它把 B 站视频抓到本地。'),
            h(Hint, null, '装法一（需系统包管理器）：winget install --id yt-dlp.yt-dlp -e'),
            h(Hint, null, "装法二（直接用插件在用的解释器，最稳）：" + pyHint + " -m pip install -U yt-dlp"),
            h(Hint, null, "验证：" + pyHint + " -m yt_dlp --version 能打印出版本号就成了。"),
            h('div', { style: S.title }, '二、cookie 什么时候需要'),
            h(Hint, null, '720p 和普通视频不需要。1080p 高码率、番剧、会员内容、需要登录才可见的视频才需要。'),
            h(Hint, null, '首选做法：上面「cookie 来源」选 Edge / Chrome / Firefox。程序直接读你已登录的那份，不用导出文件。读之前把浏览器完全退出一次（后台进程也算）。'),
            h(Hint, null, '次选做法：浏览器装扩展 Get cookies.txt LOCALLY → 打开 bilibili.com 并登录 → 点扩展导出 → 把文件名填到上面「cookies.txt」那格。'),
            h(Hint, null, '常见错：403 报错 → 换一个浏览器来源，或重新登录一次；画质掉到 480 → cookie 没读到；提示需要 premium → 这条视频本身要大会员。'),
            h('div', { style: S.title }, '三、下载完怎么往下走'),
            h(Hint, null, '下载成功后任务卡会出现这个视频：有字幕轨就直接点「翻译进度」；没字幕轨先点「开始取字幕」，转写完再翻译；最后点「压成软字幕」出 mp4。'),
          ) : null,
          urlMsg ? h('div', { style: S.label }, urlMsg) : null,
        ),
        h(Group, { title: '可选能力（默认关闭）', hint: '联网 / 额外程序' },
          h(Hint, null, '这三项要么联网、要么装额外程序，所以默认关着。点一下立刻生效，按钮上的「开/关」就是当前状态。'),
          h('div', { style: S.row },
            h('button', {
              style: settings.allowFetch ? { ...S.button, borderColor: '#3b82f6' } : S.button,
              onClick: async () => { setLiveMsg('已切换'); await setCfg({ allowFetch: !settings.allowFetch }) },
            }, `允许联网下载：${settings.allowFetch ? '开' : '关'}`),
            h('button', {
              style: settings.allowLive ? { ...S.button, borderColor: '#3b82f6' } : S.button,
              onClick: async () => { setLiveMsg('已切换'); await setCfg({ allowLive: !settings.allowLive }) },
            }, `实时字幕：${settings.allowLive ? '开' : '关'}`),
            h('button', {
              style: S.button,
              onClick: async () => {
                setLiveMsg('正在听…')
                const out = await postJSON(`${API}/action`, { action: 'live', seconds: 30 })
                setLiveMsg(out.error ? `失败：${out.error}` : `已出 ${out.lines} 行，存到 ${out.out ?? '（未保存）'}`)
              },
            }, '试 30 秒'),
            h('button', {
              style: settings.separate ? { ...S.button, borderColor: '#3b82f6' } : S.button,
              onClick: async () => { setLiveMsg('已切换'); await setCfg({ separate: !settings.separate }) },
            }, `人声分离：${settings.separate ? '开' : '关'}`),
          ),
          h(Hint, null, '联网下载：需要 yt-dlp 才能用。装法 —— winget install --id yt-dlp.yt-dlp -e，或 python -m pip install yt-dlp；装完在这里打开开关，再把链接发给我（video_fetch）。'),
          h(Hint, null, '实时字幕：需要 soundcard 才能抓系统声音。装法 —— python -m pip install soundcard；装完打开开关，然后让我跑实时字幕（会边听边出中文字幕，最长按你给的秒数）。'),
          h(Hint, null, '人声分离：需要 demucs，会连带拉 torch（好几个 GB）。装法 —— python -m pip install demucs；嘈杂素材、背景音乐盖过人声时才值得开。'),
          bandInfo ? h('div', { style: S.label }, bandInfo) : null,
          liveMsg ? h('div', { style: S.label }, liveMsg) : null,
        ),
        h(Group, { title: '环境体检', hint: 'python / 模型 / 目录' },
          h(Hint, null, '模型缺失时，有内嵌字幕或画面字幕的视频照样能跑；缺哪个就在下面点下载。'),
          h('div', { style: S.row },
            h('span', { style: { ...S.label, minWidth: 74 } }, '模型目录'),
            h('input', {
              style: { ...S.input, flex: 1, minWidth: 200 },
              value: draft.modelRoot ?? settings.modelRoot ?? '',
              placeholder: '例如 D:\\models\\whisper（留空用默认目录）',
              onChange: (e) => setDraft({ modelRoot: e.target.value }),
              onBlur: (e) => setCfg({ modelRoot: e.target.value }),
            }),
            h('button', {
              style: S.button,
              onClick: async () => {
                const root = String(draft.modelRoot ?? settings.modelRoot ?? '').trim()
                const missing = (state?.doctor ?? []).filter((c) => c.model && !c.ok)
                if (!missing.length) { setUrlMsg('模型都在，不用下'); return }
                setUrlMsg(`在 ${root || '默认目录'} 下载 ${missing.length} 个模型…`)
                for (const c of missing) {
                  try {
                    const r = await postJSON(`${API}/modelDownload`, { model: c.model, root: root || undefined })
                    if (r && r.ok === false) { setError(r.error ?? '下载失败'); break }
                  } catch (err) { setError(`下载失败：${err.message}`); break }
                }
                refresh()
              },
            }, '下载缺失的'),
          ),
          h(Hint, null, '下载位置会写进配置（modelRoot），之后识别就用这里的模型。换目录后旧模型不会自动搬过去，需要在新的位置重新下载。'),
          ...(state?.doctor ?? []).map((c) => h('div', { key: c.name, style: S.row },
            h('span', { style: c.ok ? S.ok : S.err }, c.ok ? '✓' : '✗'),
            h('span', { style: { fontSize: 12 } }, c.label ?? c.name),
            h('span', { style: S.label }, String(c.detail ?? '')),
            c.model
              ? h('button', {
                style: c.ok ? S.button : S.primary,
                onClick: async () => {
                  setError(null)
                  setUrlMsg(`开始下载 ${c.label ?? c.name}…`)
                  try {
                    const r = await postJSON(`${API}/modelDownload`, {
                      model: c.model,
                      force: Boolean(c.ok),
                      root: String(draft.modelRoot ?? settings.modelRoot ?? '').trim() || undefined,
                    })
                    if (r && r.ok === false) setError(r.error ?? '下载失败')
                    else setUrlMsg(`已开始下载 ${c.label ?? c.name}，进度见下`)
                    refresh()
                  } catch (err) { setError(`下载失败：${err.message}`) }
                },
              }, c.ok ? '重新下载' : '下载')
              : null,
            (() => {
              const st = dl[c.model]
              if (!st || !st.running) return null
              const pct = st.totalBytes > 0 ? Math.round((st.doneBytes / st.totalBytes) * 100) : 0
              return h('span', { style: S.label }, `下载中 ${pct}%（${st.file || ''}）`)
            })(),
          )),
        ),
      )
    }

    function PanelIcon() {
      return h('svg', { viewBox: '0 0 24 24', width: 20, height: 20, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8 },
        h('rect', { x: 2.5, y: 5, width: 19, height: 13, rx: 2.5 }),
        h('path', { d: 'M7 15h4M13 15h4' }),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx.slots
        const disposers = []
        disposers.push(slots.inject('sidebar.panellist', () => slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 60, label: () => '视频字幕',
        }, PanelIcon)))
        disposers.push(slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, Panel)))
        return () => { for (const d of disposers.splice(0)) d() }
      },
    }
  },
})
