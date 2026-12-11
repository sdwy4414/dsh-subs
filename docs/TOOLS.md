# 工具与限制

插件注册的工具，以及各自的输入输出。面板（侧栏「视频字幕」）把这些都包成按钮，这里写给直接用工具或写脚本的人。

1. `video_probe({ path })` — 时长、分辨率、有没有文本字幕轨、有没有音轨，以及建议走哪条路。
2. `video_text({ path, source, lang, start, end })` — 取字。
   - `source=auto`：内嵌文本字幕（约 1 秒）→ 语音转写（120 秒音频约 28 秒）→ 画面硬字幕 OCR（约 0.4 秒/帧）。
   - `source=strip`：不产 SRT，产一张字幕条拼图（最多 24 条，带时间码），用来读花体、竖排、描边重的画面文字。
   - 产出 `<视频名>.srt` 或 `ocr.srt`，低置信度条目另存 `ocr.suspect.srt`。
3. `subtitle_job({ srt, action, translations, target, batch })` — 分批翻译，进度存在 `<name>.srt.job.json`。
   - `action=plan` → 第一批，格式 `序号<TAB>原文`。
   - 翻好后 `action=merge`，格式 `序号<TAB>译文`。
   - `action=next` 拿下一批，`action=finish` 写 `<name>.zh.srt`（每句上行原文、下行译文）。
   - 换新对话只要把同一个 srt 路径传进来，进度自动续上。
4. `subtitle_verify({ source, target })` — 硬判据：cue 数一致、时间轴对齐、无空译/未译、CPS 超限、中文里混假名。
5. `subtitle_export({ action, srt, video, hard })` — 转格式 / 平移时间轴 / 合并 / 压片（软字幕或烧进画面）。
6. `video_fetch({ url, maxHeight })` — yt-dlp 下载（默认关闭，要在面板打开「允许联网下载」）。

只在本地跑的活：ffmpeg 抽轨与切帧、faster-whisper 转写、rapidocr 识别、SRT 合并去重。模型收到的是文字或一张拼图。

限制：OCR 对竖排、艺术字、强描边会读错，低置信度条目会标出来；`source=strip` 交给模型直接读更适合这种片子。语音转写与画面文字不一致时（口播与字幕不同稿），以 `source=ocr` 或 `strip` 为准。
