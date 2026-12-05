import { dirname, join } from 'node:path'

import { runSubs } from '../runner.js'
import { loadOverrides } from '../overrides.js'

const ACTIONS = ['convert', 'shift', 'merge', 'mux']

export function createExportTool(config) {
  return {
    name: 'subtitle_export',
    description:
      'Turn a finished .srt into something else: convert to SRT/VTT/ASS, shift the whole timeline, merge several '
      + 'subtitles into one, or mux a subtitle into the video (soft track by default, burned into the picture with '
      + 'hard=true). All local, no model call.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ACTIONS, description: 'convert · shift · merge · mux.' },
        srt: { type: 'string', description: 'Source .srt. With action=merge this is the first input.' },
        format: { type: 'string', enum: ['srt', 'vtt', 'ass'], description: 'With action=convert: target format. Default srt.' },
        by: { type: 'number', description: 'With action=shift: seconds to add (negative moves earlier).' },
        extra: {
          type: 'array', items: { type: 'string' },
          description: 'With action=merge: the other .srt files to merge in. Timelines are sorted afterwards.',
        },
        video: { type: 'string', description: 'With action=mux: the video to put the subtitle into.' },
        hard: { type: 'boolean', description: 'With action=mux: burn the subtitle into the picture instead of adding a soft track.' },
        fontDir: { type: 'string', description: 'With action=mux hard=true: folder holding the .ttf used for the burned text.' },
        subLang: { type: 'string', description: 'With action=mux: language tag for the soft subtitle track. Default chi.' },
        out: { type: 'string', description: 'Output path. Defaults beside the input with the new extension.' },
        outDir: {
          type: 'string',
          description: 'Folder for the finished video. Defaults to config.deliverDir, then beside the subtitle.',
        },
      },
      required: ['action', 'srt'],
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
    timeoutMs: Math.max(600000, config.timeoutMs ?? 0),
    async execute(args, exec) {
      const action = args?.action
      const srt = String(args?.srt ?? '').trim()
      if (!srt) throw new Error('subtitle_export: srt is required')
      const argv = []
      if (action === 'convert') {
        argv.push('convert', srt, '--format', String(args?.format ?? 'srt'))
        if (args?.out) argv.push('--out', String(args.out))
      } else if (action === 'shift') {
        argv.push('shift', srt, '--by', String(Number(args?.by ?? 0)))
        if (args?.out) argv.push('--out', String(args.out))
      } else if (action === 'merge') {
        const extra = Array.isArray(args?.extra) ? args.extra.map(String) : []
        if (extra.length === 0) throw new Error('subtitle_export: merge needs `extra` with at least one more .srt')
        argv.push('merge', srt, '--extra', extra.join('|'))
        if (args?.out) argv.push('--out', String(args.out))
      } else if (action === 'mux') {
        const video = String(args?.video ?? '').trim()
        if (!video) throw new Error('subtitle_export: mux needs `video`')
        const ov2 = await loadOverrides()
        const dir = String(args?.outDir ?? ov2.deliverDir ?? config.deliverDir ?? '').trim()
        const base = (video.split(/[\\/]/).pop() ?? 'output').replace(/\.[^.]+$/, '')
        const name = `${base}.${String(args?.subLang ?? 'zh')}-${args?.hard ? 'hard' : 'soft'}.mp4`
        const out = args?.out ? String(args.out) : (dir ? join(dir, name) : video.replace(/\.[^.]+$/, '') + '.subbed.mp4')
        argv.push('mux', video, '--sub', srt, '--out', out)
        if (args?.hard) argv.push('--hard')
        if (args?.fontDir) argv.push('--font-dir', String(args.fontDir))
        if (args?.subLang) argv.push('--sub-lang', String(args.subLang))
      } else {
        throw new Error(`subtitle_export: unknown action ${action}`)
      }

      const { result } = await runSubs({ ...config, ...(await loadOverrides()) }, argv, { signal: exec?.signal })
      const lines = [`${action}: ${result.status}`]
      if (result.out) lines.push(`out: ${result.out}`)
      if (result.cues) lines.push(`cues: ${result.cues}`)
      if (result.bytes) lines.push(`size: ${(result.bytes / 1048576).toFixed(1)} MB`)
      if (result.hard !== undefined) lines.push(`mode: ${result.hard ? 'burned into picture' : 'soft track'}`)
      if (result.inputs) lines.push(`inputs: ${result.inputs.length}`)
      return { ...result, outDir: result.out ? dirname(result.out) : null, text: lines.join('\n') }
    },
  }
}
