import { runSubs } from '../runner.js'
import { readSrt } from '../srt.js'
import { appendLog, updateJob } from '../state.js'
import { loadOverrides } from '../overrides.js'

const HEAD_DEFAULT = 12

export function createTextTool(config, state = {}) {
  return {
    name: 'video_text',
    description:
      'Turn a video into subtitles without sending a single frame to the model. '
      + 'source=auto tries the cheapest source first: an embedded text subtitle track (about 1 s), then speech '
      + 'recognition on the audio track, then OCR of burned-in text in the subtitle band. '
      + 'source=strip is the fallback for stylised or vertical on-screen text: it returns one image with up to '
      + '24 subtitle lines and their timecodes, which you can read directly. '
      + 'Writes an .srt next to the video (or under --out) and returns its path, the cue count, and the first few '
      + 'cues; the whole file stays on disk.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the video file.' },
        source: {
          type: 'string',
          enum: ['auto', 'embedded', 'asr', 'ocr', 'strip'],
          description: 'Which text source to use. auto = embedded -> asr -> ocr. '
            + 'strip returns a subtitle-strip image instead of an .srt.',
        },
        lang: {
          type: 'string',
          description: 'Recognition language for asr and OCR (zh, ja, en, …) or auto. Defaults to the plugin config.',
        },
        start: { type: 'number', description: 'Window start in seconds. Timestamps stay absolute.' },
        end: { type: 'number', description: 'Window end in seconds.' },
        interval: { type: 'number', description: 'OCR sampling interval in seconds (default config.ocrInterval).' },
        crop: { type: 'number', description: 'Height fraction of the bottom band to OCR (default config.ocrCrop).' },
        bandAuto: {
          type: 'boolean',
          description: 'With source=ocr: detect where the subtitle band sits before sampling, instead of trusting crop.',
        },
        separate: {
          type: 'boolean',
          description: 'With source=asr: separate the vocal stem first (needs demucs installed). Helps noisy material.',
        },
        band: {
          type: 'string',
          description: 'With source=strip: the strip band as "y0,y1" fractions of the frame height, e.g. '
            + '"0.55,0.85" for subtitles sitting above the bottom edge or in the middle of the frame. '
            + 'Default 0.70,0.98.',
        },
        maxStrips: { type: 'number', description: 'With source=strip: how many strips to pack into the image. Default 24.' },
        stripStep: { type: 'number', description: 'With source=strip: seconds between strips. Default 3.' },
        head: { type: 'number', description: 'How many cues to show in the result. Default 12; the file has all of them.' },
        out: {
          type: 'string',
          description: 'Output directory for the .srt. Omit to use the video\'s own folder, falling back to a writable '
            + 'location when that folder refuses new subdirectories.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          status: { type: 'string' },
          engine: { type: 'string' },
          srt: { type: 'string' },
          cues: { type: 'number' },
          text: { type: 'string' },
          images: { type: 'array', items: { type: 'object' } },
        },
      },
      render: (_args, value) => [
        ...(value.images ?? []).map((attachment) => ({ type: 'image', attachment })),
        { type: 'text', text: value.text },
      ],
    },
    timeoutMs: config.timeoutMs,
    async execute(args, exec) {
      const path = String(args?.path ?? '').trim()
      if (!path) throw new Error('video_text: path is required')
      const ov = await loadOverrides()
      const cfg = { ...config, ...ov }
      const source = args?.source ?? ov.source ?? 'auto'
      const lang = args?.lang ?? ov.lang ?? (source === 'asr' ? cfg.defaultLangAsr : cfg.defaultLangOcr)
      const head = Math.max(1, Math.min(80, Number(args?.head ?? HEAD_DEFAULT)))

      const argv = ['text', path, '--source', source,
        '--lang-asr', source === 'asr' ? lang : config.defaultLangAsr,
        '--lang-ocr', source === 'ocr' ? lang : (lang === 'auto' ? config.defaultLangOcr : lang),
        '--interval', String(args?.interval ?? ov.interval ?? cfg.ocrInterval),
        '--crop', String(args?.crop ?? ov.crop ?? cfg.ocrCrop),
        '--min-score', '0.45',
      ]
      if (args?.start !== undefined) argv.push('--start', String(args.start))
      if (args?.end !== undefined) argv.push('--end', String(args.end))
      if (args?.model ?? ov.model) argv.push('--model', String(args.model ?? ov.model))
      if (args?.out) argv.push('--out', String(args.out))
      if (args?.band) argv.push('--band', String(args.band))
      if (args?.bandAuto) argv.push('--band-auto')
      if (args?.separate) argv.push('--separate')
      if (args?.maxStrips !== undefined) argv.push('--max-strips', String(args.maxStrips))
      if (args?.stripStep !== undefined) argv.push('--strip-step', String(args.stripStep))

      const result = await runSubs(config, argv, {
        signal: exec?.signal,
        // 片长决定耗时：40 分钟的片子 ASR 要一个多小时。总超时给足，卡死交给空闲看门狗。
        timeoutMs: Math.max(Number(config.timeoutMs ?? 0), 6 * 3600 * 1000),
        idleMs: Math.max(120000, Number(config.idleTimeoutMs ?? 900000)),
      })
      const chosen = result.result ?? {}
      updateJob(path, {
        stage: chosen.engine ?? 'none',
        status: result.status,
        srt: chosen.srt ?? null,
        cues: chosen.cues ?? null,
        image: chosen.image ?? null,
        source,
        tried: result.tried ?? [],
        error: result.status === 'applied' ? null : (result.reason ?? 'no text source'),
      }).catch(() => {})
      appendLog(path, `##TOOL## video_text source=${source} status=${result.status}`).catch(() => {})
      const lines = [
        `engine=${chosen.engine ?? 'none'} · status=${result.status}${chosen.lang ? ` · lang=${chosen.lang}` : ''}`,
      ]

      if (chosen.image) {
        lines.push(`subtitle strip: ${chosen.image}`)
        lines.push(`strips ${chosen.strips} · ~${chosen.times?.length > 1 ? (chosen.times[1] - chosen.times[0]).toFixed(1) : '—'}s apart · band ${chosen.band?.map((x) => (x * 100).toFixed(0) + '%').join('–')}`)
        lines.push('Read the strips top to bottom, one subtitle line each; the red timecode is that line\'s position.')
        const { readFile } = await import('node:fs/promises')
        const jpg = await readFile(chosen.image)
        const text = lines.join('\n')
        const saveImage = state?.attachments?.saveImage
        if (typeof saveImage === 'function') {
          const image = await saveImage.call(state.attachments, {
            data: jpg, mediaType: 'image/jpeg', name: 'subtitle-strip.jpg',
          })
          return { status: result.status, engine: 'strip', image: chosen.image, cues: chosen.strips, text, images: [image] }
        }
        lines.push('(this build has no attachments service, so the image is a file path; open it or read it by path)')
        return { status: result.status, engine: 'strip', image: chosen.image, cues: chosen.strips, text: lines.join('\n') }
      }

      if (chosen.srt) {
        const cues = await readSrt(chosen.srt)
        lines.push(`srt: ${chosen.srt} · ${cues.length} cues${chosen.frames ? ` · ${chosen.frames} frames OCRed` : ''}`
          + `${chosen.suspect ? ` · ${chosen.suspect} low-confidence cue(s): ${chosen.suspectSrt}` : ''}`)
        const show = cues.slice(0, head)
        lines.push('', ...show.map((c) => `${c.index}\t${c.text.replace(/\n/g, ' ')}`))
        if (cues.length > show.length) lines.push(`… ${cues.length - show.length} more cue(s) in the file`)
        return {
          status: result.status, engine: chosen.engine, srt: chosen.srt, cues: cues.length,
          frames: chosen.frames ?? null, suspect: chosen.suspect ?? 0,
          suspectSrt: chosen.suspectSrt ?? null, text: lines.join('\n'),
        }
      }

      lines.push('no text source produced subtitles', JSON.stringify(result.tried ?? []).slice(0, 600))
      return { status: result.status, engine: null, cues: 0, text: lines.join('\n') }
    },
  }
}
