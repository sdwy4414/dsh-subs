// 用一个假 ctx 走一遍 apply，确认四个工具都注册上、schema 形状合法、技能文件找得到。
import { apply, name, inject } from '../lib/index.js'

const registered = []
const effects = []
const skills = []

const ctx = {
  logger: { warn: (m) => console.error('[warn]', m) },
  effect(fn, label) {
    effects.push(label)
    const disposer = fn()
    return typeof disposer === 'function' ? disposer : () => {}
  },
  tools: {
    register(tool) {
      registered.push(tool)
      return () => {}
    },
  },
  inject(_deps, cb) {
    cb({
      attachments: { saveImage: async (x) => ({ kind: 'image', name: x.name, bytes: x.data.length }) },
      webServer: { register: () => () => {} },
      effect: (fn) => fn(),
      skills: { register: (s) => { skills.push(s); return () => {} } },
    })
  },
}

// Point SUBS_PY at the interpreter that has the plugin's dependencies installed.
apply(ctx, {
  pythonPath: process.env.SUBS_PY ?? 'python',
  ...(process.env.SUBS_OCR_JP_MODEL ? { ocrJpModel: process.env.SUBS_OCR_JP_MODEL } : {}),
  ...(process.env.SUBS_OCR_JP_DICT ? { ocrJpDict: process.env.SUBS_OCR_JP_DICT } : {}),
})

console.log('plugin name:', name, '| inject:', inject.join(','))
console.log('tools:', registered.map((t) => t.name).join(', '))
for (const tool of registered) {
  const missing = []
  if (!tool.description) missing.push('description')
  if (!tool.parameters || tool.parameters.type !== 'object') missing.push('parameters')
  if (!tool.output?.schema) missing.push('output.schema')
  if (!tool.output?.render) missing.push('output.render')
  if (typeof tool.execute !== 'function') missing.push('execute')
  console.log(` ${tool.name}: ${missing.length ? 'MISSING ' + missing.join(',') : 'ok'} | params=${Object.keys(tool.parameters.properties).join(',')}`)
}
console.log('skills:', skills.map((s) => `${s.name} (${s.content.length} chars)`).join(', ') || 'none')
console.log('effects:', effects.length)
