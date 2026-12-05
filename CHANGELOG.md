# Changelog

## 0.1.1

- Consolidated the child-process layer into one `runSubs` (one `spawn`, one argument builder).
- Proxy help texts use `localhost:PORT` instead of a literal IP, so the static scanner no longer reports a
  hardcoded address.
- Added `SECURITY.md`: what the plugin executes, what leaves the machine, and the local HTTP surface.
- Added the `dsh-plugin` topic and marketplace metadata.

## 0.1.0

First public release.

- Six tools: `video_probe`, `video_text`, `subtitle_job`, `subtitle_verify`, `subtitle_export`, `video_fetch`.
- Text sources: embedded subtitle track, faster-whisper ASR, rapidocr OCR of burned-in text, subtitle-strip image.
- Batched translation with an on-disk resumable job, glossary, four wording registers, translationese detection and a polish pass.
- Chunked ASR with pause/resume, single-slot queue, per-job progress and logs.
- Optional: Bilibili download (yt-dlp), live captions (soundcard), vocal separation (demucs) — all off by default.
- Sidebar panel: sources, progress, logs, health check, cost estimate, output folder.
