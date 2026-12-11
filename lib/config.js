import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const HOME = homedir()
const MODEL_DIR = join(HOME, '.dsh', 'subs-models')

const DEFAULTS = {
  pythonPath: process.env.DSH_SUBS_PYTHON || null,
  ffmpegPath: null,
  modelRoot: join(HOME, '.dsh', 'whisper-models'),
  outDir: join(HOME, '.dsh', 'subs-output'),
  whisperModel: 'small',
  threads: 0,
  asrDevice: 'auto',
  computeType: 'auto',
  ocrJpModel: join(MODEL_DIR, 'japan_rec_crnn.onnx'),
  ocrJpDict: join(MODEL_DIR, 'japan_dict.txt'),
  defaultLangAsr: 'auto',
  defaultLangOcr: 'auto',
  ocrInterval: 1.0,
  ocrCrop: 0.30,
  ocrSuspectScore: 0.62,
  translateBatch: 24,
  translateBudgetTokens: 6000,
  autoTranslate: true,
  autoModel: true,
  vad: true,
  autoRetryVad: true,
  asrMinCoverage: 0.3,
  hardSubDetect: true,
  hardSubRatio: 0.6,
  hardSubFill: true,
  dupPolicy: 'drop',
  resplitLong: true,
  bandAuto: false,
  asrMode: 'vad',
  dropNonSpeech: true,
  noSpeechThreshold: 0.6,
  translateProvider: 'deepseek-official',
  translateConcurrency: 2,
  fontDir: join(process.env.WINDIR || 'C:\\Windows', 'Fonts'),
  translateModel: 'deepseek-flash',
  style: 'natural',
  context: 8,
  autoPolish: true,
  sceneCard: true,
  wordTimestamps: true,
  prefill: true,
  translateInSession: true,
  sessionPreset: 'dsh-subs-translate',
  sessionWorkspace: '',
  sessionArchive: false,
  sessionTimeoutMs: 240000,
  maxCue: 8,
  hardFontRatio: 0.034,
  hardMaxLines: 2,
  hardBilingual: false,
  chunk: 600,
  allowFetch: false,
  deliverDir: '',
  downloadDir: '',
  fsAccess: 'workspace',
  autoExtract: true,
  cookiesFile: '',
  proxy: '',
  maxHeight: 1080,
  allowLive: false,
  separate: false,
  ocrFallbackRatio: 0.15,
  priceInput: 0,
  priceOutput: 0,
  priceCurrency: 'CNY',
  glossary: '',
  timeoutMs: 1800000,
  idleTimeoutMs: 900000,
}

const NUMERIC = new Set(['threads', 'ocrInterval', 'ocrCrop', 'ocrSuspectScore', 'translateBatch', 'maxCue', 'chunk', 'timeoutMs', 'idleTimeoutMs', 'ocrFallbackRatio', 'priceInput', 'priceOutput', 'maxHeight', 'translateConcurrency', 'noSpeechThreshold', 'asrMinCoverage', 'hardSubRatio', 'translateBudgetTokens', 'sessionTimeoutMs', 'hardFontRatio', 'hardMaxLines'])
const BOOLEAN = new Set(['autoTranslate', 'allowFetch', 'allowLive', 'separate', 'autoExtract', 'autoModel', 'dropNonSpeech', 'vad', 'autoRetryVad', 'hardSubDetect', 'hardSubFill', 'resplitLong', 'bandAuto', 'autoPolish', 'sceneCard', 'wordTimestamps', 'prefill', 'translateInSession', 'sessionArchive', 'hardBilingual'])
const STRING = new Set(['pythonPath', 'ffmpegPath', 'modelRoot', 'outDir', 'whisperModel', 'ocrJpModel', 'ocrJpDict',
  'defaultLangAsr', 'defaultLangOcr', 'priceCurrency', 'glossary', 'cookiesFile', 'proxy', 'deliverDir', 'downloadDir', 'fsAccess',
  'translateProvider', 'translateModel', 'fontDir', 'dupPolicy', 'asrMode', 'sessionPreset', 'sessionWorkspace',
  'asrDevice', 'computeType'])

/**
 * Lenient config: unknown keys and wrong types only warn, so a typo never keeps
 * the profile from booting (same contract as dsh-audio-tools).
 */
export function normalizeConfig(raw, warn = () => {}) {
  const config = { ...DEFAULTS }
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (!(key in DEFAULTS)) {
        warn(`unknown config key "${key}" ignored`)
        continue
      }
      if (NUMERIC.has(key)) {
        const n = Number(value)
        if (Number.isFinite(n)) config[key] = n
        else warn(`config.${key} expects a number, got ${JSON.stringify(value)}`)
        continue
      }
      if (STRING.has(key)) {
        if (typeof value === 'string') config[key] = value.trim() || DEFAULTS[key]
        else if (value !== null) warn(`config.${key} expects a string, got ${typeof value}`)
        continue
      }
      if (BOOLEAN.has(key)) {
        config[key] = value === true || value === 'true' || value === 1
      }
    }
  }
  if (!config.pythonPath) {
    for (const guess of [join(HOME, 'miniconda3', 'python.exe'), 'py']) {
      if (guess === 'py' || existsSync(guess)) {
        config.pythonPath = guess
        break
      }
    }
  }
  return config
}

export { DEFAULTS }

