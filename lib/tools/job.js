import {
  applyTranslations, bilingualPathFor, composeBilingual, jobPathFor, loadJob, nextBatch,
  progress, readSrt, saveJob,
} from '../srt.js'
import { updateJobBySrt } from '../state.js'
import { loadOverrides } from '../overrides.js'
import { briefBlock, contextLines, STYLES, stiffReport } from '../style.js'
import { translateActive } from '../translate.js'

const NL = String.fromCharCode(10)

export function createJobTool(config) {
  return {
    name: 'subtitle_job',
    description:
      'Translate an .srt in batches with the conversation model, and keep the work resumable across sessions. '
      + 'The job state lives in a sidecar file next to the srt (`<name>.srt.job.json`), so a new conversation '
      + 'picks up where the last one stopped just by passing the same srt path.\n'
      + 'Workflow: action=plan returns the first batch as `index<TAB>source` lines; translate every line and '
      + 'return them as `index<TAB>translation` lines through action=merge; repeat with action=next until it '
      + 'reports none left; then action=finish writes `<name>.<target>.srt` with source and translation on two '
      + 'lines of each cue. action=status only reports progress.',
    parameters: {
      type: 'object',
      properties: {
        srt: { type: 'string', description: 'Absolute path to the source .srt (from video_text).' },
        action: {
          type: 'string',
          enum: ['plan', 'status', 'next', 'merge', 'finish', 'polish'],
          description: 'plan (create job + first batch) · next (next untranslated batch) · '
            + 'merge (store translations for the batch you were given) · finish (write the bilingual file) · '
            + 'polish (hand back already-translated cues for a naturalness rewrite; merge overwrites them) · '
            + 'status (progress only).',
        },
        translations: {
          type: 'string',
          description: 'With action=merge: one line per cue, `index<TAB>translation`. '
            + 'Indices must match the batch you were given; unknown indices are reported, not stored.',
        },
        target: { type: 'string', description: 'Target language code for the output filename. Default zh.' },
        style: {
          type: 'string',
          enum: Object.keys(STYLES),
          description: 'Wording register: natural (default, everyday speech) · spoken (live stream) · '
            + 'formal (documentary) · subtitle (fansub). It changes the writing rules sent with every batch, '
            + 'not the meaning.',
        },
        context: {
          type: 'number',
          description: 'How many neighbouring cues to show before and after each batch (default 3). '
            + 'This is what keeps pronouns and half-sentences consistent across batch boundaries.',
        },
        batch: { type: 'number', description: 'Cues per batch (default config.translateBatch).' },
        glossary: {
          type: 'string',
          description: 'Terminology to keep consistent, one "原文=译文" per line (or comma separated). '
            + 'It is echoed above every batch and checked by subtitle_verify.',
        },
      },
      required: ['srt', 'action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string' },
          total: { type: 'number' },
          done: { type: 'number' },
          left: { type: 'number' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    timeoutMs: 120000,
    async execute(args) {
      const srt = String(args?.srt ?? '').trim()
      const action = args?.action
      if (!srt) throw new Error('subtitle_job: srt is required')
      if (translateActive(srt)) {
        return { action, busy: true, text: '面板的「一键翻译」正在翻这份字幕，两边同时写会互相覆盖。等它跑完再调用。' }
      }
      const ov = await loadOverrides()
      const target = (args?.target ?? ov.target ?? 'zh').trim()
      const batch = Math.max(5, Math.min(200, Number(args?.batch ?? ov.batch ?? config.translateBatch)))

      const glossaryIn = String(args?.glossary ?? ov.glossary ?? '').trim()
      const styleKey = String(args?.style ?? ov.style ?? config.style ?? 'natural')
      const ctxSize = Math.max(0, Math.min(10, Number(args?.context ?? ov.context ?? 3)))
      const polishMode = action === 'polish'
      const { job, path, fresh, stale } = await loadJob(srt, { target, batch })
      if (glossaryIn) job.glossary = glossaryIn
      job.style = styleKey
      job.contextSize = ctxSize
      if (fresh) await saveJob(path, job)
      const p = progress(job)
      const lines = [`job ${jobPathFor(srt)}${fresh ? ' (new)' : ''}`, `${p.done}/${p.total} cue(s) translated, ${p.left} left`]
      if (stale) lines.push('字幕文件变过（重新取过字），旧译文的时间轴对不上，已按新字幕重建任务。')

      if (action === 'status') {
        return { action, ...p, text: lines.join('\n') }
      }

      if (action === 'finish') {
        if (p.left > 0) {
          const nb = nextBatch(job, batch)
          lines.push(`cannot finish: ${p.left} cue(s) still untranslated. Next batch starts at cue ${nb.from}.`)
          return { action, ...p, text: lines.join('\n') }
        }
        const { writeFile } = await import('node:fs/promises')
        const out = bilingualPathFor(srt, target)
        await writeFile(out, composeBilingual(job), 'utf8')
        const sourceCues = await readSrt(srt)
        lines.push(`wrote ${out} · ${sourceCues.length} cues · source + ${target} per cue`)
        lines.push('Run subtitle_verify on source and target before delivering it as final.')
        return { action, ...p, out, text: lines.join('\n') }
      }

      if (action === 'merge') {
        const raw = String(args?.translations ?? '')
        if (!raw.trim()) throw new Error('subtitle_job: merge needs `translations` (index<TAB>text per line)')
        const { applied, invalid } = applyTranslations(job, raw)
        await saveJob(path, job)
        const after = progress(job)
        updateJobBySrt(srt, {
          translate: { done: after.done, total: after.total, target },
        }).catch(() => {})
        lines.push(`stored ${applied.length} translation(s)`, `${after.done}/${after.total} translated, ${after.left} left`)
        if (invalid.length) lines.push(`rejected ${invalid.length} line(s): ${invalid.slice(0, 5).join(' | ')}`)
        if (after.left === 0) {
          lines.push('All cues translated — call action=finish to write the bilingual file.')
          const stiff = stiffReport(job.cues)
          if (stiff.warn) {
            lines.push(`翻译腔提示：${stiff.flagged.length}/${job.cues.length} 条含书面腔词（${stiff.flagged.slice(0, 5).map((x) => `${x.index}:${x.hits.join('/')}`).join(' ')}）。`)
            lines.push('可跑 action=polish 让这些条目按「自然口语」重写一遍，再 finish。')
          }
        }
        else {
          const nb = nextBatch(job, batch)
          lines.push(`next batch: cues ${nb.from}–${nb.to} (${nb.count}) — call action=next`)
        }
        return { action, ...after, applied: applied.length, invalid: invalid.slice(0, 10), text: lines.join('\n') }
      }

      if (polishMode) {
        if (p.left > 0) {
          lines.push(`先翻完再润色：还有 ${p.left} 条没译。`)
          return { action, ...p, text: lines.join(NL) }
        }
        const size = Math.max(5, Math.min(200, batch))
        const slice = job.cues.slice(0, size)
        const ctx = contextLines(job.cues, slice[0].i, slice[slice.length - 1].i, ctxSize)
        lines.push(`polish batch: cues ${slice[0].i}–${slice[slice.length - 1].i} (${slice.length} of ${p.total})`)
        lines.push(...briefBlock(styleKey, { target, contextSize: ctxSize, polish: true }))
        if (job.glossary) {
          lines.push('', '术语表（照这个译法）：', ...String(job.glossary).split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean))
        }
        if (ctx.before.length) lines.push('', '【上文，已译】', ...ctx.before)
        lines.push('', '【待润色】原文与现译：')
        lines.push(...slice.map((c) => `${c.i}\t${c.source}\n\t现译：${c.translation ?? ''}`))
        return { action, ...p, from: slice[0].i, to: slice[slice.length - 1].i, count: slice.length, text: lines.join('\n') }
      }

      const nb = nextBatch(job, batch)
      if (!nb) {
        lines.push('nothing left to translate — call action=finish to write the bilingual file.')
        return { action, ...p, text: lines.join('\n') }
      }
      const ctx = contextLines(job.cues, nb.from, nb.to, ctxSize)
      lines.push(`batch: cues ${nb.from}–${nb.to} (${nb.count} of ${p.total})`)
      lines.push(...briefBlock(styleKey, { target, contextSize: ctxSize }))
      if (job.glossary) {
        lines.push('', '术语表（照这个译法）：', ...String(job.glossary).split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean))
      }
      if (ctx.before.length) lines.push('', '【上文，已译，只作参考不要重复翻译】', ...ctx.before)
      if (ctx.after.length) lines.push('', '【下文，还没轮到，帮助理解】', ...ctx.after)
      lines.push('', '【本批】')
      lines.push(nb.text)
      return { action, ...p, from: nb.from, to: nb.to, count: nb.count, batchText: nb.text, text: lines.join('\n') }
    },
  }
}
