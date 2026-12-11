import { createWriteStream } from 'node:fs'
import { mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * 模型清单。所有模型统一落在 `<modelRoot>/<name>-ct2/` 这种扁平目录里：
 * faster-whisper 可以直接按目录路径加载，比 HuggingFace 的 blobs/snapshots 布局好维护，
 * 也不依赖符号链接（Windows 上默认没有权限）。
 */
export const MODELS = {
  small: {
    id: 'small',
    label: '语音模型 small',
    note: '英语、中文够用，464 MB',
    repo: 'Systran/faster-whisper-small',
    dir: 'small-ct2',
    files: ['config.json', 'tokenizer.json', 'vocabulary.txt', 'model.bin'],
  },
  medium: {
    id: 'medium',
    label: '语音模型 medium',
    note: '日语必须用它，1.46 GB',
    repo: 'Systran/faster-whisper-medium',
    dir: 'medium-ct2',
    files: ['config.json', 'tokenizer.json', 'vocabulary.txt', 'model.bin'],
  },
}

const MIRROR = 'https://www.modelscope.cn/api/v1/models'

function fileUrl(repo, file) {
  return `${MIRROR}/${repo}/repo?Revision=master&FilePath=${encodeURIComponent(file)}`
}

async function sizeOf(path) {
  try {
    const s = await stat(path)
    return s.size
  } catch {
    return 0
  }
}

/** 一个模型的本地状态：`<name>-ct2` 或 HuggingFace 缓存布局，任一完整即算就绪。 */
export async function modelState(config, id) {
  const model = MODELS[id]
  if (!model) return null
  const root = config.modelRoot ?? ''
  if (!root) return { ...model, present: false, ready: 0, detail: 'modelRoot 未配置' }
  const dir = join(root, model.dir)
  let ready = 0
  let bytes = 0
  const missing = []
  for (const file of model.files) {
    const size = await sizeOf(join(dir, file))
    // model.bin 小于 1 MB 说明是下了一半的残件
    const ok = file === 'model.bin' ? size > 1024 * 1024 : size > 0
    if (ok) ready += 1
    else missing.push(file)
    bytes += size
  }
  if (ready === model.files.length) {
    return { ...model, path: dir, present: true, ready, total: model.files.length, bytes, missing, detail: dir }
  }
  // 老用户可能已经用 faster-whisper 自己下过，布局是 blobs/snapshots
  const hf = join(root, `models--Systran--faster-whisper-${id}`)
  let hfBlob = ''
  try {
    const entries = await readdir(hf, { recursive: true })
    for (const entry of entries) {
      if (String(entry).endsWith('model.bin')) {
        hfBlob = join(hf, String(entry))
        break
      }
    }
  } catch {
    hfBlob = ''
  }
  const hfSize = hfBlob ? await sizeOf(hfBlob) : 0
  if (hfSize > 1024 * 1024) {
    return {
      ...model, path: hf, present: true, ready: model.files.length,
      total: model.files.length, bytes: hfSize, missing: [], detail: hf,
    }
  }
  return {
    ...model,
    path: dir,
    present: false,
    ready,
    total: model.files.length,
    bytes,
    missing,
    detail: ready === model.files.length ? dir : `${dir}（缺 ${missing.join(', ')}）`,
  }
}

export async function listModels(config) {
  const out = []
  for (const id of Object.keys(MODELS)) out.push(await modelState(config, id))
  return out
}

const ACTIVE = new Map()

export function downloadStatus(id) {
  return ACTIVE.get(id) ?? null
}

/**
 * 从 ModelScope 拉模型文件。官方源在国内被 DNS 劫持（解析到 Facebook 的地址），
 * hf-mirror 会限流，只有 ModelScope 实测稳定。
 */
export async function downloadModel(config, id, { force = false, root } = {}) {
  const model = MODELS[id]
  if (!model) throw new Error(`没有这个模型：${id}`)
  const existing = ACTIVE.get(id)
  if (existing?.running) return existing
  // 面板可以临时指定目标目录（选好之后调用方会把它存成 modelRoot）
  const target = String(root ?? config.modelRoot ?? '').trim()
  if (!target) throw new Error('modelRoot 未配置，无法存放模型')
  const dir = join(target, model.dir)
  await mkdir(dir, { recursive: true })
  const state = { id, running: true, doneBytes: 0, totalBytes: 0, file: '', error: null, startedAt: Date.now() }
  ACTIVE.set(id, state)

  const run = async () => {
    for (const file of model.files) {
      const dest = join(dir, file)
      const already = await sizeOf(dest)
      if (!force && file !== 'model.bin' && already > 0) continue
      if (!force && file === 'model.bin' && already > 1024 * 1024) continue
      state.file = file
      const res = await fetch(fileUrl(model.repo, file))
      if (!res.ok || !res.body) throw new Error(`下载 ${file} 失败：HTTP ${res.status}`)
      const total = Number(res.headers.get('content-length') ?? 0)
      state.totalBytes = Math.max(state.totalBytes, state.doneBytes + total)
      const tmp = `${dest}.part`
      const sink = createWriteStream(tmp)
      let written = 0
      try {
        for await (const chunk of res.body) {
          sink.write(chunk)
          written += chunk.length
          state.doneBytes += chunk.length
        }
      } finally {
        await new Promise((resolve) => sink.end(resolve))
      }
      if (total > 0 && written < total * 0.99) {
        await unlink(tmp).catch(() => {})
        throw new Error(`${file} 下载不完整（${written}/${total} 字节）`)
      }
      await unlink(dest).catch(() => {})
      const { rename } = await import('node:fs/promises')
      await rename(tmp, dest)
    }
    state.running = false
    state.file = ''
    state.finishedAt = Date.now()
  }

  run().catch((error) => {
    state.running = false
    state.error = error.message
  })
  return state
}
