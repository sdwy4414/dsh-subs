import { runSubs } from '../runner.js'

export function createProbeTool(config) {
  return {
    name: 'video_probe',
    description:
      'Read a video file\'s streams before paying for any extraction: duration, resolution, whether it already '
      + 'carries a text subtitle track, whether it has audio. The answer decides the cheapest path — an embedded '
      + 'track costs one second, speech costs a transcription, burned-in text costs OCR.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the video file.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          duration: { type: 'number' },
          hasTextSub: { type: 'boolean' },
          hasAudio: { type: 'boolean' },
          hasVideo: { type: 'boolean' },
          suggestedSource: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          `${value.path}`,
          `duration ${value.duration}s · ${value.resolution ?? 'no video'} · `
          + `text-subtitle ${value.hasTextSub ? 'yes' : 'no'} · audio ${value.hasAudio ? 'yes' : 'no'}`,
          `cheapest path: ${value.suggestedSource}`,
        ].join('\n'),
      }],
    },
    timeoutMs: 120000,
    async execute(args, exec) {
      const path = String(args?.path ?? '').trim()
      if (!path) throw new Error('video_probe: path is required')
      const { result } = await runSubs(config, ['probe', path], { signal: exec?.signal, timeoutMs: 120000 })
      const info = result.probe
      const video = info.streams.find((s) => s.type === 'video')
      return {
        path,
        duration: info.duration,
        resolution: video?.size ?? null,
        hasTextSub: info.hasTextSub,
        hasAudio: info.hasAudio,
        hasVideo: info.hasVideo,
        streams: info.streams,
        suggestedSource: info.hasTextSub ? 'embedded' : info.hasAudio ? 'asr' : 'ocr',
      }
    },
  }
}
