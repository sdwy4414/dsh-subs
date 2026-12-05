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
    }
    const stageText = (job) => {
      if (job.status === 'stopped') return '上次没跑完'
      if (job.status === 'done' && job.srt) return job.translate?.done === job.translate?.total && job.translate?.total
        ? '已完成' : '字幕已就绪，待翻译'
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

    function Hint({ children }) {
      return h('div', { style: S.hint }, children)
    }

    function Field({ label, hint, children }) {
      return h('div', { style: S.field }, h('div', { style: S.label }, label), children, hint ? h(Hint, null, hint) : null)
    }

    function JobCard({ job, onChanged }) {
      const [log, setLog] = useState(null)
      const [msg, setMsg] = useState(null)
      const pct = job.progress?.pct
      const act = useCallback(async (action, extra = {}) => {
        setMsg('…')
        try {
          const out = await postJSON(`${API}/action`, { action, video: job.video, ...extra })
          if (out.out) setMsg(`已生成：${out.out}`)
          if (out.error) setMsg(`失败：${out.error}`)
          else if (out.report) setMsg(out.report.ok ? '校验通过' : `校验未通过：${out.report.issues.map((i) => i.kind).join('、')}`)
          else if (out.progress) setMsg(`已译 ${out.progress.done}/${out.progress.total} 条`)
          else if (out.queued) setMsg(`已排队，前面还有 ${out.position - 1} 个`)
          else setMsg('已提交')
          onChanged?.()
        } catch (e) { setMsg(`失败：${e.message}`) }
      }, [job.video, onChanged])

      const showLog = useCallback(async () => {
        try {
          const out = await getJSON(`${API}/log?video=${encodeURIComponent(job.video)}`)
          setLog((out.lines ?? []).join('\n') || '（日志为空）')
        } catch (e) { setLog(`读取日志失败：${e.message}`) }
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
          job.progress?.total ? `进度 ${job.progress.done}/${job.progress.total}` : null,
          job.translate ? `译文 ${job.translate.done}/${job.translate.total}` : null,
          job.suspect ? `低置信 ${job.suspect} 条` : null,
        ].filter(Boolean).join(' · ') || (job.srt ? '字幕已就绪，还没翻译' : job.url ? '已下载，还没取字' : '还没开始')),
        job.error ? h('div', { style: S.err }, job.error) : null,
        job.srt ? h('div', { style: { ...S.label, wordBreak: 'break-all' } }, `字幕文件：${job.srt}`) : null,
        h('div', { style: S.row },
          h('button', { style: S.button, onClick: () => act('progress') }, '看翻译进度'),
          h('button', { style: S.button, onClick: () => act('verify') }, '校验译文'),
          h('button', { style: S.button, onClick: () => act(paused ? 'resume' : 'pause') }, paused ? '继续' : '暂停'),
          h('button', { style: S.button, onClick: () => act('export', { kind: 'ass' }) }, '导出 ASS'),
          h('button', { style: S.button, onClick: () => act('export', { kind: 'soft' }) }, '压成软字幕'),
          h('button', { style: S.button, onClick: showLog }, '看日志'),
          msg ? h('span', { style: S.label }, msg) : null,
        ),
        h(Hint, null, paused
          ? '暂停已生效：转写会在当前分块结束后停下，已完成的字幕已存盘；点「继续」从断点接着跑。'
          : '暂停在分块边界生效（默认每 10 分钟一块），已经转好的部分不会重做。'),
        h(Hint, null, '译文读着有翻译腔？让我跑一次润色（subtitle_job action=polish），会按「口吻」重写已译条目。'),
        log ? h('div', { style: S.card },
          h('div', { style: S.row },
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
          if (out.ok) { setBandInfo(`字幕带检测：${(out.band[0] * 100).toFixed(0)}%–${(out.band[1] * 100).toFixed(0)}%（${out.boxes} 个文字块）`); refresh() }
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
                const file = e.dataTransfer?.files?.[0]
                const path = file?.path || file?.name || ''
                if (path) { setVideo(path); setEstimate(null); setUrlMsg(`已选：${path}`) }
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
                    const f = e.target.files?.[0]
                    const path = f?.path || ''
                    if (path) { setVideo(path); setEstimate(null); setUrlMsg(`已选：${path}`) }
                    else if (f) setError('这个环境没把文件路径交给我，请直接粘贴完整路径（形如 H:\\media\\a.mp4）')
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
            h(Hint, null, '名字、品牌、专有名词写进来，我每批翻译前都会看到，整片译法不会漂。'),
          ),
          h('div', { style: S.row, alignItems: 'flex-start' },
            h(Field, {
              label: '文件访问范围',
              hint: '工作区内：先写工作区再搬到目标目录，最稳；任意目录：直接往目标目录写，被系统挡下时自动退回搬运。',
            },
              h('select', { style: S.select, value: settings.fsAccess ?? 'workspace',
                onChange: (e) => setCfg({ fsAccess: e.target.value }) },
                [['workspace', '工作区内（默认）'], ['any', '任意目录（直接写）']]
                  .map(([v, t]) => h('option', { key: v, value: v }, t)))),
          ),
          h('div', { style: S.row, alignItems: 'flex-start' },
            h(Field, {
              label: '成品输出文件夹',
              hint: '翻好的视频（软字幕/烧录）存到这里；留空就存在字幕旁边。',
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
                    const probe = { action: 'reveal', video: video.trim() || 'x.mp4' }
                    await postJSON(`${API}/action`, probe)
                    setBandInfo(`成品会存到：${base}`)
                  },
                }, '看当前设置'),
              )),
          ),
          h('div', { style: S.row, alignItems: 'flex-start' },
            h(Field, { label: '模型输入单价（元/百万 token）', hint: '「输入」=我读进去的原文；不知道就点下面按钮自动填。' },
              h('input', { style: { ...S.input, maxWidth: 100 }, type: 'number', value: settings.priceInput ?? 0,
                onChange: (e) => setCfg({ priceInput: Number(e.target.value) }) })),
            h(Field, { label: '模型输出单价（元/百万 token）', hint: '「输出」=我写回的译文；两格都有才折成金额。' },
              h('input', { style: { ...S.input, maxWidth: 100 }, type: 'number', value: settings.priceOutput ?? 0,
                onChange: (e) => setCfg({ priceOutput: Number(e.target.value) }) })),
          ),
          h('div', { style: S.row },
            h('button', { style: S.button, onClick: () => setCfg({ priceInput: 2, priceOutput: 8 }) }, '按 DeepSeek 官方价填入 2 / 8'),
            h(Hint, null, '这两个数只把 token 换算成钱，不参与翻译、不联网。留 0 就只显示 token。'),
          ),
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
            h(Field, { label: '每批条数', hint: '一批多少条交给我翻译。' },
              h('input', { style: { ...S.input, maxWidth: 80 }, type: 'number', value: settings.batch,
                onChange: (e) => setCfg({ batch: Number(e.target.value) }) })),
            h(Field, { label: '长句切分（秒）', hint: '一条字幕超过这么久就切开。' },
              h('input', { style: { ...S.input, maxWidth: 80 }, type: 'number', value: settings.maxCue,
                onChange: (e) => setCfg({ maxCue: Number(e.target.value) }) })),
          ),
        ),

        (state?.jobs ?? []).length === 0
          ? h(Hint, null, '还没有任务。填路径点「预估」，再点「直接开始」。')
          : (state.jobs ?? []).map((job) => h(JobCard, { key: job.key ?? job.video, job, onChanged: refresh })),

        h('div', { style: S.card },
          h('div', { style: S.title }, 'B 站链接直取'),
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
        h('div', { style: S.card },
          h('div', { style: S.title }, '可选能力（默认关闭）'),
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
        h('div', { style: S.card },
          h('div', { style: S.title }, '环境体检'),
          h(Hint, null, '五项全绿才能跑。缺哪项，提示里那个路径就是它要找的位置。'),
          ...(state?.doctor ?? []).map((c) => h('div', { key: c.name, style: S.row },
            h('span', { style: c.ok ? S.ok : S.err }, c.ok ? '✓' : '✗'),
            h('span', { style: { fontSize: 12 } }, {
              python: '解释器', 'whisper-small': '语音模型', 'ocr-ja-model': '日语识别模型',
              'ocr-ja-dict': '日语字表', 'output-dir': '输出目录',
            }[c.name] ?? c.name),
            h('span', { style: S.label }, String(c.detail ?? '')),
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
