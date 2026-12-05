import { readSrt, verify } from '../srt.js'

export function createVerifyTool(config) {
  return {
    name: 'subtitle_verify',
    description:
      'Check a translated .srt against its source before delivering it: cue counts match, timings align, no cue '
      + 'was left empty or untranslated, reading speed stays under the CPS limit, and a Chinese target carries no '
      + 'kana residue. Hard checks only — wording quality is not judged here.',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Absolute path to the source-language .srt.' },
        target: { type: 'string', description: 'Absolute path to the translated .srt.' },
        maxCps: { type: 'number', description: 'Characters per second above which a cue is flagged. Default 17.' },
        targetLang: { type: 'string', description: 'Language of the translation, for the residue check. Default zh.' },
      },
      required: ['source', 'target'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          issues: { type: 'array', items: { type: 'object' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    timeoutMs: 60000,
    async execute(args) {
      const source = String(args?.source ?? '').trim()
      const target = String(args?.target ?? '').trim()
      if (!source || !target) throw new Error('subtitle_verify: source and target are required')
      const [src, tgt] = await Promise.all([readSrt(source), readSrt(target)])
      const report = verify(src, tgt, {
        maxCps: Number(args?.maxCps ?? 17),
        target_lang: args?.targetLang ?? 'zh',
      })
      const lines = [
        `${report.ok ? 'PASS' : 'FAIL'} · cues ${report.cues.source}/${report.cues.target}`,
      ]
      for (const issue of report.issues.slice(0, 30)) {
        lines.push(`${issue.level}\t${issue.kind}\t${issue.detail}`)
      }
      if (report.issues.length === 0) lines.push('no issues on the hard checks')
      lines.push(report.notes)
      return { ...report, text: lines.join('\n') }
    },
  }
}
