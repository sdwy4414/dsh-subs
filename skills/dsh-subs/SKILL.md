# dsh-subs

本地视频 → 字幕 → 译文，全程不把画面喂给模型。

## 什么时候用

用户丢来一个视频文件，要字幕、要文字稿、要翻译，尤其是**字幕烧在画面里**、或者视频没有内嵌字幕轨的时候。

## 顺序（别跳）

1. `video_probe` 先看这个文件有什么。有文本字幕轨就不要转写，1 秒就能抽出来。
2. `video_text` 取字。默认 `source=auto`：
   - 有内嵌文本字幕 → 抽，成本 0。
   - 只有音轨 → ASR。口播通常就是字幕内容，准确率高于 OCR。
   - 画面有字但识别不可靠 → `source=strip`，拿一张字幕条拼图自己读。
3. `subtitle_job` 翻译：`plan` → 逐批 `merge` → `next` → `finish`。
4. `subtitle_verify` 复核，`ok=false` 先修再交付。

## 跨对话续跑

job 状态写在 `<name>.srt.job.json`。新对话里把同一个 srt 路径传给 `subtitle_job`，`action=status` 看进度，`action=next` 接着翻。不要重新跑 `video_text`，那会白花时间。

## 参数取舍

- `lang`：画面/口播是什么语言就传什么（`zh`、`ja`、`en`）。中文引擎读假名会碎，日文引擎读汉字会碎，选错比不选更糟。
- `start` / `end`：长片先切窗口。10–15 分钟一段，时间码仍是绝对时间。
- `crop`：字幕带在画面底部的比例，默认 0.30。字幕在中间（字卡、聊天层）就加大到 0.5 以上。
- `interval`：OCR 采样间隔。动画字幕 1 秒，字卡/PPT 5–8 秒。
- `batch`：每批多少条。默认 60，长片别一次要 500 条。

## 面板能自己做完，不必等 agent

- **一键翻译**：面板按钮走 `action=translate`，在 Host 里用 `ctx.llm` 翻完整份字幕，和 `subtitle_job` 共用同一个 `<name>.srt.job.json` 断点。用户已经点了，就不用再调 `subtitle_job`——它此时会返回 `busy`。
- **重新翻译**：带 `force`，按当前目标语言和口吻整份重写。
- **压成软/硬字幕**：`export kind=soft|hard`。有 `.zh.srt` 就压双语，硬字幕用 `fontDir`（默认 Windows 字体目录）。
- **批量队列**：`action=queueAdd`，面板「批量队列」块也能加。串行跑「取字 → 翻译 → 压软字幕」，成品和字幕按视频名放进 `deliverDir`。用户说「这些都排上」时用它，不要一个个人肉跑 `video_text`。

## 并发与暂停

`translateConcurrency` 默认 2（可调 1–4）：块队列加 worker 池，落盘串行化。暂停写 `PAUSE` 文件，翻译在批次边界停下并保住已完成条目；`resume` 清标记，再点一次「一键翻译」接着翻。

## 交付口径

用户要的是能用的字幕，不是过程：给 `srt` 路径、句数、译文文件名，附一句 `subtitle_verify` 的结论。不要把整份字幕贴回对话里。
