import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeConfig } from './config.js'
import { createProbeTool } from './tools/probe.js'
import { createTextTool } from './tools/text.js'
import { createJobTool } from './tools/job.js'
import { createVerifyTool } from './tools/verify.js'
import { createExportTool } from './tools/export.js'
import { createFetchTool } from './tools/fetch.js'
import { createStateRoutes } from './server.js'
import { createSessionBridge } from './session.js'
import { listJobs, readJob, readLog, updateJob } from './state.js'
import { bilingualPathFor, nextBatch, progress, loadJob } from './srt.js'

export const name = 'dsh-subs'

/** The tool registry is the one service this plugin cannot work without. */
export const inject = ['tools', 'llm', 'webServer', 'attachments', 'sessionController', 'agents', 'workspaceRegistry']

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

function warnWith(ctx) {
  return (message) => {
    const logger = ctx?.logger
    if (typeof logger?.warn === 'function') logger.warn(`[dsh-subs] ${message}`)
    else console.warn(`[dsh-subs] ${message}`)
  }
}

/**
 * dsh-subs — video subtitles as text, never as pixels.
 *
 *   video_probe       which sources this file actually has
 *   video_text        embedded track / ASR / burned-in OCR -> .srt, or a subtitle-strip image
 *   subtitle_job      batched translation with an on-disk, resumable job
 *   subtitle_verify   hard checks on the translated file
 *
 * All heavy work runs in py/subs.py (ffmpeg + faster-whisper + rapidocr); only
 * text and one optional image ever reach the model.
 */
export function apply(ctx, rawConfig) {
  const warn = warnWith(ctx)
  const config = normalizeConfig(rawConfig, { warn })
  const state = { attachments: null, llm: null }

  // 会话化翻译：把翻译批次交给真实 DSH 会话，侧边栏就能看见这条翻译用的模型。
  // 这三个服务都用 ctx.inject 可选地取——cordis 里只有注入过的名字才在 ctx 上可见，
  // 直接 ctx.get('sessionController') 拿不到任何东西（实测全 null）。
  const svcBag = { sessionController: null, agents: null, workspaceRegistry: null, llm: null }
  for (const name of Object.keys(svcBag)) {
    if (typeof ctx.inject !== 'function') continue
    ctx.inject([name], (c) => {
      svcBag[name] = c[name] ?? null
      c.effect(() => () => { svcBag[name] = null })
    })
  }
  let sessionBridge = null
  try {
    sessionBridge = createSessionBridge(ctx, { warn, getServices: () => svcBag })
  } catch (error) {
    warn(`会话桥创建失败，翻译将走直连：${error.message}`)
  }

  // 一键翻译走 DSH 自己的模型服务，和会话用同一套 provider 与凭据。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['llm'], (llmCtx) => {
      state.llm = llmCtx.llm
      llmCtx.effect(() => () => { state.llm = null })
    })
  }

  // Images reach the conversation through the attachments service. It is optional:
  // without it the strip tool still returns the file path and the timecodes.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['attachments'], (attachmentsCtx) => {
      state.attachments = attachmentsCtx.attachments
      attachmentsCtx.effect(() => () => { state.attachments = null })
    })
  }

  const tools = [
    createProbeTool(config),
    createTextTool(config, state),
    createJobTool(config),
    createVerifyTool(config),
    createExportTool(config),
    createFetchTool(config),
  ]
  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool), `dsh-subs: ${tool.name}`)
  }

  // The sidebar panel reads live state over these routes. Optional service: a
  // profile without a web server still gets every tool.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      for (const route of createStateRoutes(config, {
        getLlm: () => state.llm,
        sessionBridge: () => sessionBridge,
      })) {
        webCtx.effect(() => webCtx.webServer.register(route), `dsh-subs: ${route.path}`)
      }
    })
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['skills'], (skillCtx) => {
      try {
        const skillDir = join(pluginRoot, 'skills', 'dsh-subs')
        const content = readFileSync(join(skillDir, 'SKILL.md'), 'utf8')
        skillCtx.effect(() => skillCtx.skills.register({
          name: 'dsh-subs',
          description: 'Read a local video into subtitles (embedded track, speech, or burned-in OCR) and translate them into a bilingual SRT.',
          whenToUse: 'Use when the user hands over a video file and wants its subtitles, a transcript, or a translation — '
            + 'especially when the subtitles are burned into the picture. Keeps the video off the context: only text '
            + '(or one subtitle-strip image) reaches the model.',
          content,
          resourceBase: { kind: 'directory', path: skillDir },
          source: 'bundled',
        }), 'dsh-subs: skill')
      } catch (error) {
        warn(`skill registration skipped: ${error.message}`)
      }
    })
  }
}

export default { name, inject, apply }
