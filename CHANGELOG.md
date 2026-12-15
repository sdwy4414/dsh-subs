# Changelog

## 0.1.12

Compatibility and small defects found while checking the plugin on DSH 0.3.0-rc.2.

- Remote panels work again. DSH 0.3 authenticates webserver routes and hands the admitted peer to the
  handler as a third argument; the plugin's eight routes only accepted loopback sockets, so a logged-in
  remote GUI got 403 from `/api/dsh-subs/*`. A request with an authenticated peer is now admitted in
  addition to loopback (0.2.x has no peer, so its loopback check is unchanged).
- `hardFontRatio` has one default again: 0.030. 0.1.11 shipped 0.034 in `config.js` / the server settings
  while `extras.py` and the panel fallback used 0.030, so the same burn came out at a different size
  depending on whether the option reached Python.
- Subtitle text containing `{` or `}` is escaped before it becomes an ASS dialogue line. Libass treats
  `{...}` as an override block, so a cue with braces was silently eaten when burned in.
- Checked under 0.3.0-rc.2: services `agents`, `sessionController`, `workspaceRegistry` and the
  `sessionController.create({workspaceId, agentPreset})` signature are unchanged; all 19 JS files pass
  `--check`; the Python regression stays at 66/66.

## 0.1.11

Hard-burned subtitles were unusable: on a 1920×1080 video the text came out around 90 px tall and, with
the bilingual track, two stacked lines covered the bottom fifth of the picture. Two separate mistakes.

- The size was being interpreted twice. `force_style` writes FontSize in ASS script coordinates, and the
  `subtitles` filter's script resolution is not the frame size, so `height × 0.041` (= 44) was scaled up
  again on the way to the picture. The burn now builds its own ASS file with `PlayResX/Y` set to the real
  frame, so a font size of 37 is 37 pixels.
- The size is chosen from the text, not only from the frame: `hardFontRatio` (default 0.034 of the height)
  is an upper bound, and the 95th-percentile line length is fitted into 88% of the width at
  `hardMaxLines` (2) lines. One runaway cue cannot shrink the whole film, and long lines wrap instead of
  running edge to edge. Margins are 6% left and right, 4.5% from the bottom, outline scales with the font.
- Bilingual is off by default for burns (`hardBilingual`): only the translation line goes into the picture.
  Burning source and translation stacked is what actually ate the screen space.
- Fixed a second bug found while verifying: `do_mux` ran the ffmpeg command twice in the hard branch —
  once with the generated `.ass`, then again after the `finally` block had deleted it, which surfaced as
  `Could not create a libass track when reading file`. The hard branch now returns after its single run.
- Panel: 硬字幕字号 (percent of the frame height, with the pixel size for 1080p next to it) and 硬字幕双语.
- Verified on 406695-1080p: 32 px (ratio 0.030) on one line, bottom margin 49 px — the same frame that
  previously carried two ~90 px lines over the picture.

## 0.1.10

Marketplace copy and a real usage tutorial. (0.1.9 on the registry is the same content: its first publish was held as a staged version and only released when 0.1.10 went out, so 0.1.10 is the one to install.) The store card and the detail page were carrying one sentence
each, and the only document behind them was a bare tool list — nothing told a new user where the panel is,
what to click first, or how to install a model into a directory of their choosing.

- `locale/zh.json` and `locale/en.json` now carry the full description the store shows: what it does, where
  to find the panel, the three steps of a first run, what has to be installed, and the limits (stylised
  vertical text, audio and on-screen text disagreeing, no telemetry, what stops when the plugin is off).
- `docs/DETAIL.md` is the single feature image the detail page expects, and the tool list moved to
  `docs/TOOLS.md`.
- `docs/preview.svg`: a 640×300 text-free illustration — video frame with the subtitle band highlighted, the
  three text sources, and the bilingual result — readable in light and dark themes, no fonts, no scripts.
- `README.zh.md`: install command, first-run walkthrough, model download with a directory of your choice,
  compute device behaviour with the exact log line it prints, a panel reference table, and the FAQ entries
  this week actually produced (`text exceeded 1800s`, prose replies from the session model, 480p downloads,
  model downloads stalling, resuming after an interruption). `README.md` links to it instead of repeating a
  short Chinese section, and points at `docs/TOOLS.md`.

## 0.1.8

Two things the plugin was leaving on the table: a machine with a usable GPU still decoded on the CPU, and
the speech models could only be installed into one hard-coded directory.

- `asrDevice` (default `auto`) picks the compute path per machine. `auto` uses CUDA with `float16` when
  CUDA is genuinely usable, and CPU `int8` otherwise — the same CPU path as before, reached after a
  ~50 ms probe. `cpu` and `cuda` force either side; a forced GPU that fails to load falls back to CPU
  inside `load_whisper` with the reason in the log, so a broken driver never costs a whole run.
- "Usable" is not "visible". `ctranslate2.get_cuda_device_count()` reported 1 on a GTX 970 with no
  `cublas64_12.dll`, and the first model load died with `Library cublas64_12.dll is not found`. The probe
  now also tries to load `cublas64_12.dll` and `cudnn64_9.dll` and checks the compute capability
  (`nvidia-smi --query-gpu=compute_cap`, 7.0+ for fp16/int8 kernels), and logs which check failed:
  `runtime device=cpu compute=int8 ... cuda=1(缺 cublas64_12.dll)`.
- `computeType` (default `auto`) exposes the precision directly: `float16`, `int8_float16`, `int8`,
  `float32`. `--device` / `--compute-type` reach the Python side through `buildArgs`; `cpu_threads`
  follows `threads` as before.
- `py/subs.py device` prints the resolved runtime without loading a model, so the capability of a machine
  is one command away.
- Models can be installed anywhere. `POST /api/dsh-subs/modelDownload` accepts `root`: the directory is
  created, write-tested, saved as `modelRoot`, and the download goes there; the panel gained a 模型目录
  field next to the existing one-click download, plus 「下载缺失的」 that installs every missing model into
  the chosen directory and 「重新下载」 per model row.
- `downloadModel` takes its target directory as an argument instead of reading `config.modelRoot`
  directly, which is what makes the per-request directory possible.
- Measured on this machine: `small` into a fresh directory — 463.7 MB, `model.bin` 483,546,902 bytes,
  no `.part` left behind.

## 0.1.7

Translation stops being a fixed 60-cue loop, and the recognition layer stops trusting whisper's own
segment boundaries. Both changes came out of the same 30-minute commentary video.

- Batches are planned by output token budget instead of a cue count (`planBatches`, default 6000,
  `translateBudgetTokens` in the panel). A 228-cue episode is one call instead of four, and neighbouring
  cues no longer lose each other's context at a batch edge.
- A refused or malformed batch is retried as two halves (`runBlockSafe`) down to 20 cues before it is
  reported as failed. Measured on the same episode: one 228-cue call was refused, 114 + 114 both
  succeeded.
- The assistant turn is anchored with a one-line prefill (`prefill`, on by default). A provider that
  rejects `assistant` messages turns the layer off for the rest of the job instead of retrying it.
- Standing instructions are injected into the translation system prompt from `$DSH_HOME/prompt-inject.md`
  (`operatorPrompt`), so a translation started from the panel carries the same stance as a fresh
  conversation. The built-in system prompt keeps only role, "text in, text out" and the output format.
- Every model call is recorded on the job: `{at, provider, model, ms, inChars, outChars, usage, error}`,
  last 20 kept, three shown on the card next to a permanent "翻译模型" line. Panel and tool runs are
  finally distinguishable.
- Translation runs in a visible session by default (`translateInSession`): a real session
  `字幕翻译 · <title>` is created from the `dsh-subs-translate` preset, driven through `followup`, and
  its events collected until the batch is answered. The direct path is still there and is what the
  plugin falls back to when the session service is unavailable.
- That session now lands in a registered workspace. `sessionController.create` was called without
  `workspaceId`, so the session took the host's default cwd — the profile directory, which is not a
  workspace — and a session outside every workspace never appears in the sidebar. The translation
  session is now attached to `config.sessionWorkspace` when set, otherwise to the plugin's output
  directory, registered as the 「字幕翻译」 workspace, and it is kept after the run (`sessionArchive`
  opts into archiving it). The task card shows the session id and its workspace so a session that
  still goes missing is identifiable in one look.
- The session path records the model it actually used: `llmCalls` read the session's agent selection
  instead of echoing `config.translateModel`, and single-cue retry blocks go through the session too
  instead of quietly falling back to a direct call.
- Cue boundaries follow words, not whisper's segments: `word_timestamps` plus `group_words` break at
  `。！？.!?…`, prefer `、，,;；：` when the character budget is hit, and never split a Latin word.
  The 977 episode went from 37 cues to 29, with cut points on sentence ends.
- Japanese no longer splits inside a word at the character limit — it backs off to the nearest comma.
- ASR decodes per VAD block (`asrMode=vad`, default): blocks of at most 25 s with 0.25 s of padding,
  timestamps restored from each block's offset. Whisper silently skipped whole 30 s windows in the old
  one-shot mode and lost 1012 s of dialogue; coverage went 51% → 59% at a cost of about 27% runtime.
- Repeated lines are dropped (`drop_repeats`): the same long sentence (≥12 characters) twice within 90 s.
  Chasing coverage had made whisper repeat a line it was unsure about, and a repeated line is worse than
  a missing one.
- Long swallowed passages are re-transcribed in place (`resplit_long_cues`): a cue longer than twice the
  cue limit with under two characters per second is decoded again with a 120 ms VAD threshold, budget
  300 s and at most eight windows, and spent windows are remembered in `asr.resplit.json`. One 110 s
  passage became 12 cues / 26 characters.
- OCR no longer splices the same line twice where burnt-in text and ASR overlap
  (`mark_cross_script_dup`): a Latin cue that came from gap-filling and overlaps an ASR cue by ≥0.6 s or
  abuts it within 0.35 s is removed, the removed cues are written to `<stem>.dup.srt`, and ASR cues are
  never deleted. `dupPolicy` switches it to `mark` or `off`.
- The OCR band is parsed in one place (`parse_band`): clamped to 0–1, swapped when reversed, dropped when
  narrower than 2%, `None` for non-numeric input. A bad band used to reach `ffmpeg -vf crop` and fail the
  whole job.
- OCR junk is filtered: pure digit runs and mixed strings with ≤3 letters plus digits and kana
  (`02a8r!ち。`, `1212131314141515`) are dropped instead of being translated.
- The watermark is stripped on the whole-video OCR path too, not only on gap filling, so `@GasprArt`
  never reaches a subtitle or the translator.
- Job keys carry a path hash: two videos with the same filename in different folders no longer share one
  task record and one state file.
- `fmt_ts` (Python) had the same millisecond overflow as `srt.js` — `00:00:01,1000` — fixed and pinned
  with five regression cases. `appendLog(srt, …)` resolved a different job key than the video path and
  wrote translation logs into an orphan file the panel could not see.
- `extras.py` honours `config.ffmpegPath`; a soft-subtitle mux maps `0:v:0`, `0:a?` and `1:0` separately
  instead of `-map 0 -map 1 -c:s mov_text`, which dragged the source's own subtitle track along.
- VAD coverage is measured against VAD speech time, not the whole file: a 977 run was reported as 11%
  coverage over 67 s of speech and triggered a 448 s no-VAD retry that found nothing.
- `resplit_long_cues` also runs when the long-cue heuristic fires; `parse_band` and the new thresholds all
  reach Python through `buildArgs`, which the 0.1.5 `--no-vad` bug showed is easy to forget.
- Download quality is negotiated instead of assumed. Bilibili returns a different format list per
  identity: on the same video a logged-in non-premium account is offered 852×480 while a guest is
  offered 1920×1080, so a cookie that "works" silently capped downloads at 480p. The fetcher now probes
  the selected height with the login and anonymously and uses whichever is higher, logging the decision
  (`登录态最高 480p、匿名 1080p，改用匿名下载`).
- `--cookies` gets a writable copy under `<outdir>\.tmp\cookies.txt`. yt-dlp rewrites the jar on exit,
  and the original path raised `PermissionError` after the download had already finished. The user's
  cookie file is no longer touched.
- A download reports what it actually got: `height` and `bestAvailable` come back with the result and
  the task card shows `1080p`, or `480p（该地址最高 480p，更高要大会员）` when the site is the limit.
- Long material no longer dies on a fixed wall-clock limit. Extraction used `config.timeoutMs` (1800 s)
  as a total deadline, which killed a 40-minute video at 22/53 with `text exceeded 1800s`; ASR needs over
  an hour for that much audio. Extraction now gets a 6-hour ceiling plus an idle watchdog: the child is
  killed only after 15 minutes with no output at all (`idleTimeoutMs`), which is the condition worth
  catching. Both numbers are panel settings now — the old error told you to raise `config.timeoutMs`
  while nothing in the UI could.
- Resuming is now the normal path for an interrupted extraction: the rerun logs `从第 86 块继续（共 155 块）`
  and reuses `asr.chunks.json` for the blocks already decoded.
- OpenCV reads frames through `np.fromfile` + `imdecode`. `cv2.imread` cannot open a non-ASCII path on
  Windows: every Chinese-titled video logged `imread_('…'): can't open/read file` and the hard-subtitle
  probe came back `0/0`, silently degrading the whole run to ASR-only.
- A session reply that is prose instead of the `序号<TAB>译文` table no longer fails the batch. After a few
  hundred translated cues the session model starts answering the task ("Deliver 601-650, consistent with
  previous", "Let me translate each cue…"), which used to split the block in half and eventually fail at
  20 cues. That block is now re-sent once through the direct call — no chat history, assistant prefill,
  hard format contract — and only a second malformed reply escalates to splitting.
- The output contract is the last line of every batch prompt (`只输出 N 行，第一行必须是 651，最后一行是 675`),
  where it reads as the thing to do next rather than as background.
- `scripts/regress.py`: 66 assertions in 0.4 s over timestamps, band parsing, VAD block maths, repeats,
  interjections and `keep_segment`.
- `scripts/audit.py`: measures missed speech against Silero VAD and classifies every gap by
  re-transcribing it — genuinely missing dialogue / non-speech / hallucinated repeat.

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
