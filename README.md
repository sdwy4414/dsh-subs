# dsh-subs

Video subtitles as text, never as pixels — a [DeepSeek Harness](https://github.com/deepseek-ai) plugin that turns a
local video (or a Bilibili link) into a subtitle file, translates it, and puts it back into the video.

Everything heavy runs on your machine: ffmpeg for demuxing, faster-whisper for speech, rapidocr for burned-in text.
Only **text** (or one subtitle-strip image) ever reaches the model, which is what makes a 50-minute video cost about
7k tokens instead of 50k.

[中文说明](README.zh.md) · [Changelog](CHANGELOG.md) · [Tools and limits](docs/TOOLS.md)

## Why

| Approach | Local time | What reaches the model |
|---|---|---|
| Feed 120 frames to the model | 0 | ≈ 50,000 tokens |
| Extract an embedded subtitle track | ≈ 1 s | 27 cues ≈ 700 tokens |
| Transcribe the audio track (2 min) | ≈ 28 s | same |
| OCR burned-in subtitles (120 frames) | ≈ 69 s | ≈ 340 tokens |

## Tools

| Tool | What it does |
|---|---|
| `video_probe` | duration, resolution, whether there is a text subtitle track / audio, and which path is cheapest |
| `video_text` | get text: `auto` / `embedded` / `asr` / `ocr` / `strip`; writes an `.srt` or a strip image |
| `subtitle_job` | batched translation with an on-disk job (`<name>.srt.job.json`), resumable across conversations |
| `subtitle_verify` | hard checks: cue count, timing drift, empty/untranslated cues, reading speed, kana residue, glossary |
| `subtitle_export` | convert SRT/VTT/ASS, shift the timeline, merge several files, mux back into the video (soft or burned) |
| `video_fetch` | download with yt-dlp (Bilibili tuned); off by default, see `allowFetch` |

A sidebar panel ships with the plugin: pick a source, see progress, watch the log, run the health check, and set the
output folder for finished videos.

## Install

```powershell
# from a local checkout
& $dsh plugin --profile <profile> add "<path-to-this-directory>"
```

Or in the GUI: **Plugins → Add plugin** and pick the directory. Restart the app afterwards (tray included).

### Runtime dependencies

Python 3.10–3.12 with:

```powershell
<python> -m pip install faster-whisper ctranslate2 onnxruntime rapidocr-onnxruntime opencv-python av numpy imageio-ffmpeg
<python> -m pip install yt-dlp        # only for video_fetch
<python> -m pip install soundcard     # only for live subtitles
<python> -m pip install demucs        # only for vocal separation (heavy: pulls torch)
```

Then point the plugin at that interpreter:

```yaml
- id: dsh-subs
  config:
    pythonPath: '<python>'
```

Optional: the Japanese OCR head uses `japan_rec_crnn.onnx` + `japan_dict.txt` in `~/.dsh/subs-models/`
(configure `ocrJpModel` / `ocrJpDict` if they live elsewhere). Chinese and English need nothing extra.

## Configuration

Everything is optional; a wrong key only warns.

| Key | Default | Meaning |
|---|---|---|
| `pythonPath` | `$DSH_SUBS_PYTHON` or `python` | interpreter that has the dependencies |
| `ffmpegPath` | imageio-ffmpeg's bundled binary | use your own ffmpeg |
| `modelRoot` | `~/.dsh/whisper-models` | faster-whisper download root |
| `whisperModel` | `small` | `tiny`/`base`/`small`/`medium`/`large-v3`, or a local CT2 folder |
| `autoModel` | `true` | pick the model by detected language: ja → medium, en/zh → small, else medium |
| `vad` | `true` | speech-activity filter; disable for singing or pure music |
| `autoRetryVad` | `true` | rerun without VAD when coverage comes out low |
| `asrMinCoverage` | `0.30` | coverage below this triggers the no-VAD rerun |
| `hardSubDetect` | `true` | probe whether the picture already carries burnt-in subtitles |
| `hardSubRatio` | `0.60` | hit ratio at which the whole video goes OCR-only |
| `hardSubFill` | `true` | refill ASR gaps from the burnt-in text (20–60% band) |
| `dropNonSpeech` | `true` | drop segments marked as silence and pure interjections |
| `noSpeechThreshold` | `0.60` | `no_speech_prob` above this is discarded |
| `threads` | 0 | 0 = auto |
| `ocrJpModel`, `ocrJpDict` | `~/.dsh/subs-models/…` | Japanese OCR head |
| `defaultLangAsr`, `defaultLangOcr` | `auto` | recognition language |
| `ocrInterval`, `ocrCrop` | `1.0`, `0.30` | OCR sampling and band height |
| `ocrSuspectScore`, `ocrFallbackRatio` | `0.62`, `0.15` | mark/fallback thresholds |
| `maxCue` | `8` | split cues longer than this |
| `chunk` | `600` | ASR chunk size in seconds (pause boundary) |
| `translateBatch` | `60` | cues per translation batch |
| `autoTranslate` | `true` | start translating as soon as extraction writes an .srt |
| `translateConcurrency` | `2` | translation batches in flight (1–4) |
| `translateProvider`, `translateModel` | `deepseek-official`, `deepseek-flash` | route used by the panel's 一键翻译 |
| `fontDir` | Windows font folder | fonts for hard-burned subtitles |
| `deliverDir` | empty | where finished videos go; empty = beside the subtitle |
| `glossary` | empty | `source=target` lines kept consistent across batches |
| `priceInput`, `priceOutput` | 0 | currency per million tokens, for cost estimates only |
| `allowFetch`, `allowLive`, `separate` | false | network download / live captions / vocal separation |
| `cookiesFile`, `cookiesBrowser`, `maxHeight` | empty, empty, 1080 | Bilibili login and download height |
| `timeoutMs` | 1800000 | per-call timeout |

## Panel

The sidebar panel can finish a video without talking to the agent:

- **一键翻译** translates the whole .srt in the Host through DSH's own model service (`ctx.llm`), so it uses the
  same provider and credentials as the conversation. It shares the `<name>.srt.job.json` checkpoint with
  `subtitle_job`, so a panel run and an agent run can hand off to each other in either direction.
- **重新翻译** rewrites the file in the current target language and wording style; **校验译文** runs the same hard
  checks as `subtitle_verify`, and the verdict plus translationese statistics are shown on the task card.
- **看译文** shows a bilingual preview 20 cues at a time; **自动起草术语表** samples the source and proposes
  `source=target` lines for the glossary box.
- **压成软字幕** / **压成硬字幕** mux the bilingual subtitle into the video; the translated srt and the source srt
  are copied next to the video, named after it (`a.srt`, `a.zh.srt`, `a.zh-soft.mp4`).
- **批量队列** takes several paths, one per line, and runs extraction → translation → soft mux → delivery one
  video at a time, persisting the queue in `subs-state/queue.json`.

Settings are grouped into 常用 / 翻译 / 识别微调 / 文件与输出; only 常用 is open at first.

## Bilibili

1. Flip **允许联网下载** in the panel (or set `allowFetch: true`).
2. Paste a link (`BV…` or `b23.tv/…`) and press **下载**.
3. If the video has a CC subtitle track, it is used as-is. Otherwise continue with `video_text source=asr`.
4. Translate with `subtitle_job`, then **压成软字幕** / `subtitle_export action=mux`.

720p needs no login. 1080p, season content and member-only videos need cookies: either pick your browser in
**cookie 来源** (close the browser first, or yt-dlp cannot copy its cookie database) or export a `cookies.txt`.

yt-dlp is free and open source; the plugin calls it, never bundles or pays for it.

## Known limits

- Stylised, vertical or heavily outlined text: OCR will misread. Use `source=strip` and read the strip image instead.
- Mixed scripts in one band (Chinese subtitle over Japanese karaoke) get concatenated; narrow `crop` or run twice.
- Music and singing need `vad: false`, otherwise the speech detector drops everything.
- `subtitle_verify` checks structure, not wording quality.

## Development

```powershell
node --check lib/client.js
node test/apply.mjs                                    # fake context, registers all tools
$env:SUBS_PY="<python>"; node test/smoke.mjs "<video>"  # probe → text → job → verify
```

## License

MIT.

---

## 中文说明

中文的安装步骤、第一次使用、模型下载与目录选择、算力设置、面板说明和常见问题都在 [README.zh.md](README.zh.md)。
