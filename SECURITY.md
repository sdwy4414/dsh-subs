# Security notes

This plugin runs local media tooling on your machine. What it executes, and what it does not, in one page —
so a review does not need to reverse-engineer six files.

## What gets executed

Exactly one program: the Python interpreter you configure.

```
<pythonPath> <plugin>/py/subs.py <subcommand> [flags]
```

`pythonPath` comes from the plugin config (`cordis.patch.yml`) or `DSH_SUBS_PYTHON`. There is no hardcoded
interpreter, no bundled binary, and no shell: arguments are passed as an array, so a path with spaces or
CJK characters cannot be re-parsed as a command.

Inside `py/subs.py` and `py/extras.py`, subprocesses are limited to:

| Program | Why | Gate |
|---|---|---|
| `ffmpeg` | demux, extract audio, sample frames, mux or burn subtitles | shipped by `imageio-ffmpeg` in the same Python environment, or `config.ffmpegPath` |
| `yt-dlp` | download a link the user pasted | only when `allowFetch: true` |
| `demucs` | optional vocal separation | only when `separate: true` |

Nothing is downloaded and executed at runtime. The plugin never installs packages, never fetches a binary,
and never evaluates remote code.

## What leaves the machine

Nothing, unless the user turns it on:

- `allowFetch: false` (default) — `video_fetch` and the panel's link box refuse to run.
- `allowLive: false` (default) — live captions stay off.
- `separate: false` (default) — no vocal separation.
- Translation is done by the conversation model through DSH itself: **text** is sent, never the media.

The only network calls the plugin itself makes are the ones DSH already provides (the model) and, when
enabled, the downloader.

## Local HTTP surface

The sidebar panel talks to the host plugin over four routes under `/api/dsh-subs/`: `state`, `log`,
`config`, `action`, plus `estimate` and `doctor`. Every handler checks `socket.remoteAddress` against the
loopback set (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`) and rejects anything else with 403. They read and write
JSON under `~/.dsh/subs-state/` and start the same local subcommands described above.

## What the plugin writes

- `~/.dsh/subs-state/*.json` — job state (paths, progress, settings)
- `~/.dsh/subs-state/*.log` — the last few hundred lines of each job
- `~/Library/…`-style model caches resolved by faster-whisper (`~/.dsh/whisper-models` by default)
- subtitle files and finished videos in the folder you choose (`deliverDir`, or beside the source file)

It does not write to the source video, does not overwrite an existing subtitle without being asked, and does
not touch anything outside those paths.

## Static-scan findings

An automated scan reports two categories, both expected:

1. **`child_process` usage** (`lib/runner.js`) — this is how the local tooling is invoked. Arguments are a
   fixed array built in `buildArgs()`; nothing is interpolated from model or user text into a shell.
2. **Loopback comparisons** (`lib/server.js`) — the panel routes are loopback-only by design.

Proxy examples in the option help texts use `localhost:PORT` on purpose, so no literal IP address appears in
the shipped code.

## Reporting

Open an issue at <https://github.com/sdwy4414/dsh-subs/issues> with the command, the input file type, and the
log excerpt. Do not paste a full media path if it contains personal information.
