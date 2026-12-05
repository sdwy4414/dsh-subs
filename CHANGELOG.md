# Changelog

## 0.1.7

- The video field is a drop zone: drag a file from Explorer (the desktop shell hands over its absolute path), or
  click 浏览… to pick one. Typing a path still works.
- After a link download finishes, extraction starts on its own when the video has no subtitle track
  (`autoExtract`, default on); task cards also get an explicit 取字幕 button.
- Status wording no longer hides 已下载，待取字 behind 上次没跑完.

## 0.1.6

- Fixed every tool that still expected the old runner shape (`{ result }`): probe, text, fetch and export were
  returning `undefined` after the spawn consolidation.
- Removed a duplicated `fetch` action handler and the now-unused `readdir`/`MUTABLE` imports.
- Verified end to end: all six tools, all `/api/dsh-subs/*` routes, the panel's extract action, and the
  disabled-download guard.

## 0.1.5

- Retry through the real interpreter when a Microsoft Store venv launcher fails with
  "Unable to create process": same packages, `PYTHONPATH` pointed at the venv's site-packages.
- `fsAccess` now actually switches the write strategy (`direct` flag was out of scope) and falls back to
  generate-then-move when the system refuses a direct write.
- Export errors are returned instead of a bare `{ok:false}`.

## 0.1.4

- New `fsAccess` setting (`workspace` | `any`), selectable in the panel. `workspace` writes inside the workspace
  and moves the result into the chosen folder; `any` writes straight into the target and falls back to the move
  when the system refuses.

## 0.1.3

- Downloads and finished videos are moved into `deliverDir` by the host process (the sandboxed child cannot write
  outside the workspace).
- Fixed a scope bug (`dir2`) and a duplicated handler: the panel's `link` action now performs the same move as
  `fetch`.

## 0.1.2

Everything below lands in one release:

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
