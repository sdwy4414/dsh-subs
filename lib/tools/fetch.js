import { join } from 'node:path'

import { runSubs } from '../runner.js'
import { loadOverrides } from '../overrides.js'

export function createFetchTool(config) {
  return {
    name: 'video_fetch',
    description:
      'Download a video (and its subtitles when the site has them) with yt-dlp, so the rest of the pipeline can '
      + 'work on a local file. Off unless config.allowFetch is true, because it reaches the network. '
      + 'Needs yt-dlp on the machine: winget install --id yt-dlp.yt-dlp -e, or python -m pip install yt-dlp.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Page or stream URL (YouTube, Bilibili, direct mp4, …).' },
        out: { type: 'string', description: 'Directory to download into. Defaults to <workspace>/downloads.' },
        subsLang: { type: 'string', description: 'Subtitle languages to fetch. Default Bilibili CC zh-Hans/zh-CN/ai-zh, plus en.' },
        maxHeight: { type: 'number', description: 'Cap the download height. 720 needs no login, 1080 usually needs cookies. Default 1080.' },
        cookies: { type: 'string', description: 'Path to a cookies.txt exported from a logged-in Bilibili session (needed for 1080p and member content).' },
        cookiesBrowser: { type: 'string', enum: ['edge', 'chrome', 'firefox'], description: 'Read cookies straight from that browser instead of a cookies.txt file. Simpler than exporting.' },
        proxy: { type: 'string', description: 'Proxy URL such as http://localhost:PORT when the site is only reachable through one.' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    timeoutMs: Math.max(7200000, config.timeoutMs ?? 0),
    async execute(args, exec) {
      const ov = await loadOverrides()
      const cfg = { ...config, ...ov }
      if (!cfg.allowFetch) {
        throw new Error(
          'video_fetch: 网络下载默认关闭。打开方式：在侧栏「视频字幕」面板勾上「允许联网下载」，'
          + '或在 profile 的 cordis.patch.yml 里给它加 config.allowFetch: true。'
          + '本机还需 yt-dlp：winget install --id yt-dlp.yt-dlp -e（或 python -m pip install yt-dlp）。',
        )
      }
      const url = String(args?.url ?? '').trim()
      if (!url) throw new Error('video_fetch: url is required')
      const out = String(args?.out ?? join(process.cwd(), 'downloads'))
      const argv = ['fetch', url, '--out', out, '--max-height', String(Number(args?.maxHeight ?? 1080))]
      if (args?.subsLang) argv.push('--sub-lang', String(args.subsLang))
      if (args?.cookiesBrowser ?? cfg.cookiesBrowser) argv.push('--cookies-browser', String(args?.cookiesBrowser ?? cfg.cookiesBrowser))
      else if (args?.cookies ?? cfg.cookiesFile) argv.push('--cookies', String(args?.cookies ?? cfg.cookiesFile))
      if (args?.proxy ?? cfg.proxy) argv.push('--proxy', String(args?.proxy ?? cfg.proxy))
      const result = await runSubs(cfg, argv, { signal: exec?.signal })
      const lines = ['download: done']
      if (result.video) lines.push(`video: ${result.video}`)
      if (result.height) {
        const cap = result.bestAvailable && result.bestAvailable > result.height
          ? ` (site offered up to ${result.bestAvailable}p; higher needs 大会员)`
          : ''
        lines.push(`height: ${result.height}p${cap}`)
      }
      if (result.subtitle) lines.push(`subtitle: ${result.subtitle}`)
      if (result.subtitle) lines.push('This video shipped a subtitle track — use it, no transcription needed.')
      else lines.push('No subtitle track — next step is video_text with source=asr (or ocr if the text is burned in).')
      lines.push('Then subtitle_job to translate, and subtitle_export action=mux to put the result back into the video.')
      return { ...result, text: lines.join('\n') }
    },
  }
}
