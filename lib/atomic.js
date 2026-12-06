/**
 * 原子写文件：先写唯一临时名再 rename 覆盖。
 *
 * Windows 上并发替换同一个文件会偶发 EPERM/EBUSY——rename 的瞬间目标被另一个
 * 写入或索引服务占用。这里退避重试几轮，全部失败才抛出，并把临时文件清掉，
 * 免得工作目录里堆一堆 .tmp。
 */
import { rename, unlink, writeFile } from 'node:fs/promises'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOENT'])

export async function atomicWriteFile(path, text, { retries = 8 } = {}) {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  await writeFile(tmp, text, 'utf8')
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      await rename(tmp, path)
      return path
    } catch (error) {
      if (!RETRY_CODES.has(error.code) || attempt === retries - 1) {
        await unlink(tmp).catch(() => {})
        throw error
      }
      await sleep(10 * (attempt + 1))
    }
  }
  return path
}
