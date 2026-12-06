# Changelog

## 0.1.6

Making the plugin survivable on a machine that has never run it before. The previous versions assumed the
speech models were already on disk; on a fresh install the first video without an embedded track ended in
`LocalEntryNotFoundError: check your internet connection`, because huggingface.co resolves to a black
hole on many networks.

- Model status is now checkable from the panel: `GET /api/dsh-subs/models` reports every expected
  whisper model, whether it is complete, how many bytes it occupies and what is missing. Both layouts are
  recognised — a flat `<modelRoot>/<name>-ct2/` folder and the `models--Systran--faster-whisper-*` cache
  that faster-whisper creates itself.
- One-click model download from the panel (「环境体检」 → 下载), served from ModelScope. Measured: small
  464 MB downloads in about 30 s, progress polled every 2.5 s and shown as a percentage. The official
  huggingface.co endpoint is not used at all — it is DNS-hijacked on the networks this was built for, and
  hf-mirror throttles after a few gigabytes.
- Missing models degrade instead of failing: `do_asr` returns `skipped / model-missing` with a Chinese
  hint before touching the network, and `do_text` keeps going with OCR. A video that already carries a
  subtitle track or burnt-in text still produces subtitles with no whisper model installed.
- Errors are translated for humans: `LocalEntryNotFoundError`, connect timeouts, missing model files and
  undecodable video each get a sentence that says what to do. The original exception name is kept in
  `errorKind` for debugging.
- Hard-burned subtitles scale with the frame height (`FontSize = height × 0.041`, `MarginV = height ×
  0.055`) instead of a fixed 22 that looked tiny on 4K and enormous on a 1080×2400 phone recording.
  `probe` now returns width and height so this is possible.

## 0.1.5

Recognition strategy, tuned against three real videos: Japanese 8 min, English 11 min, Bilibili 29 min.

- Language-aware model choice: the first 60 s are probed, then ja → medium, en/zh → small, anything
  else → medium. A model that is not on disk falls back to whatever is available instead of blocking
  on a download; a locally unpacked `<modelRoot>/medium-ct2` is accepted as a model path.
- Hard-subtitle probe: eight frames of the subtitle band are OCR'd, the corner watermark is ignored,
  and the hit ratio decides the path — ≥60% goes through OCR only (audio never touched), 20–60% runs
  ASR first and refills the gaps from the burnt-in text, <20% runs ASR only.
- Gap refill removes watermark-only cues and fragments shorter than 1.2 s, so a watermark never turns
  into a translated line and one sentence is not translated twice.
- Sparse material is no longer a failure: five lines of dialogue in a ten-minute screen recording are
  delivered, instead of being rejected by the coverage gate. The gate now treats "enough cues" as
  sufficient on its own.
- Speech-activity probe before any VAD retry: when fewer than 25% of audio frames carry sound the video
  is treated as sparse and the expensive no-VAD pass is skipped.
- No-VAD retry is automatic: coverage below 30% reruns without VAD, keeps the first result as
  `*.vad-backup.srt`, and only adopts the retry when it gains more than two points of coverage.
- Non-speech filtering: segments the model marks as silence are dropped, and pure interjections
  (うぅん / はぁ / ahh / hmm …) are dropped via a language-specific table with a length-graded
  duration limit, so breathing never becomes a subtitle line.
- Subtitle timing: adjacent cues keep an 80 ms gap, and no single cue runs longer than 6 s.
- `--no-vad`, the coverage thresholds and the filter switches now actually reach the Python side;
  before this they were parsed only by the panel and every run used the built-in defaults.
- The deliver folder keeps videos and subtitles apart (`字幕\`), so a player cannot auto-load a sidecar
  subtitle on top of a burned-in one.
- The queue accepts a folder (expanding every video inside it) and rejects unreachable paths before
  queueing, instead of creating a task that is bound to fail.
- Dropping a file on the panel resolves it by name — the renderer cannot read absolute paths — and a
  dropped folder name resolves to the folder that actually contains videos.
- Job cards delete properly again: bare filenames map to their job key, and `listJobs` ignores
  `config.json` / `queue.json`.

## 0.1.4

Field fixes from a full 28-minute Bilibili run (download → 645 cues → translate → mux).

- Long video titles no longer break extraction: `safe_name()` truncates the stem to 48 characters
  with a short hash, and both the output directory and `<video>.srt` use it. An 80-character title
  pushed the `subs_` directory past the Windows 260-character limit and every candidate failed.
- A zero-cue extraction is reported as a failure with a readable reason instead of "done" with an
  empty srt; an .srt with no cues now returns from translation immediately.
- Concurrent translation no longer aborts on missed cues: after the block queue drains, the cues
  the model skipped get up to four retry rounds (a 645-cue job used to stop at 635/645).
- `translateError` is cleared once a retry succeeds, instead of leaving the old red line on the card.
- State writes are serialized behind one promise chain and replaced atomically, with a unique temp
  name plus EPERM/EBUSY retry: the 2 s panel poll, the queue worker and translation batches used to
  splice two JSON payloads into the same job file, and the panel then showed "no subtitles yet"
  for a job that existed.
- `listJobs` ignores `config.json` and `queue.json`; they were rendered as two empty task cards on
  every refresh.
- Every subtitle is named after the video (`<video>.srt`, `<video>.zh.srt`) whether it came from an
  embedded track, ASR or OCR, and the log file follows the video name instead of all jobs sharing
  `asr.log`.
- Panel progress prints as `mm:ss` instead of raw seconds, and an over-long error is truncated.

## 0.1.3

Font subtitles become a first-class feature instead of an agent-only step.

Translation inside the plugin:
- 一键翻译: one panel click translates the whole .srt in the Host through `ctx.llm` (same provider and
  credentials as the conversation). Batches, context window, wording style and glossary match `subtitle_job`,
  and both share the same `<name>.srt.job.json` checkpoint, so a panel run and an agent run can hand off to
  each other.
- Auto start after extraction (`autoTranslate`, default on); the panel toggle turns it off.
- 重新翻译 (`force`) rewrites the whole file in the current target language and style, behind a confirm dialog.
- `translateConcurrency` (default 2, range 1–4): block queue plus a worker pool, with one serialized write chain
  so concurrent batches cannot truncate the job file.
- Pause now reaches translation: every batch boundary checks `PAUSE`, saves, and returns to `paused`.
- Verify result and translationese statistics are rendered on the task card instead of sitting in the state JSON.
- 看译文: bilingual preview, 20 cues a page with paging.
- 自动起草术语表: samples 160 source cues, asks the model for `原文=译文` drafts, fills the glossary box.
- Hard subtitles: `mux --hard` with `fontDir` (defaults to the Windows font folder).

Delivery:
- The translated file lands in `deliverDir` named after the video (`a.zh.srt`), so several jobs no longer
  overwrite one shared `asr.zh.srt`. Soft/hard export copies both the source and the translated srt next to the
  video.
- Muxing prefers the bilingual file; before this it fed the original srt to ffmpeg and burned English into the
  picture.
- Fixed a scope bug (`name2` was declared inside the soft/hard branch and used outside it) that returned 500
  after a successful mux, and gave the fallback path a video-based output name.

Batch queue:
- `queueAdd` / `queueList` / `queueRemove` / `queueClear`, persisted to `subs-state\queue.json`, running
  extraction → translation → soft mux → delivery one video at a time.
- `running` items are requeued when the plugin reloads; `startExtract` clears a stale `running` entry after
  180 s without a state update, which is what a reload used to leave behind.

Robustness:
- Subtitle fingerprint plus target-language check: re-extracting or switching the target language invalidates the
  old translations instead of pairing them with a shifted timeline or writing Chinese into `.en.srt`.
- `subtitle_job` refuses to run while the panel is translating, so the two writers cannot interleave.
- Translation parsing accepts `12. 译文` and `12、译文` as well as `12<TAB>译文`.

Panel:
- Settings splitted into four collapsible groups: 常用 / 翻译 / 识别微调 / 文件与输出, with B 站直取, 可选能力 and
  环境体检 collapsing on their own; only 常用 starts open.
- Doctor results are cached for 30 s, so the 2 s state poll no longer writes a probe file to disk every tick.
- New controls: 自动翻译, 翻译并发, 转写分块, 硬字幕字体目录; new task-card buttons: 重新翻译, 压成硬字幕, 看译文.

## 0.1.2

Published. Everything below ships in this version:

- Downloads and finished videos move into `deliverDir`; new `fsAccess` switch chooses between
  generate-then-move (default) and writing straight into the target with automatic fallback.
- Download and temp directories self-heal: plugin `downloads/` → cwd → `~/Downloads/dsh-subs`, with
  `TEMP`/`TMP`/`TMPDIR` pointed at the writable one so yt-dlp stops failing with "No usable temporary directory".
- `video_fetch` / the panel's link box start extraction automatically when the download has no subtitle track;
  task cards get an explicit 取字幕 button, and 已下载，待取字 is no longer hidden behind 上次没跑完.
- The video field is a drop zone: drag from Explorer or click 浏览…, typing still works.
- Runner: one spawn path; automatic retry through the real interpreter when a Microsoft Store venv launcher
  fails with "Unable to create process"; export errors returned instead of a bare `{ok:false}`.
- Fixed the tool/runner return-shape regression that had broken `video_probe`, `video_text`, `video_fetch` and
  `subtitle_export`, and removed a duplicated download handler.
