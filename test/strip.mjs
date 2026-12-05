import { normalizeConfig } from '../lib/config.js'
import { createTextTool } from '../lib/tools/text.js'

const cfg = normalizeConfig({
  pythonPath: process.env.SUBS_PY ?? 'python',
}, (m) => console.error('[cfg]', m))

const tool = createTextTool(cfg)
const src = process.argv[2]
if (!src) {
  console.error('usage: node test/strip.mjs <video> [start] [end]')
  process.exit(2)
}
const r = await tool.execute({ path: src, source: 'strip',
  start: Number(process.argv[3] ?? 15), end: Number(process.argv[4] ?? 45) })
console.log(r.text)
console.log('image bytes:', r.jpg ? r.jpg.length : 'none')
