// 本地冒烟测试：不装插件，直接调用四个工具的 execute。
import { normalizeConfig } from '../lib/config.js'
import { createProbeTool } from '../lib/tools/probe.js'
import { createTextTool } from '../lib/tools/text.js'
import { createJobTool } from '../lib/tools/job.js'
import { createVerifyTool } from '../lib/tools/verify.js'

const video = process.argv[2]
if (!video) {
  console.error('usage: node test/smoke.mjs <video>   (needs SUBS_PY set to an interpreter with faster-whisper + rapidocr)')
  process.exit(2)
}
const cfg = normalizeConfig({
  pythonPath: process.env.SUBS_PY ?? 'python',
  timeoutMs: 1800000,
}, (m) => console.error('[cfg]', m))

const probe = createProbeTool(cfg)
const text = createTextTool(cfg)
const job = createJobTool(cfg)
const ver = createVerifyTool(cfg)

const srt = video.replace(/\.mp4$/i, '.zh.srt')

console.log('--- probe ---')
const p = await probe.execute({ path: video })
console.log(p.duration, p.resolution, 'textSub=', p.hasTextSub, 'audio=', p.hasAudio, '->', p.suggestedSource)

console.log('--- text (auto) ---')
const t = await text.execute({ path: video, head: 3 })
console.log(t.text)

if (!t.srt) { console.log('no srt; stop'); process.exit(0) }

console.log('--- job plan ---')
const plan = await job.execute({ srt: t.srt, action: 'plan', batch: 5 })
console.log(plan.text)

console.log('--- fake merge ---')
const batchText = plan.batchText ?? ''
const lines = batchText.split('\n').filter(Boolean).map((l) => {
  const [i, src] = l.split('\t')
  return `${i}\t译${src}`
}).join('\n')
const merged = await job.execute({ srt: t.srt, action: 'merge', translations: lines })
console.log(merged.text)
const st = await job.execute({ srt: t.srt, action: 'status' })
console.log(st.text)

console.log('--- verify (partial file) ---')
const bad = await ver.execute({ source: t.srt, target: t.srt })
console.log(bad.text)
