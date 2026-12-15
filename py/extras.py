# -*- coding: utf-8 -*-
"""extras.py — 字幕带的自动检测、格式转换/平移/合并、压片、网上下载、实时字幕、人声分离。

主流程留在 subs.py 里；这里只放"可选的第二条腿"：
凡是需要外部程序（yt-dlp / demucs / soundcard）的能力，缺依赖时给一条能照着做的报错，
不静默降级，也不偷偷装东西。
"""
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

TS = re.compile(r"(\d+):(\d\d):(\d\d)[,.](\d\d\d)")


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def run(cmd, timeout=3600, env=None):
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                       timeout=timeout, env=env)
    if p.returncode != 0:
        raise RuntimeError("%s\n%s" % (Path(str(cmd[0])).name, (p.stderr or "")[-800:]))
    return p


def imread_any(path):
    """cv2.imread 在 Windows 上读不了非 ASCII 路径：文件明明在，它返回 None，
    日志里只有一句 can't open/read file。中文片名因此整条 OCR 走空。
    改成 np.fromfile + imdecode，路径是中文也照读。"""
    try:
        import cv2
        import numpy as np
        buf = np.fromfile(str(path), dtype=np.uint8)
        if buf.size == 0:
            return None
        return cv2.imdecode(buf, cv2.IMREAD_COLOR)
    except Exception:
        return None


# ---------------- 字幕带自动检测 ----------------
def detect_band(subs, video: Path, out_tmp: Path, samples=6):
    """抽若干帧做一次文字检测，按 y 位置加权聚类，找出字幕带所在高度。"""
    import cv2
    import numpy as np

    dur = subs.probe(video)["duration"] or 0
    ratios = [0.12, 0.28, 0.44, 0.60, 0.76, 0.90][:samples]
    ys, ws, heights = [], [], []
    tmp = out_tmp
    tmp.mkdir(parents=True, exist_ok=True)
    for i, r in enumerate(ratios):
        at = max(0.0, dur * r)
        shot = tmp / ("band_%d.jpg" % i)
        subs.run([subs.ffmpeg_exe({}), "-hide_banner", "-loglevel", "error", "-y",
                  "-ss", "%.2f" % at, "-i", str(video), "-frames:v", "1",
                  "-vf", "scale=960:-2", "-q:v", "2", str(shot)])
        img = imread_any(shot)
        shot.unlink(missing_ok=True)
        if img is None:
            continue
        boxes, _ = subs._det().text_det(img)
        if boxes is None:
            continue
        h_img = img.shape[0]
        for b in boxes:
            h = float(b[:, 1].max() - b[:, 1].min())
            w = float(b[:, 0].max() - b[:, 0].min())
            if h < h_img * 0.025 or w < h * 1.2:
                continue  # 太小、太窄的当噪声
            cy = float((b[:, 1].min() + b[:, 1].max()) / 2) / h_img
            ys.append(cy)
            ws.append(w)
            heights.append(h / h_img)
    if not ys:
        return {"ok": False, "reason": "no-text-detected"}

    hist, edges = np.histogram(ys, bins=20, range=(0.0, 1.0), weights=ws)
    k = int(hist.argmax())
    center = float((edges[k] + edges[k + 1]) / 2)
    half = max(0.06, float(np.mean(heights)) * 1.6)
    y0 = max(0.0, center - half)
    y1 = min(1.0, center + half)
    return {"ok": True, "band": [round(y0, 3), round(y1, 3)], "boxes": len(ys),
            "confidence": round(float(hist[k] / max(1e-6, hist.sum())), 2)}


# ---------------- 格式转换 / 平移 / 合并 ----------------
def _parse_srt(path: Path):
    cues = []
    text = path.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n")
    for block in re.split(r"\n\s*\n", text.strip()):
        lines = [l for l in block.split("\n") if l.strip()]
        if len(lines) < 2:
            continue
        head = next((i for i, l in enumerate(lines) if "-->" in l), -1)
        if head < 0:
            continue
        m = TS.findall(lines[head])
        if len(m) < 2:
            continue
        a, b = m[0], m[1]
        s = int(a[0]) * 3600 + int(a[1]) * 60 + int(a[2]) + int(a[3]) / 1000
        e = int(b[0]) * 3600 + int(b[1]) * 60 + int(b[2]) + int(b[3]) / 1000
        cues.append((s, e, "\n".join(lines[head + 1:]).strip()))
    return cues


def _fmt(t, comma=True):
    t = max(0.0, t)
    h, m, s = int(t // 3600), int(t % 3600 // 60), int(t % 60)
    ms = int(round((t - int(t)) * 1000))
    return "%02d:%02d:%02d%s%03d" % (h, m, s, "," if comma else ".", ms)


def to_srt(cues):
    return "\n".join("%d\n%s --> %s\n%s\n" % (i, _fmt(s), _fmt(e), t)
                     for i, (s, e, t) in enumerate(cues, 1))


def to_vtt(cues):
    body = "\n".join("%s --> %s\n%s" % (_fmt(s, False), _fmt(e, False), t) for s, e, t in cues)
    return "WEBVTT\n\n" + body + "\n"


def to_ass(cues, title="dsh-subs"):
    def ts(t):
        cs = int(round((t - int(t)) * 100))
        return "%d:%02d:%02d.%02d" % (int(t // 3600), int(t % 3600 // 60), int(t % 60), cs)

    head = ("[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\n\n"
            "[V4+ Styles]\n"
            "Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, Italic, "
            "BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"
            "Style: Default,Arial,54,&H00FFFFFF,&H00000000,&H80000000,0,0,1,3,1,2,60,60,48,1\n\n"
            "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n")
    rows = []
    for s, e, t in cues:
        rows.append("Dialogue: 0,%s,%s,Default,,0,0,0,,%s" % (ts(s), ts(e), t.replace("\n", "\\N")))
    return head + "\n".join(rows) + "\n"


def do_convert(srt: Path, out: Path | None, to: str):
    cues = _parse_srt(srt)
    to = to.lower()
    if to == "srt":
        text = to_srt(cues)
    elif to == "vtt":
        text = to_vtt(cues)
    elif to == "ass":
        text = to_ass(cues)
    else:
        raise RuntimeError("unsupported format: %s (srt|vtt|ass)" % to)
    dst = out or srt.with_suffix("." + to)
    dst.write_text(text, encoding="utf-8")
    return {"status": "applied", "out": str(dst), "cues": len(cues), "format": to}


def do_shift(srt: Path, by: float, out: Path | None):
    cues = _parse_srt(srt)
    moved = [(max(0.0, s + by), max(0.0, e + by), t) for s, e, t in cues]
    dst = out or srt.with_name(srt.stem + ".shift.srt")
    dst.write_text(to_srt(moved), encoding="utf-8")
    return {"status": "applied", "out": str(dst), "cues": len(moved), "by": by}


def do_merge(paths, out: Path):
    cues = []
    for p in paths:
        cues += _parse_srt(Path(p))
    cues.sort(key=lambda c: c[0])
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(to_srt(cues), encoding="utf-8")
    return {"status": "applied", "out": str(out), "cues": len(cues), "inputs": [str(p) for p in paths]}


# ---------------- 压片 ----------------
def _weighted_len(text):
    """按"占多少个字宽"量一行字：汉字/假名算 1，拉丁字母数字算 0.55。"""
    cjk = 0
    other = 0
    for ch in text:
        if "\u3040" <= ch <= "\u30ff" or "\u4e00" <= ch <= "\u9fff" or "\uff00" <= ch <= "\uffef" \
                or ch in "，。、！？；：…—（）《》「」":
            cjk += 1
        elif ch.strip():
            other += 1
    return cjk + 0.55 * other


def plan_hard_style(subs, video: Path, cues, cfg=None):
    """烧字幕的字号与边距：跟着画面高度走，再用最长的那些台词压一遍。

    为什么不是固定比例：1080p 用 height*0.041 = 44 在 libass 里还要按播放分辨率
    再缩一次，实测烧出来接近 90 px，压在画面上只剩一条缝。这里改成自己写 ASS，
    PlayRes 直接对齐画面尺寸，字号就是像素，再用 95 分位行长算一个"最多两行、
    左右各留 6% 边"的上限。
    """
    cfg = cfg or {}
    info = subs.probe(video)
    width = int(info.get("width") or 1920) or 1920
    height = int(info.get("height") or 1080) or 1080
    ratio = float(cfg.get("hardFontRatio") or 0.030)
    max_lines = max(1, int(cfg.get("hardMaxLines") or 2))
    usable = width * 0.88
    lines = []
    for _s, _e, text in cues:
        for line in str(text).split("\n"):
            if line.strip():
                lines.append(_weighted_len(line))
    lines.sort()
    cap = height * ratio
    if lines:
        p95 = lines[min(len(lines) - 1, int(len(lines) * 0.95))]
        fit = usable * max_lines / max(1.0, p95)
        size = min(cap, fit)
    else:
        size = cap
    size = int(round(max(14.0, min(size, height * 0.045))))
    margin_v = int(round(height * 0.045))
    margin_lr = int(round(width * 0.06))
    outline = max(1, int(round(size * 0.055)))
    return {
        "width": width, "height": height, "size": size,
        "marginV": margin_v, "marginLR": margin_lr, "outline": outline,
        "ratio": ratio, "maxLines": max_lines,
    }


def _ass_escape(s):
    """字幕正文里出现花括号会被 libass 当成样式覆盖指令（{...}），整句被吃掉。转义成字面量。"""
    return str(s).replace("{", "\\{").replace("}", "\\}")


def build_hard_ass(cues, plan, bilingual=False, font="Microsoft YaHei"):
    def ts(t):
        cs = int(round((t - int(t)) * 100))
        return "%d:%02d:%02d.%02d" % (int(t // 3600), int(t % 3600 // 60), int(t % 60), cs)

    head = (
        "[Script Info]\nScriptType: v4.00+\n"
        "PlayResX: %d\nPlayResY: %d\nWrapStyle: 0\nScaledBorderAndShadow: yes\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
        "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, "
        "Alignment, MarginL, MarginR, MarginV, Encoding\n"
        "Style: Default,%s,%d,&H00FFFFFF,&H000000FF,&H00000000,&H96000000,0,0,0,0,100,100,0,0,1,%d,0,2,%d,%d,%d,1\n\n"
        "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    ) % (plan["width"], plan["height"], font, plan["size"], plan["outline"],
         plan["marginLR"], plan["marginLR"], plan["marginV"])
    rows = []
    for s, e, text in cues:
        parts = [p.strip() for p in str(text).split("\n") if p.strip()]
        if not parts:
            continue
        # 双语字幕默认只烧译文：两行叠起来会占掉画面五分之一
        body = parts if bilingual else [parts[-1]]
        rows.append("Dialogue: 0,%s,%s,Default,,0,0,0,,%s" % (ts(s), ts(e), _ass_escape("\\N".join(body))))
    return head + "\n".join(rows) + "\n"


def hard_style_for(subs, video: Path, cues=None, cfg=None):
    plan = plan_hard_style(subs, video, cues or [], cfg)
    return "FontName=Microsoft YaHei,FontSize=%(size)d,Outline=%(outline)d,Shadow=0,MarginV=%(marginV)d" % plan


def do_mux(subs, video: Path, srt: Path, out: Path, hard: bool, lang="chi", font_dir=None, style=None, cfg=None):
    """soft：把字幕作为软轨塞进 mp4；hard：烧进画面（画质有损）。"""
    cfg = cfg or {}
    out.parent.mkdir(parents=True, exist_ok=True)
    if hard:
        cues = _parse_srt(srt)
        plan = plan_hard_style(subs, video, cues, cfg)
        ass_path = out.with_name(out.stem + ".burn.ass")
        ass_path.write_text(build_hard_ass(cues, plan, bilingual=bool(cfg.get("hardBilingual")), ), encoding="utf-8")
        ass_arg = str(ass_path).replace("\\", "/").replace(":", "\\:")
        vf = "ass='%s'" % ass_arg
        if font_dir:
            vf += ":fontsdir='%s'" % str(font_dir).replace("\\", "/").replace(":", "\\:")
        cmd = [subs.ffmpeg_exe({}), "-hide_banner", "-loglevel", "error", "-y", "-i", str(video),
               "-vf", vf, "-c:v", "libx264", "-crf", "20", "-preset", "veryfast",
               "-c:a", "copy", "-movflags", "+faststart", str(out)]
        try:
            subs.run(cmd)
        finally:
            try:
                ass_path.unlink()
            except Exception:
                pass
        return {"status": "applied", "out": str(out), "hard": True,
                "bytes": out.stat().st_size if out.exists() else 0,
                "fontSize": plan["size"], "maxLines": plan["maxLines"]}
    else:
        # 只取源的视频+音频，再加新字幕这一条。
        # 原来的 `-map 0 -map 1` 会把源文件自带的字幕轨一起带上，`-c:s mov_text`
        # 又强转所有字幕轨（PGS 图形字幕直接失败），`-metadata:s:s:0` 还会标错轨。
        cmd = [subs.ffmpeg_exe({}), "-hide_banner", "-loglevel", "error", "-y",
               "-i", str(video), "-i", str(srt),
               "-map", "0:v:0", "-map", "0:a?", "-map", "1:0",
               "-c:v", "copy", "-c:a", "copy", "-c:s", "mov_text",
               "-metadata:s:s:0", "language=%s" % lang, str(out)]
    subs.run(cmd)
    return {"status": "applied", "out": str(out), "hard": bool(hard),
            "bytes": out.stat().st_size if out.exists() else 0}


# ---------------- 网上下载（可选，需要 yt-dlp） ----------------
def _ytdlp(cfg):
    """返回命令前缀：可执行文件，或者当前解释器加模块名。

    pip 装到本插件用的那个环境里时，Scripts 目录常常不在 PATH 上，
    所以这里按「配置 → PATH → 解释器同级 → python -m」逐级找。
    """
    cand = cfg.get("ytdlpPath")
    if cand and Path(cand).exists():
        return [str(cand)]
    for name in ("yt-dlp", "yt-dlp.exe"):
        hit = shutil.which(name)
        if hit:
            return [hit]
    same_dir = Path(sys.executable).parent / "yt-dlp.exe"
    if same_dir.exists():
        return [str(same_dir)]
    try:
        import yt_dlp  # noqa: F401
        return [sys.executable, "-m", "yt_dlp"]
    except Exception:
        pass
    raise RuntimeError("没找到 yt-dlp。安装：winget install --id yt-dlp.yt-dlp -e，"
                       "或用本插件的解释器装：python -m pip install yt-dlp；也可用 config.ytdlpPath 指定路径。")


def _video_height(ff, video):
    """下载完立刻量一下真实高度：清晰度掉了要能当场说出来，而不是等用户看画面。"""
    if not ff or not video:
        return None
    try:
        p = subprocess.run([str(ff), "-hide_banner", "-i", str(video)], capture_output=True,
                           text=True, encoding="utf-8", errors="replace", timeout=120)
        m = re.search(r"\b(\d{2,5})x(\d{2,5})\b", p.stderr or "")
        if m:
            return int(m.group(2))
    except Exception:
        return None
    return None


def do_fetch(url: str, outdir: Path, subs_langs="zh-Hans,zh-CN,ai-zh,zh,en", cfg=None,
             cookies=None, max_height=1080, proxy=None):
    """B 站优先：先试 CC 字幕（有就 0 成本），再退回本地转写。带断点续传。"""
    cfg = cfg or {}
    exe = _ytdlp(cfg)
    # 沙箱里 ~/.dsh 下常常不允许子进程建目录，逐个位置试写，别让整条链路断在 mkdir
    plugin_downloads = Path(__file__).resolve().parent.parent / "downloads"
    candidates = [Path(outdir), Path.cwd() / "downloads", plugin_downloads,
                  Path.home() / "Downloads" / "dsh-subs"]
    last = None
    for cand in candidates:
        try:
            cand.mkdir(parents=True, exist_ok=True)
            probe = cand / ".write-test"
            probe.write_text("1", encoding="utf-8")
            probe.unlink()
            outdir = cand
            break
        except Exception as exc:
            last = exc
    else:
        raise RuntimeError("没有可写的下载目录，试过：%s（最后一个错误：%s）"
                           % (", ".join(str(c) for c in candidates), last))
    tmpl = str(outdir / "%(title).80s.%(ext)s")
    # yt-dlp 自己也用临时目录；沙箱里 %TEMP% 常不可写，指到下载目录旁边
    tmpdir = outdir / ".tmp"
    tmpdir.mkdir(parents=True, exist_ok=True)
    h = int(max_height or 1080)
    fmt = "bv*[height<=%d]+ba/b[height<=%d]/b" % (h, h)
    base = list(exe) + ["-c", "--no-playlist", "--merge-output-format", "mp4",
                        "-P", "temp:" + str(tmpdir),
                        "--write-subs", "--write-auto-subs", "--sub-langs", subs_langs,
                        "--convert-subs", "srt", "-o", tmpl]
    if "bilibili" in url or "b23.tv" in url:
        base += ["--referer", "https://www.bilibili.com/"]
    # yt-dlp 合并音视频要用 ffmpeg；插件自带的那个二进制不在 PATH 上，得显式告诉它
    ff = cfg.get("ffmpegPath")
    if not ff:
        try:
            import imageio_ffmpeg
            ff = imageio_ffmpeg.get_ffmpeg_exe()
        except Exception:
            ff = None
    if ff:
        base += ["--ffmpeg-location", str(ff)]  # 直接指到可执行文件，老版本只认目录会静默跳过合并

    # --cookies 会让 yt-dlp 退出时把 jar 写回原文件；那个路径常被 ACL 或杀软挡住，
    # 于是下载已经完成、进程却在收尾时抛 PermissionError，整个任务记成失败。
    # 改成喂一份可写的副本，原文件一个字节都不碰。
    cookie_args = []
    browser = cfg.get("cookiesBrowser")
    if browser:
        cookie_args = ["--cookies-from-browser", str(browser)]
    elif cookies:
        src = Path(str(cookies))
        if src.exists():
            try:
                staged = tmpdir / "cookies.txt"
                if (not staged.exists()) or staged.stat().st_mtime < src.stat().st_mtime:
                    shutil.copyfile(src, staged)
                cookie_args = ["--cookies", str(staged)]
            except Exception as exc:
                log("[fetch] cookie 暂存失败，退回用原文件:", exc)
                cookie_args = ["--cookies", str(src)]
        else:
            log("[fetch] cookie 文件不存在，按匿名下载:", str(cookies))
    if proxy:
        base += ["--proxy", str(proxy)]

    # 沙箱里 %TEMP% 不可写，把三个临时目录变量都指到下载目录旁边
    child_env = dict(os.environ)
    child_env.update({"TEMP": str(tmpdir), "TMP": str(tmpdir), "TMPDIR": str(tmpdir)})

    def picked_height(extra):
        """按当前 -f 规则实际会选中多少高度；探不出来就是 0。"""
        args = list(extra) + ["--simulate", "-f", fmt, "--print", "%(height)s", url]
        try:
            p = run(args, timeout=300, env=child_env)
        except Exception:
            return 0
        for line in reversed((p.stdout or "").splitlines()):
            line = line.strip()
            if line.isdigit():
                return int(line)
        return 0

    # B 站给的是"这个身份能看什么"的清单：非大会员登录后常常只给到 480p，
    # 同一部片匿名反而能拿 1080p。登录态和匿名各探一次，谁高用谁。
    h_cookie = picked_height(base + cookie_args) if cookie_args else 0
    h_anon = picked_height(base)
    if cookie_args and h_cookie < h_anon:
        log("[fetch] 登录态最高 %sp、匿名 %sp，改用匿名下载（该账号大概不是大会员）" % (h_cookie, h_anon))
        cookie_args = []
    elif cookie_args:
        log("[fetch] 登录态 %sp / 匿名 %sp，用登录态" % (h_cookie, h_anon))
    best_available = max(h_cookie, h_anon, 0)
    cmd = base + cookie_args
    log("[fetch] yt-dlp:", " ".join(exe), "| height<=", h,
        "| cookies:", "yes" if cookie_args else "no")
    try:
        run(cmd + [url], timeout=10800, env=child_env)
    except RuntimeError as exc:
        msg = str(exc)
        if ("cookie" in msg.lower()) and cookie_args:
            # 浏览器正在运行会锁住 cookie 库；退回匿名下载，至少把片子拿到
            log("[fetch] cookie 读取失败，改走匿名下载:", msg.splitlines()[-1][:160])
            run(list(base) + [url], timeout=10800, env=child_env)
        else:
            raise
    vids = sorted(outdir.glob("*.mp4"), key=lambda p: p.stat().st_mtime, reverse=True)
    srts = sorted(outdir.glob("*.srt"), key=lambda p: p.stat().st_mtime, reverse=True)
    video = vids[0] if vids else None
    got_height = _video_height(ff, video) if video else None
    note = "有 subtitle 就直接用，不用转写；没有就退回 ASR/OCR。"
    if got_height and best_available and got_height < min(h, best_available):
        note = ("这部片能拿到的最高是 %sp，实际下到 %sp（%s）。"
                % (best_available, got_height, note))
    elif got_height and best_available and best_available < h and got_height <= best_available:
        note = ("该地址最高只给到 %sp（更高清晰度要大会员），已按 %sp 下载；%s"
                % (best_available, got_height, note))
    return {"status": "applied",
            "video": str(video) if video else None,
            "subtitle": str(srts[0]) if srts else None,
            "height": got_height,
            "bestAvailable": best_available or None,
            "ytdlp": " ".join(exe),
            "note": note}


# ---------------- 实时字幕（可选，需要 soundcard） ----------------
def do_live(cfg, lang, seconds, model_name, out: Path | None):
    try:
        import soundcard as sc
    except Exception:
        raise RuntimeError("实时字幕需要 soundcard：python -m pip install soundcard。"
                           "装好后在面板里开启「实时字幕」再点开始。")
    import numpy as np
    from faster_whisper import WhisperModel

    root = cfg.get("modelRoot")
    model = WhisperModel(model_name or cfg.get("whisperModel") or "small", device="cpu",
                         compute_type="int8", download_root=root)
    spk = sc.get_microphone(id=str(sc.default_speaker().name), include_loopback=True)
    sr = 16000
    step = 1.0
    window = 6.0
    buf = np.zeros(0, dtype=np.float32)
    lines = []
    with spk.recorder(samplerate=sr) as rec:
        import time
        t0 = time.time()
        while time.time() - t0 < seconds:
            chunk = rec.record(numframes=int(sr * step))
            if chunk.ndim > 1:
                chunk = chunk.mean(axis=1)
            buf = np.concatenate([buf, chunk.astype(np.float32)])
            if len(buf) < sr * 2:
                continue
            seg, _info = model.transcribe(buf[-int(sr * window):],
                                          language=None if lang in (None, "", "auto") else lang,
                                          vad_filter=True, beam_size=1)
            txt = " ".join(s.text.strip() for s in seg).strip()
            if txt:
                stamp = time.time() - t0
                lines.append({"at": round(stamp, 1), "text": txt})
                print("##PROGRESS## " + json.dumps({"stage": "live", "done": round(stamp, 1),
                                                    "total": seconds, "text": txt}, ensure_ascii=False),
                      file=sys.stderr, flush=True)
    if out:
        out.write_text(to_srt([(l["at"], l["at"] + 3.0, l["text"]) for l in lines]), encoding="utf-8")
    return {"status": "applied", "lines": len(lines), "seconds": seconds, "out": str(out) if out else None}


# ---------------- 人声分离（可选，需要 demucs） ----------------
def separate_vocals(subs, video: Path, od: Path):
    exe = shutil.which("demucs") or shutil.which("demucs.exe")
    if not exe:
        raise RuntimeError("人声分离需要 demucs（会拉 torch，体积大）："
                           "python -m pip install demucs。装完在面板勾「人声分离」再来。")
    sub = od / "separation"
    sub.mkdir(parents=True, exist_ok=True)
    run([exe, "--two-stems", "vocals", "-n", "htdemucs", "-o", str(sub), str(video)], timeout=7200)
    hits = list(sub.rglob("vocals.*"))
    if not hits:
        raise RuntimeError("demucs 跑完没找到 vocals 轨道")
    return hits[0]
