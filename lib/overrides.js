import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { stateDir } from './state.js'

const FILE = () => join(stateDir(), 'config.json')

export const MUTABLE = ['source', 'lang', 'interval', 'crop', 'band', 'batch', 'model', 'target', 'maxCue',
  'glossary', 'priceInput', 'priceOutput', 'allowFetch', 'allowLive', 'separate',
  'cookiesFile', 'cookiesBrowser', 'maxHeight', 'deliverDir', 'downloadDir', 'style', 'context', 'fsAccess',
  'autoTranslate', 'chunk', 'translateConcurrency', 'fontDir', 'vad', 'dupPolicy', 'resplitLong', 'bandAuto', 'asrMode',
  'translateBudgetTokens', 'autoPolish', 'sceneCard', 'wordTimestamps', 'prefill', 'translateInSession', 'sessionPreset',
  'sessionWorkspace', 'sessionArchive', 'timeoutMs', 'idleTimeoutMs', 'asrDevice', 'computeType', 'modelRoot']

/** Values the sidebar panel saved; tools let them override the profile config. */
export async function loadOverrides() {
  try {
    return JSON.parse(await readFile(FILE(), 'utf8'))
  } catch {
    return {}
  }
}

export async function saveOverrides(patch) {
  const current = await loadOverrides()
  const next = { ...current }
  for (const key of MUTABLE) {
    if (patch[key] !== undefined) next[key] = patch[key]
  }
  await mkdir(stateDir(), { recursive: true })
  await writeFile(FILE(), JSON.stringify(next, null, 1), 'utf8')
  return next
}
