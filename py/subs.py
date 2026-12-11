# -*- coding: utf-8 -*-
"""subs.py — dsh-subs 的本地取字后端（PyAV + ffmpeg + faster-whisper + rapidocr）。

子命令：
  probe    <video>                                  容器/流信息
  embedded <video> --out DIR                        内嵌文本字幕 -> srt（0 视觉成本）
  asr      <video> --out DIR [--lang ja] [--model small] [--start S --end E]
  ocr      <video> --out DIR [--lang auto|zh|ja] [--interval 1] [--crop 0.30] [--start S --end E]
  strip    <video> --out DIR [--from S --to E] [--max-strips 24] [--step 3] [--band y0,y1]
  text     <video> --out DIR [--source auto|embedded|asr|ocr] ...
             auto：有文本字幕轨就抽 -> 没有则 ASR -> 画面有字才 OCR

所有子命令末尾打印一行 JSON（stdout 最后一行），其余进度写 stderr。
"""

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from difflib import SequenceMatcher
from pathlib import Path

OUT_JSON = {"ok": True}

sys.path.insert(0, str(Path(__file__).resolve().parent))
import extras  # noqa: E402  （同目录的可选能力，全是“缺依赖就明说”的那种）

_detector = None

# OCR 语言探测结果缓存：同一条片子补洞时要开好几个窗口，
# 每个窗口都重新加载 zh + ja 两个引擎探测一遍纯属浪费（实测每轮 30-60 秒）。
_OCR_LANG_CACHE = {}


def _det():
    """检测器复用，避免每帧重建。"""
    global _detector
    if _detector is None:
        from rapidocr_onnxruntime import RapidOCR
        _detector = RapidOCR(use_rec=False, use_cls=False,
                             det_limit_side_len=736, det_limit_type="max")
    return _detector


run_ff = None  # 在 run() 定义后指向它


def friendly_error(exc):
    """把底层异常翻译成用户能照着做的一句话。"""
    msg = str(exc) or type(exc).__name__
    low = msg.lower()
    if "localentrynotfound" in low or "snapshot" in low or "huggingface" in low:
        return ("语音模型没有下载，而且这会儿连不上模型源。打开面板的「环境体检」，"
                "点对应模型的下载按钮（走国内镜像，不依赖 huggingface.co）。")
    if "10060" in msg or "connecttimeout" in low or "timed out" in low or "timeout" in low:
        return "连不上模型源（网络被拦或超时）。改用面板里的下载按钮，它走国内镜像。"
    if "no such file" in low and ("model" in low or ".bin" in low or ".onnx" in low):
        return "模型文件不存在：" + msg.splitlines()[0][:160]
    if "decoder" in low or "invalid data" in low:
        return "打不开这个视频（编码不支持或文件损坏）。"
    return msg.splitlines()[0][:200]


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def progress(stage, done, total=None, extra=None):
    """面板读的机器可读进度行；放在 stderr，不污染最后那行 JSON。"""
    payload = {"stage": stage, "done": done}
    if total is not None:
        payload["total"] = total
    if extra:
        payload.update(extra)
    print("##PROGRESS## " + json.dumps(payload, ensure_ascii=False), file=sys.stderr, flush=True)


def emit(**kw):
    payload = dict(OUT_JSON)
    payload.update(kw)
    print(json.dumps(payload, ensure_ascii=False))


# ---------------- ffmpeg / 容器 ----------------
_LAST_CFG = {}


def ffmpeg_exe(cfg=None):
    """cfg 为空时用最近一次解析出来的配置：extras.py 里调用时手里没有 cfg，
    以前传空字典会静默忽略用户配置的 ffmpegPath，永远走 imageio 自带的那个。"""
    cfg = cfg or _LAST_CFG
    if cfg.get("ffmpegPath"):
        return cfg["ffmpegPath"]
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


def run(cmd):
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if p.returncode != 0:
        raise RuntimeError("%s\n%s" % (Path(cmd[0]).name, (p.stderr or "")[-1200:]))
    return p.stderr


TEXT_CODECS = {"subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text", "eia_608"}


run_ff = run


def probe(path: Path):
    import av
    streams, subs, dur = [], 0, 0.0
    width, height = 0, 0
    with av.open(str(path)) as c:
        if c.duration:
            dur = float(c.duration) / 1e6
        for s in c.streams:
            codec = (s.codec_context.name if s.codec_context else "") or ""
            item = {"type": s.type, "codec": codec}
            if s.type == "subtitle":
                item["ordinal"] = subs
                item["textBased"] = codec in TEXT_CODECS
                subs += 1
            if s.type in ("video", "audio") and s.duration:
                item["duration"] = round(float(s.duration * s.time_base), 2)
            if s.type == "video":
                item["size"] = "%dx%d" % (s.codec_context.width, s.codec_context.height)
                # 竖屏和横屏差一倍，硬字幕字号要按这个算
                if not height:
                    width, height = int(s.codec_context.width or 0), int(s.codec_context.height or 0)
            streams.append(item)
    return {
        "duration": round(dur, 2),
        "streams": streams,
        "width": width,
        "height": height,
        "hasTextSub": any(s.get("type") == "subtitle" and s.get("textBased") for s in streams),
        "hasAudio": any(s.get("type") == "audio" for s in streams),
        "hasVideo": any(s.get("type") == "video" for s in streams),
    }


# ---------------- SRT ----------------
def fmt_ts(t):
    # 毫秒取整会到 1000（1.9996 → ",1000"），SRT 里毫秒上限 999，
    # 所以整体按毫秒取整再拆开，不能先取整秒再单独算毫秒
    total = int(round(max(0.0, t) * 1000))
    h, rem = divmod(total, 3600000)
    m, rem = divmod(rem, 60000)
    s, ms = divmod(rem, 1000)
    return "%02d:%02d:%02d,%03d" % (h, m, s, ms)


def split_long(s, e, text, max_dur=8.0):
    """把超过 max_dur 的条目按字符比例切开。

    长静音会让 whisper 把一段话拉成几分钟的长条，字幕阅读体验和 CPS 校验都会崩；
    按字数比例分配时长是近似解，比留一条三分钟的字幕强得多。
    """
    dur = e - s
    if dur <= max_dur or not text.strip():
        return [(s, e, text)]
    parts = max(2, int(round(dur / max_dur + 0.49)))
    # 短文本不要切成一两个字一条：每片至少留 6 个字符
    parts = min(parts, max(1, len(text.strip()) // 6))
    if parts < 2:
        return [(s, e, text)]
    # 优先在标点处切
    import re as _re
    tokens = [t for t in _re.split(r"(?<=[。．！？!?,、])", text) if t]
    if len(tokens) >= parts:
        chunks, per = [], max(1, round(len(tokens) / parts))
        for i in range(0, len(tokens), per):
            chunks.append("".join(tokens[i:i + per]))
    elif not re.search(r"[\u3040-\u30ff\u4e00-\u9fff]", text):
        # 拉丁文字按词切，别把 "strangers" 切成 "stran"/"gers"
        words = text.split(" ")
        # 用 ceil 而不是 round：round(4/3) 得 1，会把 "The suite is pretty!"
        # 切成 4 条单词，而且无视 parts 的上限（实测 4 个单词铺满了 32 秒的四个窗口）
        if len(words) >= 2:
            # 每片至少 2 个词；3 个词的句子就该整条留着，不该切出 "already." 这种半句
            parts = min(parts, max(1, len(words) // 2))
            per = max(2, -(-len(words) // parts))
        else:
            per = 1
        chunks = [" ".join(words[i:i + per]) for i in range(0, len(words), per)]
    else:
        n = len(text)
        step = max(1, n // parts)
        chunks = [text[i:i + step] for i in range(0, n, step)]
    total = sum(len(c) for c in chunks) or 1
    out, t = [], s
    for c in chunks:
        d = dur * len(c) / total
        out.append((round(t, 2), round(min(e, t + d), 2), c.strip()))
        t += d
    return out


def breathe(cues, gap=0.08, min_dur=0.35):
    """给相邻字幕留一点空白。

    ASR / OCR 的段落算出来是首尾相接的（上一条的 end 等于下一条的 start），烧进画面就是
    字幕永远挂着、一句话接一句话没有空档。每条提前 gap 秒收尾，眼睛才有换行的呼吸感。
    只在「上一条压到下一条」时才动，本来就有间隙的地方保持原样。
    """
    ordered = sorted((float(s), float(e), t) for s, e, t in cues)
    out = []
    for i, (s, e, t) in enumerate(ordered):
        if i + 1 < len(ordered):
            nxt = ordered[i + 1][0]
            if e >= nxt - 0.001:
                e = max(s + min_dur, nxt - gap)
        if e <= s:
            e = s + min_dur
        out.append((round(s, 3), round(e, 3), t))
    return out


def throttle(cues, max_dur=6.0):
    """单条字幕别挂太久。

    ASR 会把长时间的环境音、喘息、重复语气词合成一条段落，跑出 20～40 秒的超长 cue，
    画面里没人说话字幕却一直挂着。超过 max_dur 的就从起点截断显示时长，文本不动
    （切碎文本比早消失更难读）。
    """
    out = []
    for s, e, t in cues:
        if e - s > max_dur:
            e = s + max_dur
        out.append((s, e, t))
    return out


def write_srt(cues, path: Path):
    blocks = []
    for i, (s, e, txt) in enumerate(breathe(throttle(cues)), 1):
        blocks.append("%d\n%s --> %s\n%s\n" % (i, fmt_ts(s), fmt_ts(e), txt))
    path.write_text("\n".join(blocks), encoding="utf-8")
    return path


def parse_srt(path: Path):
    text = path.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n")
    cues, ts = [], re.compile(r"(\d+):(\d\d):(\d\d)[,.](\d\d\d)")
    for block in re.split(r"\n\s*\n", text.strip()):
        lines = [l for l in block.split("\n") if l.strip()]
        if len(lines) < 2:
            continue
        m = ts.findall(lines[1]) if "-->" in lines[1] else None
        if not m:
            m = ts.findall(lines[0]) if "-->" in lines[0] else None
            body = lines[1:]
        else:
            body = lines[2:]
        if not m:
            continue
        a, b = m[0], m[1]
        start = int(a[0]) * 3600 + int(a[1]) * 60 + int(a[2]) + int(a[3]) / 1000
        end = int(b[0]) * 3600 + int(b[1]) * 60 + int(b[2]) + int(b[3]) / 1000
        cues.append((start, end, "\n".join(body).strip()))
    return cues


# ---------------- 内嵌字幕 ----------------
def srt_path(video: Path, od: Path) -> Path:
    """一份视频产物一份字幕：<视频名>.srt，无论来源是内嵌轨、ASR 还是 OCR。"""
    return od / (safe_name(video.stem) + ".srt")


def do_embedded(video: Path, od: Path, cfg):
    info = probe(video)
    if not info["hasTextSub"]:
        return {"status": "skipped", "reason": "no-text-subtitle-stream"}
    got = []
    for s in info["streams"]:
        if s.get("type") != "subtitle" or not s.get("textBased"):
            continue
        dst = srt_path(video, od)
        run([ffmpeg_exe(cfg), "-hide_banner", "-loglevel", "error", "-y", "-i", str(video),
             "-map", "0:s:%d" % s["ordinal"], "-c:s", "srt", str(dst)])
        if dst.exists() and dst.stat().st_size > 0:
            got.append(str(dst))
            break
    if not got:
        return {"status": "skipped", "reason": "empty-subtitle-stream"}
    cues = parse_srt(Path(got[0]))
    return {"status": "applied", "engine": "embedded", "srt": got[0], "cues": len(cues)}


# ---------------- ASR ----------------
FILLER_PATTERNS = {
    # 纯拟声 / 喘息 / 语气词：这类条目翻出来只会干扰观感
    "ja": re.compile(r"^[ぁあぃいぅうぇえぉおかがはばぱふぶへほっんー…、。\s]{1,6}$"),
    "en": re.compile(r"^(a+h+|o+h+|u+h+|h?m+|ugh+|oof+|ooh+|mm+|hm+)$", re.IGNORECASE),
    "zh": re.compile(r"^[嗯啊呃唔哈唉哎哦噢呀哇诶欸]{1,6}$"),
}

# 语言 → 识别档位：日语是 whisper 的弱项，英语/中文小模型就够
MODEL_BY_LANG = {"ja": "medium", "en": "small", "zh": "small"}


_GPUS = {}


def cuda_available():
    """ctranslate2 编译时决定有没有 CUDA。有卡但驱动/cuDNN 不对，也会返回 0。"""
    if "count" not in _GPUS:
        try:
            import ctranslate2
            _GPUS["count"] = int(ctranslate2.get_cuda_device_count() or 0)
        except Exception:
            _GPUS["count"] = 0
    return _GPUS["count"]


def _gpu_compute_cap():
    """从 nvidia-smi 读计算能力（7.0 以上 ctranslate2 才有 fp16/int8 的核）。"""
    if "cap" not in _GPUS:
        cap = 0.0
        try:
            out = subprocess.run(["nvidia-smi", "--query-gpu=compute_cap", "--format=csv,noheader"],
                                 capture_output=True, text=True, timeout=15)
            for line in (out.stdout or "").splitlines():
                try:
                    cap = max(cap, float(line.strip()))
                except ValueError:
                    continue
        except Exception:
            cap = 0.0
        _GPUS["cap"] = cap
    return _GPUS["cap"]


def cuda_usable():
    """CUDA 是否真的能用。

    只看 get_cuda_device_count 会误判：这台机器有 GTX 970、ctranslate2 也报 1 张卡，
    但缺 cublas64_12.dll，模型一加载就 RuntimeError，整片白跑一次才退回 CPU。
    这里先把两张必需的 DLL 试加载一遍，再卡一道计算能力门槛。
    """
    if _GPUS.get("usable") is not None:
        return _GPUS["usable"]
    ok = False
    why = ""
    if cuda_available() <= 0:
        why = "没有可见的 CUDA 设备"
    else:
        try:
            import ctypes
            missing = []
            for dll in ("cublas64_12.dll", "cudnn64_9.dll"):
                try:
                    ctypes.CDLL(dll)
                except Exception:
                    missing.append(dll)
            if missing:
                why = "缺 " + ", ".join(missing)
            else:
                cap = _gpu_compute_cap()
                if cap and cap < 7.0:
                    why = "GPU 计算能力 %.1f 太低（需要 7.0+）" % cap
                else:
                    ok = True
        except Exception as exc:
            why = str(exc)[:120]
    _GPUS["usable"] = ok
    _GPUS["why"] = why
    return ok


def asr_runtime(cfg):
    """(device, compute_type, cpu_threads)，按设备能力自动选。

    默认 asrDevice=auto：CUDA 真的能用就走 GPU + float16，否则 CPU + int8。
    高配机器不用手动调；低配机器走的还是原来的 int8 路径，只多一次几十毫秒的探测。
    显式设成 cuda 时仍然照用户的意愿去试，加载失败会在 load_whisper 里退回 CPU。
    """
    want = str(cfg.get("asrDevice") or "auto").lower()
    usable = cuda_usable()
    if want not in ("cpu", "cuda"):
        want = "cuda" if usable else "cpu"
    elif want == "cuda" and not usable:
        log("[asr] 配置要求 CUDA，但不可用（%s），退回 CPU" % (_GPUS.get("why") or "未知原因"))
        want = "cpu"
    compute = str(cfg.get("computeType") or "auto").lower()
    if compute in ("", "auto"):
        compute = "float16" if want == "cuda" else "int8"
    threads = int(cfg.get("threads") or 0) or max(4, (os.cpu_count() or 8) - 1)
    return want, compute, threads


def load_whisper(path, vroot, cfg):
    """按设置加载模型；GPU 起不来（缺 cuDNN、显存不够）就地退回 CPU，不让整片白跑。"""
    device, compute, threads = asr_runtime(cfg)
    log("[asr] runtime device=%s compute=%s threads=%s cuda=%s(%s)" % (
        device, compute, threads, cuda_available(), _GPUS.get("why") or "usable"))
    try:
        return WhisperModel(path, device=device, compute_type=compute, download_root=str(vroot),
                            cpu_threads=threads)
    except Exception as exc:
        if device != "cuda":
            raise
        log("[asr] GPU 加载失败（%s），退回 CPU int8" % str(exc).splitlines()[0][:140])
        return WhisperModel(path, device="cpu", compute_type="int8", download_root=str(vroot),
                            cpu_threads=threads)


def detect_lang(audio, vroot, cfg):
    """用「最热闹的几段 60 秒」判语言；检测用小模型，避免为了一次探测就加载大模型。

    以前固定拿前 60 秒：录屏和 B 站片头常是大段静音或音乐，探出来是 `nn 0.36`
    这种垃圾，整片就按错的语言硬解。改成取 3 个互不重叠的高能量窗口分别探，
    取把握最大的那个结果——30 分钟的片子里，最热闹的 60 秒很可能是音乐，
    只看一个窗口照样会错。
    """
    from faster_whisper import WhisperModel
    win = 16000 * 60
    if len(audio) < 16000:
        return "auto", 0.0
    if len(audio) <= win:
        windows = [audio]
    else:
        import numpy as np
        scored = []
        for start in range(0, len(audio) - win + 1, win):
            chunk = audio[start:start + win]
            rms = float(np.sqrt(np.mean(np.square(np.asarray(chunk, dtype="float32")))))
            scored.append((rms, start))
        scored.sort(reverse=True)
        windows = [audio[s:s + win] for _r, s in scored[:3]]
    model = load_whisper("small", vroot, cfg)
    best = ("auto", 0.0)
    for probe in windows:
        try:
            _segs, info = model.transcribe(probe, language=None, vad_filter=False, beam_size=1)
            lang = info.language or "auto"
            prob = float(getattr(info, "language_probability", 0.0) or 0.0)
            log("[asr] lang probe %s %.2f" % (lang, prob))
            if prob > best[1]:
                best = (lang, prob)
            # 已经很确定就别再探第二个窗口：每个窗口约 15 秒，短片上这笔开销很显眼
            if best[1] >= 0.75:
                break
        except Exception as exc:
            log("[asr] language detect failed:", exc)
    return best


def local_model_dir(vroot, name):
    """<modelRoot>/medium-ct2/ 这种手放的模型目录，faster-whisper 可以直接按路径加载。"""
    p = Path(vroot) / ("%s-ct2" % name)
    mb = p / "model.bin"
    try:
        if mb.exists() and mb.stat().st_size > 1024 * 1024:
            return str(p)
    except OSError:
        return None
    return None


def model_available(vroot, name):
    """本地是否已经有这个模型（手放目录或 HF 缓存，有 model.bin 才算）。"""
    if not name:
        return False
    if local_model_dir(vroot, name):
        return True
    root = Path(vroot) / ("models--Systran--faster-whisper-%s" % name)
    if not root.exists():
        return False
    for f in root.rglob("model.bin"):
        try:
            if f.stat().st_size > 1024 * 1024:
                return True
        except OSError:
            continue
    return False


def model_ready(vroot, picked):
    """picked 可能是模型名，也可能是 local_model_dir() 返回的绝对路径。

    0.1.6 的守卫只认模型名，拿绝对路径去 model_available() 里拼
    `models--Systran--faster-whisper-<路径>`，恒不存在，于是手放 `<name>-ct2`
    目录的机器上 ASR 被静默跳过、整片退化成 OCR。这里先把绝对路径认掉。
    """
    if not picked:
        return False
    try:
        p = Path(picked)
        mb = p / "model.bin"
        if p.is_dir() and mb.exists() and mb.stat().st_size > 1024 * 1024:
            return True
    except OSError:
        pass
    return model_available(vroot, picked)


def pick_model(lang, prob, cfg, vroot):
    """按语言自动选档；目标模型没下载好就退回 small，不在这里等下载。"""
    if cfg.get("autoModel") is False:
        return cfg.get("whisperModel") or "small", "config"
    if lang in (None, "", "auto") or prob < 0.4:
        # 语言都没判准，就别拿 medium 去硬解整片：用配置里的默认档，省一大截时间
        wanted = cfg.get("whisperModel") or "small"
    else:
        wanted = MODEL_BY_LANG.get(lang) or "medium"
    local = local_model_dir(vroot, wanted)
    if local:
        return local, "local:%s(%s)" % (wanted, lang)
    if model_available(vroot, wanted):
        return wanted, "lang:%s(%.2f)" % (lang, prob)
    for cand in ("small", "base", "medium"):
        if model_available(vroot, cand):
            return cand, "fallback:missing-%s" % wanted
    return "small", "missing-all:%s" % wanted


def is_filler(text, lang, dur):
    """纯拟声/喘息判据：短词给更长时间容差，因为喘息常被切成 2 秒一条。"""
    # 标点和空白要先剥掉：ASR 给的是 "AHH."，"^a+h+$" 会因为句号对不上，
    # 于是整段的拟声全漏网（实测一条 18 秒的段里连出 10 条 "AHH."）
    t = (text or "").strip().strip(".,!?;:…、。！？，")
    if not t or len(t) > 6:
        return False
    pat = FILLER_PATTERNS.get(lang)
    if not pat or not pat.match(t):
        return False
    # 整条都是拟声就直接丢，不看时长：whisper 会把 6 秒的 "Ahh..." 当成一条，
    # 以前按时长门槛判断，这类被拉长的拟声反而漏网。
    return True


def keep_segment(seg, lang, cfg):
    """丢掉「纯喘息」和「没话说却冒出来的噪声字幕」。

    以前只看 `no_speech_prob`：超过阈值就整段扔。这个概率是 whisper 自己报的
    「这段没人说话」，在音乐铺底、喘息多、人声偏轻的素材上完全不可靠——
    实测 30 分钟英文片，66 段被判 >0.6 全部丢掉，正好丢了 516 秒真台词
    （`No, sweetie, I want to go all the way.` 这种整句）。
    现在要求两个信号同时成立才丢：文本短 + 模型说没人说话。
    带完整句子的段落一律保留，宁可多留一条噪声字幕，不许吃台词。
    """
    if cfg.get("dropNonSpeech") is False:
        return True
    txt = (seg.text or "").strip()
    if not txt:
        return False
    dur = float(seg.end) - float(seg.start)
    if is_filler(txt, lang, dur):
        return False
    no_speech = float(getattr(seg, "no_speech_prob", 0.0) or 0.0)
    if no_speech > float(cfg.get("noSpeechThreshold") or 0.6) and len(norm(txt)) < 12:
        return False
    return True


def read_wav16k(path: Path):
    import wave
    import numpy as np
    with wave.open(str(path), "rb") as w:
        assert w.getsampwidth() == 2 and w.getframerate() == 16000
        ch, raw = w.getnchannels(), w.readframes(w.getnframes())
    data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    return data.reshape(-1, ch).mean(axis=1) if ch > 1 else data


def resplit_long_cues(video, od, cfg, model, audio, cues, want, off=0.0,
                      max_windows=3, budget=150.0, min_sec=30.0):
    """whisper 偶尔把几十上百秒的音频压成一句短话（"250.6→360.1 やば、深いすぎる"）。

    split_long 只能切时长、切不开内容，throttle 又只把显示截到 6 秒，
    于是那 100 秒的中间是真的没有字幕。这里对这类窗口把音频就地再切一扁，
    用更紧的 VAD（120 ms 静音、0.35 阈值）重转，转出更多内容才替换。

    成本控制：只处理超过 min_sec 的段，长的先做，最多 max_windows 个窗口、
    总共 budget 秒音频。977 实测原阈值（16 秒起、预算 300 秒）会命中 6 个窗口、
    吃掉 8 分钟，而多出来的多数是几秒钟的碎片——不值。
    重转过的窗口记在 asr.resplit.json 里，重跑不再花第二遍时间。
    """
    max_cue = float(cfg.get("maxCue") or 8.0)
    marker = od / "asr.resplit.json"
    try:
        seen = set(json.loads(marker.read_text(encoding="utf-8")).get("windows", []))
    except Exception:
        seen = set()

    def key_of(s, e):
        return "%.1f-%.1f" % (s, e)

    cands = []
    for idx, (s, e, t) in enumerate(cues):
        dur = e - s
        if dur < min_sec:
            continue
        key = key_of(s, e)
        if key in seen:
            continue
        chars = len(norm(t))
        if chars / dur >= 2.0:
            continue
        cands.append((dur, idx, s, e, t, key))
    cands.sort(reverse=True)  # 最长的先做：收益最大，预算先用在这里
    fixed, spent, done = {}, 0.0, []
    for (dur, idx, s, e, t, key) in cands:
        if len(done) >= max_windows or spent + dur > budget:
            continue
        a = int(max(0.0, s - off) * 16000)
        b = int(max(0.0, e - off) * 16000)
        if b - a < 16000 or b > len(audio):
            continue
        try:
            part, _info = model.transcribe(
                audio[a:b], language=None if want in (None, "", "auto") else want,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 120, "threshold": 0.35},
                beam_size=5, condition_on_previous_text=False)
            piece = []
            for seg in part:
                # 原路径有拟声/无语音过滤，这里漏掉的话うぅん・ん・あああ会成群写进去
                if not keep_segment(seg, want, cfg):
                    continue
                txt = (seg.text or "").strip()
                if not txt:
                    continue
                piece.extend(split_long(round(seg.start + s, 2), round(seg.end + s, 2), txt, max_cue))
        except Exception as exc:
            log("[asr] resplit %.1f-%.1f failed: %s" % (s, e, exc))
            continue
        spent += dur
        done.append(key)
        got = sum(len(norm(x[2])) for x in piece)
        if len(piece) > 1 and got > len(norm(t)) * 1.2:
            fixed[s] = piece
            log("[asr] resplit %.1f-%.1f: 1 cue %d 字 -> %d cue %d 字"
                % (s, e, len(norm(t)), len(piece), got))
        else:
            # 重转也没多出来：记下别再花第二遍，但别当成"修好了"
            log("[asr] resplit %.1f-%.1f: no more text, keeping original" % (s, e))
    if not done:
        return cues
    out = []
    for (s, e, t) in cues:
        out.extend(fixed.get(s) or [(s, e, t)])
    try:
        marker.write_text(json.dumps({"windows": sorted(seen | set(done))}, ensure_ascii=False),
                          encoding="utf-8")
    except Exception:
        pass
    return out


def merge_blocks(regions, dur, pad=0.25, join_gap=0.4, max_block=25.0):
    """把 VAD 给的语音区间垫边、合并、切成 ≤max_block 秒的块（纯数学，好测）。"""
    out = []
    for s0, e0 in regions:
        s = max(0.0, s0 - pad)
        e = min(dur, e0 + pad)
        if e - s < 0.2:
            continue
        if out and s - out[-1][1] <= join_gap:
            out[-1] = (out[-1][0], e)
        else:
            out.append((s, e))
    blocks = []
    for s, e in out:
        while e - s > max_block:
            blocks.append((round(s, 3), round(s + max_block, 3)))
            s += max_block
        if e - s > 0.1:
            blocks.append((round(s, 3), round(e, 3)))
    return blocks


def _is_cjk(text):
    return bool(re.search(r"[\u3040-\u30ff\u4e00-\u9fff]", text or ""))


def group_words(words, base=0.0, max_cue=6.0, cjk_chars=18, latin_chars=42):
    """按词级时间戳重新切行：一行一意，不把一个词劈到两行。

    whisper 给的 segment 是按算法窗口切的，切点常落在句子中间（"超能/力"、"The" / "suite"）。
    打开 word_timestamps 后每个词都有精确起止，这里自己组行：
    到句末标点就断；没标点则按"一条不超过 18 个汉字 / 42 个拉丁字符、时长不超过 max_cue"断。
    """
    lines, cur = [], []

    def join(ws):
        parts = [w.word for w in ws if (w.word or "").strip()]
        if not parts:
            return ""
        if any(_is_cjk(p) for p in parts):
            return "".join(parts).strip()
        return " ".join(p.strip() for p in parts).strip()

    for w in words:
        t = w.word or ""
        if not t.strip():
            continue
        if cur:
            chars = sum(len(x.word.strip()) for x in cur) + len(t.strip())
            limit = cjk_chars if _is_cjk(t) else latin_chars
            if (w.end - cur[0].start) > max_cue or chars > limit:
                # 断行优先落在顿号/逗号处：日文是字符级 token，
                # 按字数硬切会把「水をあた|えてはならない」劈成两半
                cut = None
                for k in range(len(cur) - 1, max(-1, len(cur) - 8), -1):
                    if cur[k].word.strip().endswith(("、", "，", ",", ";", "；", "：", ":")):
                        cut = k + 1
                        break
                if cut and 0 < cut < len(cur):
                    lines.append(cur[:cut])
                    cur = cur[cut:]
                else:
                    lines.append(cur)
                    cur = []
        cur.append(w)
        if t.strip().endswith(("。", "！", "？", ".", "!", "?", "…", "」", "』", "”")):
            lines.append(cur)
            cur = []
    if cur:
        lines.append(cur)
    out = []
    for c in lines:
        text = join(c)
        if text:
            out.append((round(c[0].start + base, 2), round(max(c[-1].end, c[0].start + 0.4) + base, 2), text))
    return out


def cues_from_segment(seg, base=0.0, max_cue=6.0):
    """一个 segment → 若干条字幕。有词级时间戳就按词切，没有就退回按字数比例切。"""
    words = getattr(seg, "words", None)
    if words:
        got = group_words(words, base=base, max_cue=max_cue)
        if got:
            return got
    txt = (seg.text or "").strip()
    if not txt:
        return []
    return split_long(round(seg.start + base, 2), round(seg.end + base, 2), txt, max_cue)


def vad_blocks(audio, min_silence_ms=300, threshold=0.5, pad=0.25, join_gap=0.4, max_block=25.0):
    """把音频切成「只含语音」的块，每块带 pad 秒前后垫。

    用途见 do_asr 的 vad 分支：不把整段长音频一次性交给 whisper，避免它整窗跳过。
    """
    from faster_whisper.vad import VadOptions, get_speech_timestamps
    dur = len(audio) / 16000.0
    raw = get_speech_timestamps(
        audio, VadOptions(min_silence_duration_ms=min_silence_ms, threshold=threshold))
    return merge_blocks([(r["start"] / 16000.0, r["end"] / 16000.0) for r in raw], dur,
                        pad=pad, join_gap=join_gap, max_block=max_block)


def drop_repeats(cues, window=90.0, min_len=12):
    """去掉 90 秒内原样复读的条目。

    whisper 在音乐/喘息为主的片段上会循环复读：实测一段 61 秒的窗口里
    「No, sweetie, I want to go all the way.」在 1129 和 1147 各出一次，
    翻出来就是同一句字幕连播两遍。只比对长度 ≥min_len 的规范化文本，
    短句（"No!" "What?"）是正常重复，不动。
    """
    kept, recent = [], []
    for (s, e, t) in cues:
        key = norm(t)
        if len(key) >= min_len:
            recent = [(ss, kk) for ss, kk in recent if s - ss <= window]
            if any(kk == key for _ss, kk in recent):
                log("[asr] dropped repeat at %.1fs: %s" % (s, t[:40]))
                continue
            recent.append((s, key))
        kept.append((s, e, t))
    return kept


def do_asr(video: Path, od: Path, cfg, lang, model_name, start=None, end=None, vad=None):
    from faster_whisper import WhisperModel

    src = video
    if cfg.get("separate"):
        try:
            src = extras.separate_vocals(sys.modules[__name__], video, od)
            log("[asr] vocals separated ->", src)
        except Exception as exc:
            log("[asr] separation skipped:", exc)
    wav = od / "audio16k.wav"
    wcmd = [ffmpeg_exe(cfg), "-hide_banner", "-loglevel", "error", "-y"]
    if start:
        wcmd += ["-ss", str(start)]
    wcmd += ["-i", str(src)]
    if end and end > (start or 0):
        wcmd += ["-t", str(end - (start or 0))]
    wcmd += ["-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(wav)]
    run(wcmd)
    audio = read_wav16k(wav)

    vroot = cfg.get("modelRoot") or str(Path.home() / ".dsh" / "whisper-models")
    Path(vroot).mkdir(parents=True, exist_ok=True)

    want = lang if lang not in (None, "", "auto") else None
    prob = 1.0
    if want is None:
        want, prob = detect_lang(audio, vroot, cfg)
        if want in (None, "", "auto") or prob < 0.4:
            # 判不准就别硬指定：拿 nn/en 这类结果去强制解码，整片都是错的。
            # 0.4 以上还是信 top-1：实测一部纯英文片只给到 0.58，
            # 卡在 0.6 会让它退化成"每 30 秒自己猜"，既慢又容易中途漂移。
            log("[asr] language uncertain (%s %.2f), letting whisper decide per segment" % (want, prob))
            want, prob = None, 0.0
    picked, why = pick_model(want, prob, cfg, vroot)
    if model_name and cfg.get("autoModel") is False:
        picked = model_name
    log("[asr] lang=%s(%.2f) model=%s (%s) threads=%s" % (want, prob, picked, why, cfg.get("threads")))
    if not model_ready(vroot, picked):
        # 没有模型就别往下走：WhisperModel 会去联网下载，在国内只会挂到超时
        return {"status": "skipped", "reason": "model-missing", "model": picked,
                "hint": "语音模型 %s 没有下载（small 464 MB，medium 1.46 GB）。"
                        "打开面板的「环境体检」，点对应模型的下载按钮。" % picked}
    model = load_whisper(picked, vroot, cfg)
    use_vad = bool(cfg.get("vad", True)) if vad is None else bool(vad)
    # 日语连读多，静音阈值放短些，少把一句话劈成两半
    vad_params = {"min_silence_duration_ms": 200 if want == "ja" else 300, "threshold": 0.5}
    off = start or 0.0
    cues = []
    seen = 0
    dropped = 0
    audio_dur = len(audio) / 16000.0
    progress("asr", 0, round(audio_dur, 1))
    pause_file = od / "PAUSE"
    chunk = float(cfg.get("chunk") or 0)
    lang_arg = None if want in (None, "", "auto") else want
    # 词级时间戳会让识别慢约 8%，但换来自定义的切行（不把词劈开、到句号就断）
    use_words = cfg.get("wordTimestamps") is not False

    mode = str(cfg.get("asrMode") or "vad").lower()
    cov_base = audio_dur
    if vad is False:
        # 调用方明确要求关掉 VAD：这时按区间切块就自相矛盾了，退回固定分块
        mode = "chunk" if chunk > 0 else "full"

    if mode == "vad":
        # 按 VAD 语音区间切块解码。why：整段长音频交给 whisper 时，它会对某些
        # 30 秒窗口自己判"没人说话"然后整窗跳过——实测一部 30 分钟英文片因此丢了
        # 1012 秒台词（`No, sweetie, I want to go all the way.` 这种整句）。
        # 把每块裁成"纯语音 + 0.25 秒垫"再解码，模型没有机会跳过。
        ckpt_path = od / "asr.chunks.json"
        st = None
        try:
            prev = json.loads(ckpt_path.read_text(encoding="utf-8"))
            if prev.get("mode") == "vad":
                st = prev
        except Exception:
            st = None
        blocks = vad_blocks(audio, min_silence_ms=200 if want == "ja" else 300)
        speech = sum(e - s for s, e in blocks)
        log("[asr] VAD 切块 %d 个，语音 %.0f 秒 / 音频 %.0f 秒" % (len(blocks), speech, audio_dur))
        # 覆盖率的分母改成"VAD 判定的语音秒数"，不是全片时长。
        # 用全片时长会把"本来就没多少语音"的片子算成覆盖不足，
        # 进而触发一次昂贵且必然无用的关 VAD 重跑（977 就这么被重跑了整片）。
        cov_base = speech or audio_dur
        done_n = int(st.get("done") or 0) if st else 0
        cues = [(c[0], c[1], c[2]) for c in (st.get("cues") or [])] if st else []
        if done_n:
            log("[asr] 从第 %d 块继续（共 %d 块）" % (done_n + 1, len(blocks)))
        for i in range(done_n, len(blocks)):
            if pause_file.exists():
                write_srt(cues, srt_path(video, od))
                ckpt_path.write_text(json.dumps({"mode": "vad", "done": i, "cues": cues},
                                                ensure_ascii=False), encoding="utf-8")
                return {"status": "paused", "engine": "asr", "srt": str(srt_path(video, od)),
                        "cues": len(cues), "doneSeconds": round(blocks[i][0], 1),
                        "note": "已暂停；再次调用会在断点继续"}
            bs, be = blocks[i]
            clip = audio[int(bs * 16000): int(be * 16000)]
            if len(clip) < 1600:
                continue
            part, _info = model.transcribe(clip, language=lang_arg, vad_filter=False,
                                           beam_size=5, condition_on_previous_text=False,
                                           word_timestamps=use_words)
            for s in part:
                if not keep_segment(s, want, cfg):
                    dropped += 1
                    continue
                cues.extend(cues_from_segment(s, base=bs + off,
                                              max_cue=float(cfg.get("maxCue") or 8.0)))
            progress("asr", round(min(be, audio_dur), 1), round(audio_dur, 1))
            if (i + 1) % 5 == 0 or i + 1 == len(blocks):
                write_srt(cues, srt_path(video, od))
                ckpt_path.write_text(json.dumps({"mode": "vad", "done": i + 1, "cues": cues},
                                                ensure_ascii=False), encoding="utf-8")
        progress("asr", round(audio_dur, 1), round(audio_dur, 1))
    elif chunk > 0:
        # 分块转写：每块结束写一次 srt 并落 checkpoint，块与块之间响应暂停。
        ckpt_path = od / "asr.chunks.json"
        try:
            done = json.loads(ckpt_path.read_text(encoding="utf-8"))
        except Exception:
            done = {"cues": [], "doneSeconds": 0.0}
        cues = [(c[0], c[1], c[2]) for c in done.get("cues", [])]
        pos = float(done.get("doneSeconds") or 0.0)
        while pos < audio_dur:
            if pause_file.exists():
                write_srt(cues, srt_path(video, od))
                ckpt_path.write_text(json.dumps({"cues": cues, "doneSeconds": pos}, ensure_ascii=False),
                                     encoding="utf-8")
                return {"status": "paused", "engine": "asr", "srt": str(srt_path(video, od)),
                        "cues": len(cues), "doneSeconds": round(pos, 1),
                        "note": "已暂停；再次调用会在断点继续"}
            end_at = min(audio_dur, pos + chunk)
            a, b = int(pos * 16000), int(end_at * 16000)
            part, _info = model.transcribe(audio[a:b], language=lang_arg,
                                           vad_filter=use_vad,
                                           vad_parameters=vad_params if use_vad else None,
                                           beam_size=5, condition_on_previous_text=False,
                                           word_timestamps=use_words)
            for s in part:
                if not keep_segment(s, want, cfg):
                    dropped += 1
                    continue
                cues.extend(cues_from_segment(s, base=pos + off,
                                              max_cue=float(cfg.get("maxCue") or 8.0)))
            pos = end_at
            write_srt(cues, srt_path(video, od))
            ckpt_path.write_text(json.dumps({"cues": cues, "doneSeconds": pos}, ensure_ascii=False),
                                 encoding="utf-8")
            progress("asr", round(min(pos, audio_dur), 1), round(audio_dur, 1))
        progress("asr", round(audio_dur, 1), round(audio_dur, 1))
    else:
        progress("asr", 0, round(audio_dur, 1))
        segs, inf = model.transcribe(audio, language=lang_arg, vad_filter=use_vad,
                                     vad_parameters=vad_params if use_vad else None,
                                     beam_size=5, condition_on_previous_text=False,
                                     word_timestamps=use_words)
        for s in segs:
            seen += 1
            if not keep_segment(s, want, cfg):
                dropped += 1
                continue
            cues.extend(cues_from_segment(s, base=off, max_cue=float(cfg.get("maxCue") or 8.0)))
            if seen % 10 == 0:
                progress("asr", round(min(s.end, audio_dur), 1), round(audio_dur, 1))
        progress("asr", round(audio_dur, 1), round(audio_dur, 1))
    if cues and len(audio) and cfg.get("resplitLong") is not False:
        cues = resplit_long_cues(video, od, cfg, model, audio, cues, want, off=off)
    if cues and cfg.get("dropRepeats") is not False:
        before = len(cues)
        cues = drop_repeats(cues)
        if len(cues) != before:
            log("[asr] dropped %d repeated cue(s)" % (before - len(cues)))
    if dropped:
        log("[asr] dropped %d segment(s) as non-speech/filler" % dropped)
    srt = write_srt(cues, srt_path(video, od))
    covered = sum(max(0.0, e - s) for s, e, _ in sorted(cues))
    return {"status": "applied", "engine": "asr", "srt": str(srt), "cues": len(cues),
            "language": want, "langProb": round(prob, 3), "model": picked, "dropped": dropped,
            "mode": mode,
            "coverage": round(covered / cov_base, 3) if cov_base else 0.0,
            "audioSeconds": round(audio_dur, 1),
            "speechSeconds": round(cov_base, 1) if mode == "vad" else None,
            "speechRatio": round(speech_activity(audio), 3)}


# ---------------- OCR ----------------
def cjk_count(s):
    return len(re.findall(r"[\u3040-\u30ff\u4e00-\u9fff]", s))


class RapidCJK:
    name = "rapid-ch"

    def __init__(self, box_score=0.55):
        from rapidocr_onnxruntime import RapidOCR
        self.eng = RapidOCR(use_cls=True, det_limit_side_len=736, det_limit_type="max")
        self.box_score = box_score

    def __call__(self, img):
        res, _ = self.eng(img)
        if not res:
            return "", 0.0
        res = sorted(res, key=lambda r: min(p[1] for p in r[0]))
        # 汉字或拉丁字母都算有效文本，否则英文/数字字幕会被整条丢掉
        keep = [(t, s) for _, t, s in res if s >= self.box_score
                and (cjk_count(t) >= 1 or len(re.findall(r'[A-Za-z0-9]', t)) >= 3)]
        if not keep:
            return "", 0.0
        return "".join(t for t, _ in keep), float(sum(s for _, s in keep) / len(keep))


class JapanCRNN:
    name = "japan-crnn"
    H = 32

    def __init__(self, model: Path, dic: Path, box_score=0.5):
        from rapidocr_onnxruntime import RapidOCR
        import onnxruntime as ort
        self.det = RapidOCR(use_rec=False, use_cls=False, det_limit_side_len=736, det_limit_type="max")
        so = ort.SessionOptions()
        so.log_severity_level = 3
        self.sess = ort.InferenceSession(str(model), providers=["CPUExecutionProvider"], sess_options=so)
        self.iname = self.sess.get_inputs()[0].name
        self.chars = ["<blank>"] + [c for c in Path(dic).read_text(encoding="utf-8").split("\n") if c] + [" "]
        self.box_score = box_score

    def _prep(self, img):
        import cv2
        h, w = img.shape[:2]
        rw = min(320 * 4, max(1, int(round(self.H * w / h))))
        im = cv2.resize(img, (rw, self.H), interpolation=cv2.INTER_CUBIC).astype("float32")
        return (((im.transpose(2, 0, 1) / 255.0) - 0.5) / 0.5)[None, ...]

    def __call__(self, img):
        boxes, _ = self.det.text_det(img)
        if boxes is None:
            return "", 0.0
        txts, scores = [], []
        for box in sorted(boxes, key=lambda b: b[:, 1].min()):
            x0, y0 = int(box[:, 0].min()), int(box[:, 1].min())
            x1, y1 = int(box[:, 0].max()), int(box[:, 1].max())
            crop = img[max(0, y0 - 2):y1 + 2, max(0, x0 - 2):x1 + 2]
            if crop.size == 0 or crop.shape[0] < 8:
                continue
            out = self.sess.run(None, {self.iname: self._prep(crop)})[0][0]
            idx, probs = out.argmax(1), out.max(1)
            buf, conf, prev = [], [], None
            for i, p in zip(idx, probs):
                if i and i != prev:
                    buf.append(self.chars[i] if i < len(self.chars) else "")
                    conf.append(float(p))
                prev = i
            if buf:
                txts.append("".join(buf))
                scores.append(sum(conf) / len(conf))
        if not txts:
            return "", 0.0
        return "".join(txts), float(sum(scores) / len(scores))


def norm(s):
    return re.sub(r"[\s　]+", "", s)


def similar(a, b):
    a, b = norm(a), norm(b)
    return SequenceMatcher(None, a, b).ratio() if a and b else 0.0


def merge_items(items, thresh=0.55, gap=2.5):
    cues = []
    for t, txt, sc in items:
        if not norm(txt):
            continue
        if cues and t - cues[-1]["last"] <= gap and similar(cues[-1]["text"], txt) >= thresh:
            c = cues[-1]
            c["last"], c["end"] = t, t
            if sc > c["score"]:
                c["score"], c["text"] = sc, txt
        else:
            cues.append({"start": t, "end": t, "last": t, "text": txt, "score": sc})
    out = []
    for c in cues:
        if out and similar(out[-1]["text"], c["text"]) >= 0.85 and c["start"] - out[-1]["end"] <= gap:
            out[-1]["end"] = max(out[-1]["end"], c["end"])
            if c["score"] > out[-1]["score"]:
                out[-1]["text"] = c["text"]
            continue
        out.append(c)
    return [(c["start"], max(c["end"], c["start"] + 1.2), c["text"], c["score"]) for c in out]


def clean_cues(cues, lang, drop_kana=0.30):
    keep = []
    texts = [c[2] for c in cues]
    for i, c in enumerate(cues):
        txt = c[2]
        n = norm(txt)
        if lang == "zh":
            kana = len(re.findall(r"[\u3040-\u30ff]", txt))
            if cjk_count(txt) and kana / cjk_count(txt) > drop_kana:
                continue
        dup = False
        for j in (i - 1, i + 1):
            if 0 <= j < len(texts):
                other = norm(texts[j])
                if other and n and len(other) > len(n) and (n in other or similar(other, n) >= 0.55):
                    dup = True
                    break
        if not dup:
            keep.append(c)
    return keep


def sample_band(video: Path, od: Path, cfg, interval, crop, start, end, band=None):
    import cv2
    tmp = od / "_band"
    tmp.mkdir(parents=True, exist_ok=True)
    for p in tmp.glob("*.jpg"):
        p.unlink()
    if band:
        y0, y1 = band
        vf = "fps=1/%s,crop=iw:ih*%s:0:ih*%s" % (str(interval).rstrip("0").rstrip(".") or "1",
                                                 round(y1 - y0, 4), round(y0, 4))
    else:
        vf = "fps=1/%s,crop=iw:ih*%s:0:ih*%s" % (str(interval).rstrip("0").rstrip(".") or "1",
                                                 crop, round(1 - crop, 4))
    cmd = [ffmpeg_exe(cfg), "-hide_banner", "-loglevel", "error", "-y"]
    if start:
        cmd += ["-ss", str(start)]
    cmd += ["-i", str(video)]
    if end and end > (start or 0):
        cmd += ["-t", str(end - (start or 0))]
    cmd += ["-vf", vf, "-q:v", "2", str(tmp / "b_%05d.jpg")]
    run(cmd)
    return sorted(tmp.glob("b_*.jpg"))


_ENGINE_CACHE = {}


def make_engine(lang, cfg):
    """引擎按语言复用：构造函数要加载 ONNX 模型，补洞时 8 个空档各建一次纯属浪费。"""
    key = (lang or "zh",
           str(cfg.get("ocrJpModel") or ""), str(cfg.get("ocrJpDict") or ""))
    if key in _ENGINE_CACHE:
        return _ENGINE_CACHE[key]
    if lang == "ja":
        eng = JapanCRNN(Path(cfg["ocrJpModel"]), Path(cfg["ocrJpDict"]))
    else:
        eng = RapidCJK()
    _ENGINE_CACHE[key] = eng
    return eng


def do_ocr(video: Path, od: Path, cfg, lang, interval, crop, start, end, min_score,
           band_auto=False, band=None):
    import cv2
    box = band
    if box is None and band_auto:
        got = extras.detect_band(sys.modules[__name__], video, od, samples=6)
        log("[ocr] band detect:", got)
        if got.get("ok"):
            box = tuple(got["band"])
    log("[ocr] band %s" % (("%.3f,%.3f" % box) if box else ("crop=%.2f（下 %.0f%%）" % (crop, crop * 100))))
    frames = sample_band(video, od, cfg, interval, crop, start, end, band=box)
    if not frames:
        return {"status": "failed", "reason": "no-frames"}
    base = start or 0.0
    times = [base + (i + 1) * interval for i in range(len(frames))]

    if lang == "auto":
        ckey = str(video)
        if ckey in _OCR_LANG_CACHE:
            lang = _OCR_LANG_CACHE[ckey]
            log("[ocr] auto cached %s" % lang)
        else:
            # 抽样点从 4 个扩到 8 个：字幕只覆盖半片时，4 个点经常全落在空白帧上，
            # 两个引擎都拿到 0 分，于是无信息地默认成 zh。
            # 判定只比置信度：日文 CRNN 认英文字幕时"认出"的帧数反而更多。
            import numpy as np
            n = len(frames)
            probe_idx = sorted({max(0, min(n - 1, round(i * (n - 1) / 7.0))) for i in range(8)}) if n > 8 else list(range(n))
            hits, scores = {}, {}
            for name in ("zh", "ja"):
                eng = make_engine(name, cfg)
                got = []
                for i in probe_idx:
                    img = extras.imread_any(frames[i])
                    if img is None:
                        continue
                    txt, sc = eng(img)
                    if norm(txt):
                        got.append(sc)
                hits[name] = len(got)
                scores[name] = float(np.mean(got)) if got else 0.0
                log("[ocr] auto probe %s frames=%d/%d score=%.2f" % (name, hits[name], len(probe_idx), scores[name]))
            if max(hits.values()) == 0:
                lang = "zh"
                log("[ocr] auto picked zh (probe frames had no text, default)")
            elif scores["ja"] > scores["zh"] + 0.05:
                # 只比置信度，不比认出字的帧数：日文 CRNN 去认英文字幕也能"认出"一堆
                # 乱码（02a8r!ち。），帧数反而更多，分数才是诚实的那个信号。
                lang = "ja"
                log("[ocr] auto picked ja (score ja=%.2f zh=%.2f, frames ja=%d zh=%d)"
                    % (scores["ja"], scores["zh"], hits["ja"], hits["zh"]))
            else:
                lang = "zh"
                log("[ocr] auto picked zh (score ja=%.2f zh=%.2f, frames ja=%d zh=%d)"
                    % (scores["ja"], scores["zh"], hits["ja"], hits["zh"]))
            _OCR_LANG_CACHE[ckey] = lang

    eng = make_engine(lang, cfg)
    items = []
    progress("ocr", 0, len(frames), {"lang": lang, "engine": eng.name})
    for i, f in enumerate(frames):
        img = extras.imread_any(f)
        if img is None:
            continue
        txt, sc = eng(img)
        # 水印（@GasprArt 这种）会和台词粘在同一个文本框里。补洞路径洗过，
        # 整片 OCR 路径以前没洗，于是成品里带着作者签名。
        txt = strip_watermark(txt)
        if sc >= min_score and norm(txt) and not looks_like_ocr_junk(txt):
            items.append((times[i], txt.strip(), sc))
        if (i + 1) % 10 == 0 or i + 1 == len(frames):
            progress("ocr", i + 1, len(frames), {"lang": lang, "cues": len(items)})

    cues = clean_cues(merge_items(items), lang)
    flat = []
    for s, e, t, sc in cues:
        for ss, ee, tt in split_long(s, e, t, float(cfg.get("maxCue") or 8.0)):
            flat.append((ss, ee, tt, sc))
    cues = flat
    srt = write_srt([(s, e, t) for s, e, t, _ in cues], srt_path(video, od))
    suspect = [{"start": round(s, 2), "text": t, "score": round(sc, 2)}
               for s, e, t, sc in cues if sc < float(cfg.get("ocrSuspectScore") or 0.62)]
    if suspect:
        write_srt([(x["start"], x["start"] + 1.5, x["text"]) for x in suspect], od / "ocr.suspect.srt")
    covered = sum(max(0.0, e - s) for s, e, _t, _sc in cues)
    duration = float(probe(video)["duration"] or 0)
    result = {"status": "applied", "engine": eng.name, "lang": lang, "srt": str(srt),
              "frames": len(frames), "cues": len(cues), "suspect": len(suspect),
              "coverage": round(covered / duration, 3) if duration else 0.0,
              "suspectSrt": str(od / "ocr.suspect.srt") if suspect else None}
    # 可疑比例过高时，额外给一张字幕条拼图作为退路（模型能直接读图，不依赖 OCR）
    ratio = (len(suspect) / len(cues)) if cues else 0.0
    if cues and ratio >= float(cfg.get("ocrFallbackRatio") or 0.15):
        try:
            strip = do_strip(video, od, cfg, start or 0, end, 24, max(2.0, interval * 3),
                             (band[0], band[1]) if band else None)
            result["stripFallback"] = strip.get("image")
            result["stripReason"] = "低置信度占 %.0f%%，已生成字幕条可直接读图" % (ratio * 100)
        except Exception as exc:
            log("[ocr] strip fallback failed:", exc)
    return result


# ---------------- 字幕条拼图 ----------------
def do_strip(video: Path, od: Path, cfg, t_from, t_to, max_strips, step, band):
    import cv2
    import numpy as np

    info = probe(video)
    dur = info["duration"]
    t_to = min(t_to if t_to else dur, dur)
    n = max(1, min(int(max_strips), int((t_to - t_from) / max(0.2, step)) or 1))
    times = [round(t_from + i * step, 2) for i in range(n) if t_from + i * step <= t_to]
    y0, y1 = band if band else (0.70, 0.98)
    tiles = []
    for t in times:
        out = od / ("_strip_%s.jpg" % str(t).replace(".", "_"))
        run([ffmpeg_exe(cfg), "-hide_banner", "-loglevel", "error", "-y", "-ss", str(t),
             "-i", str(video), "-frames:v", "1",
             "-vf", "crop=iw:ih*%.4f:0:ih*%.4f,scale=960:-2" % (y1 - y0, y0), "-q:v", "2", str(out)])
        img = extras.imread_any(out)
        if img is None:
            continue
        tiles.append((t, img))
        out.unlink(missing_ok=True)
    if not tiles:
        return {"status": "failed", "reason": "no-frames"}
    h = max(im.shape[0] for _, im in tiles)
    width = max(im.shape[1] for _, im in tiles)
    pad = 6
    canvas = np.full((len(tiles) * (h + pad) + pad, width, 3), 255, np.uint8)
    for i, (t, im) in enumerate(tiles):
        y = pad + i * (h + pad)
        canvas[y:y + im.shape[0], :im.shape[1]] = im
        cv2.putText(canvas, "%d:%05.1f" % (int(t // 60), t % 60), (8, y + 22),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 0, 255), 1, cv2.LINE_AA)
    img_path = od / "subtitle_strip.jpg"
    cv2.imwrite(str(img_path), canvas, [cv2.IMWRITE_JPEG_QUALITY, 82])
    return {"status": "applied", "engine": "strip", "image": str(img_path),
            "strips": len(tiles), "times": times, "band": [y0, y1]}


# ---------------- 编排 ----------------
def quality_gate(step, result, video: Path, min_cues=3, min_cover=0.15):
    """auto 模式下判断要不要继续降级。

    条数和覆盖率是两回事：一条十分钟的游戏录屏可能只有最后几句话有对白，
    覆盖率天然很低，但字幕本身是对的。所以条数够多（≥5）时不再用覆盖率否决。
    """
    srt = result.get("srt")
    if not srt or not Path(srt).exists():
        return False, "no-srt"
    cues = parse_srt(Path(srt))
    dur = probe(video)["duration"] or 0
    covered = sum(max(0.0, e - s) for s, e, _ in cues)
    cover = (covered / dur) if dur else 0.0
    if dur > 60 and len(cues) < min_cues:
        return False, "too-few-cues(%d)" % len(cues)
    if cover < min_cover and len(cues) < 5:
        return False, "coverage-%.0f%%" % (cover * 100)
    return True, "ok"


def speech_activity(audio, frame=0.02, ratio=0.05):
    """粗略的语音活跃度：高于峰值一定比例的帧占多大比重。

    用来区分「这一段真的没人说话」和「VAD 把低音量语音切掉了」——
    前者关 VAD 重跑也是白跑。
    """
    try:
        import numpy as np
    except Exception:
        return 0.0
    n = int(16000 * frame)
    if n < 16 or len(audio) < n * 8:
        return 0.0
    usable = len(audio) // n * n
    frames = np.asarray(audio[:usable]).reshape(-1, n)
    rms = np.sqrt((frames ** 2).mean(axis=1))
    peak = float(rms.max() or 0)
    if peak <= 0:
        return 0.0
    return float((rms > peak * ratio).sum()) / float(len(rms))


def maybe_retry_without_vad(video: Path, od: Path, cfg, args, r):
    """覆盖率太低就关掉 VAD 再跑一遍。

    VAD 会把低音量的气声整段判成"没人说话"直接跳过，气声多的素材因此漏掉大量台词。
    关掉 VAD 慢很多（7 分钟片从 4 分钟涨到 25 分钟），所以只在第一遍覆盖率不达标时兜底。
    """
    if cfg.get("autoRetryVad") is False:
        return r
    if r.get("status") != "applied":
        return r
    if r.get("mode") == "vad":
        # 已经按 VAD 切过块了，覆盖率的分母也是"语音秒数"。
        # 这时再关 VAD 重跑一遍没有意义：漏掉的部分 VAD 本来就没当它是语音。
        return r
    cover = float(r.get("coverage") or 0)
    dur = float(r.get("audioSeconds") or 0)
    limit = float(cfg.get("asrMinCoverage") or 0.3)
    if cover >= limit or dur < 60:
        return r
    # 素材本身就没多少语音（录屏、纯音乐、大段静音）：关 VAD 也不会变出对白。
    # 注意 speech_activity 是能量判据，录屏里的音乐/噪声会让它虚高
    # （实测 11 分钟英文录屏 activity=0.60，实际只有最后 100 秒有人说话），
    # 所以再叠一条时长上限：超过 10 分钟的片子不做这种重转，
    # 关 VAD 解 657 秒要 20 分钟以上，收益是 0。
    activity = float(r.get("speechRatio") or 0)
    if activity < 0.25:
        log("[asr] speech activity %.0f%%, treated as sparse audio, skip no-VAD retry"
            % (activity * 100))
        return {**r, "note": "sparse-audio:skip-retry"}
    if dur > 600:
        log("[asr] %.0f s too long for a no-VAD retry (limit 600 s), keeping the VAD pass" % dur)
        return {**r, "note": "long-audio:skip-retry"}
    log("[asr] coverage %.0f%% < %.0f%%, retrying without VAD" % (cover * 100, limit * 100))
    srt_path_now = Path(r["srt"])
    backup = None
    try:
        backup = srt_path_now.with_name(srt_path_now.stem + ".vad-backup.srt")
        backup.write_bytes(srt_path_now.read_bytes())
    except OSError:
        backup = None
    try:
        (od / "asr.chunks.json").unlink()
    except OSError:
        pass
    r2 = do_asr(video, od, cfg, args.lang_asr, args.model, args.start, args.end, vad=False)
    cover2 = float(r2.get("coverage") or 0) if r2.get("status") == "applied" else 0.0
    if r2.get("status") == "applied" and cover2 > cover + 0.02:
        log("[asr] no-VAD coverage %.0f%%, keeping it" % (cover2 * 100))
        return {**r2, "note": "auto-retry:no-vad"}
    if backup is not None and backup.exists():
        try:
            srt_path_now.write_bytes(backup.read_bytes())
        except OSError:
            pass
    log("[asr] no-VAD coverage %.0f%%, kept the VAD version" % (cover2 * 100))
    return {**r, "note": "auto-retry:kept-vad"}


def probe_hard_sub(video: Path, od: Path, cfg, lang, crop, samples=8):
    """抽几帧看画面底部有没有稳定的硬字幕，决定要不要走 OCR 而不是音频。

    只看底部字幕带：命中判据是「识别出 ≥4 个字且置信度 ≥0.6」，
    返回命中比例，调用方按 60% / 20% 两档决定纯 OCR、混合还是纯语音。
    """
    try:
        import cv2
    except Exception as exc:
        log("[probe] cv2 unavailable:", exc)
        return {"frames": 0, "hits": 0, "ratio": 0.0, "samples": []}
    dur = float(probe(video)["duration"] or 0)
    if dur < 30:
        return {"frames": 0, "hits": 0, "ratio": 0.0, "samples": []}
    engine_lang = "ja" if lang == "ja" else "zh"
    try:
        eng = make_engine(engine_lang, cfg)
    except Exception as exc:
        log("[probe] ocr engine unavailable:", exc)
        return {"frames": 0, "hits": 0, "ratio": 0.0, "samples": []}
    tmp = od / "_hardprobe"
    tmp.mkdir(parents=True, exist_ok=True)
    for p in tmp.glob("*.png"):
        try:
            p.unlink()
        except OSError:
            pass
    hits = 0
    total = 0
    seen = []
    for i in range(samples):
        t = dur * (i + 0.5) / samples
        frame = tmp / ("f%02d.png" % i)
        run([ffmpeg_exe(cfg), "-hide_banner", "-loglevel", "error", "-y",
             "-ss", "%.2f" % t, "-i", str(video), "-frames:v", "1", str(frame)])
        img = extras.imread_any(frame) if frame.exists() else None
        if img is None:
            continue
        total += 1
        h, w = img.shape[0], img.shape[1]
        # 只取底部字幕带的中间段：右下角常是作者水印（@GasprArt 这种），会把判据带偏
        band_img = img[int(h * (1 - crop)):, int(w * 0.12):int(w * 0.88)]
        txt, sc = eng(band_img)
        raw = re.sub(r"@\w+", "", txt or "")
        clean = norm(raw)
        words = re.findall(r"[A-Za-z]{2,}", raw)
        cjk = len(re.findall(r"[\u3040-\u30ff\u4e00-\u9fff]", raw))
        # 真字幕至少像一句话：够长，且要么是多词英文，要么是成串汉字/假名
        ok = len(clean) >= 6 and (len(words) >= 2 or cjk >= 4) and float(sc) >= 0.6
        if ok:
            hits += 1
        seen.append({"t": round(t, 1), "text": clean[:40], "score": round(float(sc), 2), "hit": ok})
    ratio = (hits / total) if total else 0.0
    log("[probe] hard-sub %d/%d (%.0f%%)" % (hits, total, ratio * 100))
    return {"frames": total, "hits": hits, "ratio": round(ratio, 3), "samples": seen, "lang": engine_lang}


def looks_like_ocr_junk(text):
    """OCR 引擎猜错语言时的产物：几个字母夹在数字和假名里（02a8r!ち。、oy2a8トと），
    或者整条都是数字（1212131314141515）。这类条目条数多、看着像字幕，其实是噪声。"""
    t = norm(text)
    if not t:
        return True
    n = len(t)
    letters = sum(1 for c in t if c.isascii() and c.isalpha())
    digits = sum(1 for c in t if c.isdigit())
    cjk = len(_KANA_CJK_RE.findall(t))
    if digits / n > 0.8:
        return True
    if 1 <= letters <= 3 and digits >= 1 and cjk >= 1:
        return True
    return False


def strip_watermark(text):
    """去掉作者水印：@xxx、GasprArt 这类签名会和字幕粘在同一个文本框里（甚至没有空格）。"""
    t = re.sub(r"@\w+", " ", text or "")
    t = re.sub(r"(?i)gaspr\s*art", " ", t)
    t = re.sub(r"(?i)aspr\s*art", " ", t)
    return re.sub(r"\s+", " ", t).strip(" .,:;-")


_LATIN_RE = re.compile(r"[A-Za-z]")
_KANA_CJK_RE = re.compile(r"[\u3040-\u30ff\u4e00-\u9fff]")


def _script_profile(text):
    """返回 (拉丁字母占比, 假名汉字占比)，分母是去空白后的字符数。"""
    n = norm(text)
    if not n:
        return 0.0, 0.0
    return len(_LATIN_RE.findall(n)) / len(n), len(_KANA_CJK_RE.findall(n)) / len(n)


def mark_cross_script_dup(cues, srt_now: Path, ocr_texts, policy="drop", min_overlap=0.6, gap_tol=0.35):
    """硬字幕补洞补进来的是英文，紧挨着的 ASR 条目是同一句的日语，翻译后中文说两遍。

    只处理「补洞条目 × 相邻的 ASR 条目」这一种组合，判定三件同时成立才动：
    时间上重叠 ≥ min_overlap **或** 首尾相接（间隔 ≤ gap_tol 秒）、补洞那条是纯拉丁、
    ASR 那条有假名或汉字。硬字幕常常整条压在语音前面，时间上完全不重叠，
    所以只看重叠率会漏掉最常见的那一种。

    ASR 条目永远不动——它是语音原文，删错就没法还原。
    policy=drop 时把命中的拉丁条目从主 srt 里去掉，去掉的内容一律写进
    <stem>.dup.srt，随时能捞回；policy=mark/off 只留底不动主 srt。
    """
    report = {"dupPolicy": policy or "off", "dupCandidates": 0, "dupRemoved": 0, "dupSrt": None}
    if not cues or (policy or "off") == "off" or not ocr_texts:
        return list(cues), report
    prof = [_script_profile(t) for _s, _e, t in cues]
    doomed = set()
    dups = []
    for i in range(len(cues) - 1):
        a, b = cues[i], cues[i + 1]
        a_ocr, b_ocr = norm(a[2]) in ocr_texts, norm(b[2]) in ocr_texts
        latin = ocr_idx = other_idx = None
        if a_ocr and not b_ocr:
            ocr_idx, other_idx = i, i + 1
        elif b_ocr and not a_ocr:
            ocr_idx, other_idx = i + 1, i
        if ocr_idx is None:
            continue
        lat_o, cjk_o = prof[ocr_idx]
        lat_x, cjk_x = prof[other_idx]
        if lat_o < 0.8 or cjk_x < 0.3:
            continue
        # 画面上的说明文字不是台词，别当重复吃掉：全大写、字母数够多的那种
        # （TEN MINUTES LATER、PART 2 …）。样式化成全大写的真字幕会漏检，那也认了，
        # 漏检只是留着重复，误删是丢内容。
        letters = [c for c in cues[ocr_idx][2] if c.isalpha()]
        if len(letters) >= 6 and all(c.isupper() for c in letters):
            continue
        x, y = cues[ocr_idx], cues[other_idx]
        ov = min(x[1], y[1]) - max(x[0], y[0])
        span = min(x[1] - x[0], y[1] - y[0])
        if span <= 0:
            continue
        gap = max(x[0], y[0]) - min(x[1], y[1])
        if ov / span < min_overlap and gap > gap_tol:
            continue
        report["dupCandidates"] += 1
        if ocr_idx not in doomed:
            doomed.add(ocr_idx)
            dups.append(x)
    if dups:
        dup_path = srt_now.parent / (srt_now.stem + ".dup.srt")
        write_srt(sorted(dups), dup_path)
        report["dupSrt"] = str(dup_path)
        for (s, e, t) in dups:
            log("[dup] %s %.1f-%.1f" % ("drop" if policy == "drop" else "mark", s, e))
        log("[dup] %d candidate(s), policy=%s" % (len(dups), policy))
    if policy == "drop":
        report["dupRemoved"] = len(doomed)
        return [c for i, c in enumerate(cues) if i not in doomed], report
    return list(cues), report


def fill_gaps_with_ocr(video: Path, od: Path, cfg, args, asr_result, min_gap=2.0, max_gaps=8):
    """ASR 有空档、画面又有硬字幕时，只对空档开窗口做 OCR，把台词补进去。"""
    srt_now = Path(asr_result["srt"])
    cues = parse_srt(srt_now)
    if not cues:
        return None
    dur = float(probe(video)["duration"] or 0)
    gaps = []
    prev_end = 0.0
    for s, e, _t in cues:
        if s - prev_end >= min_gap:
            gaps.append((prev_end, s))
        prev_end = max(prev_end, e)
    if dur - prev_end >= min_gap:
        gaps.append((prev_end, dur))
    gaps = sorted(gaps, key=lambda g: g[1] - g[0], reverse=True)[:max_gaps]
    if not gaps:
        return None
    tmp_od = od / "_gapocr"
    tmp_od.mkdir(parents=True, exist_ok=True)
    band_cfg = parse_band(getattr(args, "band", None))
    added = []
    for (a, b) in gaps:
        try:
            rr = do_ocr(video, tmp_od, cfg, args.lang_ocr, max(0.5, float(args.interval)),
                        args.crop, a, b, args.min_score,
                        band_auto=bool(getattr(args, "band_auto", False)), band=band_cfg)
        except Exception as exc:
            log("[fill] ocr %.1f-%.1f failed: %s" % (a, b, exc))
            continue
        if rr.get("status") != "applied":
            continue
        for (cs, ce, ct) in parse_srt(Path(rr["srt"])):
            if a - 0.6 <= cs <= b + 0.6:
                cleaned = strip_watermark(ct)
                # 洗完只剩水印的丢掉；不足 1.2 秒的多半是同一句的碎片，别和 ASR 条目重复
                if len(norm(cleaned)) < 6 or (ce - cs) < 1.2 or looks_like_ocr_junk(cleaned):
                    continue
                added.append((cs, ce, cleaned))
    if not added:
        log("[fill] no text found in the gaps")
        return None
    merged = sorted(list(cues) + added, key=lambda x: x[0])
    ocr_texts = {norm(t) for _s, _e, t in added}
    merged, dup = mark_cross_script_dup(merged, srt_now, ocr_texts,
                                        policy=cfg.get("dupPolicy") or "drop")
    srt = write_srt(merged, srt_now)
    log("[fill] added %d cue(s) from hard subtitles" % len(added))
    return {**asr_result, "srt": str(srt), "cues": len(merged), "filled": len(added),
            "note": "auto:asr+hard-sub-fill", **dup}


def parse_band(value):
    """把 "0.716,0.934" 解析成合法区间；越界会夹到 (0,1)，太窄或非法返回 None。

    band 是从配置/命令行来的字符串，直接喂给 ffmpeg 的 crop 会崩，
    所以统一在这里收口，do_text 和补洞共用。
    """
    if not value:
        return None
    try:
        parts = [float(x) for x in str(value).split(",")]
    except ValueError:
        return None
    if len(parts) != 2:
        return None
    y0, y1 = sorted((max(0.0, min(1.0, parts[0])), max(0.0, min(1.0, parts[1]))))
    return (y0, y1) if y1 - y0 >= 0.02 else None


def do_text(video: Path, od: Path, cfg, args):
    src = args.source
    tried = []

    # 字幕带的三个来源，优先级：命令行/面板的 --band → 自动测 → crop 兜底
    band_cfg = parse_band(getattr(args, "band", None))
    band_auto = bool(getattr(args, "band_auto", False))

    fallback = None

    def keep(step, r, strict=False):
        """strict=True 时过不了质量门就返回 None，让调用方继续降级而不是直接判失败。"""
        tried.append({"step": step, **r})
        if r.get("status") != "applied":
            return None
        if strict and src == "auto":
            ok, why = quality_gate(step, r, video)
            if not ok:
                return None
        return {"status": "applied", "chosen": step, "result": r, "tried": tried}

    hardness = None
    if src == "auto" and cfg.get("hardSubDetect") is not False:
        try:
            hardness = probe_hard_sub(video, od, cfg, args.lang_ocr, args.crop)
        except Exception as exc:
            log("[probe] hard-sub probe failed:", exc)
            hardness = None

    if src in ("auto", "embedded"):
        r = do_embedded(video, od, cfg)
        done = keep("embedded", r)
        if done:
            return done
        if src == "embedded":
            return {"status": "failed", "reason": r.get("reason") or "embedded-failed", "tried": tried}

    # 画面基本全程有字：直接翻字幕，完全不碰音频
    ratio = float((hardness or {}).get("ratio") or 0)
    if src == "auto" and ratio >= float(cfg.get("hardSubRatio") or 0.6):
        r = do_ocr(video, od, cfg, args.lang_ocr, args.interval, args.crop,
                   args.start, args.end, args.min_score, band_auto=band_auto, band=band_cfg)
        r = {**r, "note": "auto:hard-sub(%.0f%%)" % (ratio * 100), "hardSub": hardness}
        done = keep("ocr", r)
        if done:
            return done

    if src in ("auto", "asr"):
        if not probe(video)["hasAudio"]:
            keep("asr", {"status": "skipped", "reason": "no-audio"})
        else:
            r = do_asr(video, od, cfg, args.lang_asr, args.model, args.start, args.end)
            r = maybe_retry_without_vad(video, od, cfg, args, r)
            if r.get("status") == "applied" and hardness and 0.2 <= ratio < 0.6 \
                    and cfg.get("hardSubFill") is not False:
                filled = fill_gaps_with_ocr(video, od, cfg, args, r)
                if filled:
                    r = {**filled, "hardSub": hardness}
            done = keep("asr", r, strict=True)
            if done:
                return done
            # 过不了质量门不等于失败：素材可能本来就只在几分钟里有对话，
            # 把结果留作兜底，继续试 OCR，全都不过就用它
            if r.get("status") == "applied":
                ok, why = quality_gate("asr", r, video)
                if not ok:
                    log("[asr] sparse (%s), keeping as fallback" % why)
                    fallback = {**r, "note": "sparse-speech:" + why}

    if src in ("auto", "ocr"):
        # 已有语音结果、画面探测又确实是 0 命中：再全片 OCR 一遍纯属白跑。
        # 注意 hardness is None 表示"探测没做/失败"，不是"0 命中"——那种情况正该 OCR 兜底
        skip_ocr = (src == "auto" and fallback is not None and hardness is not None
                    and float(hardness.get("ratio") or 0) == 0)
        if not skip_ocr:
            r = do_ocr(video, od, cfg, args.lang_ocr, args.interval, args.crop,
                       args.start, args.end, args.min_score, band_auto=band_auto, band=band_cfg)
            done = keep("ocr", r)
            if done:
                # 已有语音结果时，OCR 只有覆盖率更高才顶替它，别用几行水印换掉整段对白
                if fallback is None or float(r.get("coverage") or 0) > float(fallback.get("coverage") or 0):
                    return done

    if src == "strip":
        band = tuple(float(x) for x in args.band.split(",")) if args.band else None
        r = do_strip(video, od, cfg, args.start or 0, args.end, args.max_strips,
                     args.strip_step, band)
        done = keep("strip", r)
        if done:
            return done

    if fallback is not None:
        return {"status": "applied", "chosen": "asr", "result": fallback, "tried": tried}

    hints = [x.get("hint") for x in tried if x.get("hint")]
    return {"status": "failed", "reason": "no-text-source", "tried": tried,
            "hint": hints[0] if hints else None}


def safe_name(name: str, limit: int = 48) -> str:
    """Windows 路径上限 260 字符：长标题视频加前缀就爆，所以统一截断并留短哈希。

    截断只发生在「目录名 / 文件名」这一层；界面上显示的仍是完整标题。
    """
    name = (name or "subtitle").strip() or "subtitle"
    for ch in '<>:"/\\|?*':
        name = name.replace(ch, "_")
    name = name.strip(" .") or "subtitle"
    if len(name) <= limit:
        return name
    digest = hashlib.sha1(name.encode("utf-8")).hexdigest()[:8]
    return name[: max(1, limit - 9)].rstrip(" .") + "_" + digest


def make_outdir(video: Path, out, cfg):
    """输出目录：视频旁边 → 配置目录 → home → 当前目录 → 临时目录，逐个试写。

    桌面、下载目录常禁止子进程建子目录；沙箱里连 TEMP 都可能不可写，
    所以这里必须逐个探测，而不是假设某个路径存在。
    """
    stem = safe_name(video.stem)
    candidates = []
    if out:
        candidates.append(Path(out))
    candidates.append(video.resolve().parent / ("subs_" + stem))
    if cfg.get("outDir"):
        candidates.append(Path(cfg["outDir"]) / ("subs_" + stem))
    try:
        # 宿主进程的工作目录通常是工作区，那里一定可写
        candidates.append(Path.cwd() / "subs-output" / stem)
    except OSError:
        pass
    # 插件自己所在的目录永远跟着仓库走，沙箱里也能写
    candidates.append(Path(__file__).resolve().parent.parent / "subs-output" / stem)
    candidates.append(Path.home() / ".dsh" / "subs-output" / stem)
    candidates.append(Path.home() / "subs-output" / stem)
    try:
        candidates.append(Path.cwd() / "subs-output" / stem)
    except OSError:
        pass
    for env in ("TEMP", "TMP", "PUBLIC"):
        base = os.environ.get(env)
        if base:
            candidates.append(Path(base) / "dsh-subs-out" / stem)
    errors = []
    for cand in candidates:
        try:
            cand.mkdir(parents=True, exist_ok=True)
            probe_file = cand / ".write-test"
            probe_file.write_text("1", encoding="utf-8")
            probe_file.unlink()
            return cand
        except Exception as exc:
            errors.append("%s: %s" % (cand.name, type(exc).__name__))
    raise RuntimeError(
        "no writable output directory (名字可能过长或目录被占用)；已试 "
        + str(len(errors)) + " 个位置：" + "; ".join(errors[:3])
    )


# ---------------- 预算预估 ----------------
def do_estimate(video: Path, cfg):
    """不开工，先算：走哪条路、多少条、多少 token、要跑多久。"""
    info = probe(video)
    dur = float(info["duration"] or 0)
    has_text = info["hasTextSub"]
    has_audio = info["hasAudio"]
    if has_text:
        source = "embedded"
    elif has_audio:
        source = "asr"
    else:
        source = "ocr"

    # 字幕条数：软字幕能直接数；语音/OCR 用实测密度估算（50 分钟素材约 219 条）
    cues = None
    steps = []
    if has_text:
        tmp = Path(cfg.get("outDir") or ".").expanduser()
        steps.append({"step": "embedded", "seconds": 1, "note": "直接抽内嵌字幕轨"})
        cues = int(dur * 0.075) or 1
    if has_audio and not has_text:
        asr_sec = int(dur * 0.7)  # 实测 3024 秒素材 ASR 约 2100 秒
        cues = int(dur * 0.072) or 1
        steps.append({"step": "asr", "seconds": asr_sec, "note": "本机 small 模型，约 0.7 倍实时"})
    if not has_text:
        interval = float(cfg.get("ocrInterval") or 1.0)
        ocr_sec = int(dur / interval * 0.45)
        steps.append({"step": "ocr", "seconds": ocr_sec, "note": "每 %.1f 秒一帧，每帧约 0.45 秒" % interval})

    cues = cues or max(1, int(dur * 0.072))
    per_cue_src, per_cue_tgt = 18, 16
    tokens = cues * (per_cue_src + per_cue_tgt)
    # 分批按"输出 token 预算"算，和 translator 保持一致；以前按 60 条一批，
    # 面板会显示成 4 批，实际早就是 1 批了
    budget = int(cfg.get("translateBudgetTokens") or 6000)
    batch = max(1, min(400, int(budget / max(1, per_cue_tgt))))
    batches = max(1, -(-cues // batch))
    price_in = float(cfg.get("priceInput") or 0.0)
    price_out = float(cfg.get("priceOutput") or 0.0)
    cost = (cues * per_cue_src / 1e6) * price_in + (cues * per_cue_tgt / 1e6) * price_out
    return {
        "duration": round(dur, 1),
        "source": source,
        "cost": round(cost, 4) if (price_in or price_out) else None,
        "currency": cfg.get("priceCurrency") or "CNY",
        "cues": cues,
        "batches": batches,
        "batchSize": batch,
        "tokens": tokens,
        "steps": steps,
        "seconds": sum(s["seconds"] for s in steps),
        "note": "条数与 token 是按实测密度估的，实际以取字结果为准；翻译由会话模型完成，token 是上下文占用估算。",
    }


def main(argv=None):
    ap = argparse.ArgumentParser(prog="subs")
    ap.add_argument("cmd", choices=["probe", "embedded", "asr", "ocr", "strip", "text", "estimate",
                                  "band", "convert", "shift", "merge", "mux", "fetch", "live", "device"])
    ap.add_argument("video", nargs="?", default=".")
    ap.add_argument("--out", default=None)
    ap.add_argument("--config", default=None, help="JSON 配置文件路径")
    ap.add_argument("--source", default="auto", choices=["auto", "embedded", "asr", "ocr", "strip"])
    ap.add_argument("--lang", default="auto")
    ap.add_argument("--lang-asr", default="auto")
    ap.add_argument("--lang-ocr", default="auto")
    ap.add_argument("--model", default=None)
    ap.add_argument("--interval", type=float, default=1.0)
    ap.add_argument("--crop", type=float, default=0.30)
    ap.add_argument("--start", type=float, default=None)
    ap.add_argument("--end", type=float, default=None)
    ap.add_argument("--min-score", type=float, default=0.45)
    ap.add_argument("--from", dest="from_s", type=float, default=None)
    ap.add_argument("--to", type=float, default=None)
    ap.add_argument("--max-strips", type=int, default=24)
    ap.add_argument("--strip-step", type=float, default=3.0)
    ap.add_argument("--band", default=None, help="y0,y1 例如 0.70,0.98")
    ap.add_argument("--band-auto", action="store_true", help="OCR 前先自动检测字幕带位置")
    ap.add_argument("--format", default="srt", help="convert 目标格式：srt|vtt|ass")
    ap.add_argument("--by", type=float, default=None, help="shift 平移秒数 / live 运行秒数")
    ap.add_argument("--extra", default="", help="merge 的其余输入，用 | 分隔")
    ap.add_argument("--sub", default=None, help="mux 用的字幕文件")
    ap.add_argument("--sub-lang", default=None, help="mux 字幕语言标签 / fetch 字幕语言")
    ap.add_argument("--hard", action="store_true", help="mux 时把字幕烧进画面")
    ap.add_argument("--font-dir", default=None, help="烧硬字幕时的字体目录")
    ap.add_argument("--separate", action="store_true", help="ASR 前先分离人声（需要 demucs）")
    ap.add_argument("--price-in", type=float, default=None, help="每百万输入 token 的价格")
    ap.add_argument("--price-out", type=float, default=None, help="每百万输出 token 的价格")
    ap.add_argument("--price-currency", default=None)
    ap.add_argument("--no-vad", action="store_true", help="关掉语音活动过滤；唱歌、纯音乐素材必须关")
    ap.add_argument("--asr-min-coverage", type=float, default=None,
                    help="覆盖率低于这个比例就关 VAD 重跑（0-1）")
    ap.add_argument("--no-auto-retry-vad", action="store_true", help="关掉「覆盖率太低自动关 VAD 重跑」")
    ap.add_argument("--hard-sub-ratio", type=float, default=None,
                    help="硬字幕命中比例达到多少就整片走 OCR（默认 0.6）")
    ap.add_argument("--no-hard-sub", action="store_true", help="不做硬字幕探测")
    ap.add_argument("--no-hard-sub-fill", action="store_true", help="不用硬字幕补语音识别的空档")
    ap.add_argument("--dup-policy", default=None, choices=["drop", "mark", "off"],
                    help="补洞后跨语言重复表达：drop 去掉拉丁那条并留 dup.srt / mark 只留底 / off 不动")
    ap.add_argument("--no-resplit", action="store_true",
                    help="不对超长 ASR 段做就地重转（默认会重转，救回被压成一句的上百秒）")
    ap.add_argument("--asr-mode", default=None, choices=["vad", "chunk", "full"],
                    help="转写方式：vad 按语音区间切块（默认，防 whisper 整窗跳过）/ chunk 固定时长 / full 整段")
    ap.add_argument("--no-word-ts", action="store_true",
                    help="不取词级时间戳（快约 8%，但切行会退回按字数比例硬切）")
    ap.add_argument("--no-auto-model", action="store_true", help="不按语言自动切模型")
    ap.add_argument("--no-drop-non-speech", action="store_true", help="不过滤纯拟声/无语音条目")
    ap.add_argument("--no-speech-threshold", type=float, default=None,
                    help="no_speech_prob 超过多少就丢掉（默认 0.6）")
    ap.add_argument("--cookies", default=None, help="yt-dlp 用的 cookies.txt 路径（B 站 1080p 需要登录）")
    ap.add_argument("--cookies-browser", default=None, help="直接从浏览器读 cookie：edge / chrome / firefox")
    ap.add_argument("--max-height", type=int, default=1080, help="下载画质上限，例如 720 / 1080")
    ap.add_argument("--proxy", default=None, help="下载走代理时填，形如 http://localhost:PORT")
    ap.add_argument("--deliver", default="srt", help="交付形态：srt|soft|hard|soft+hard")
    ap.add_argument("--model-root", default=None)
    ap.add_argument("--device", default=None, help="语音模型跑在哪：auto（默认，有 CUDA 就用 GPU）/ cpu / cuda")
    ap.add_argument("--compute-type", default=None, help="auto / int8 / float16 / int8_float16")
    ap.add_argument("--hard-font-ratio", type=float, default=None, help="硬字幕字号相对画面高度的比例，默认 0.030")
    ap.add_argument("--hard-lines", type=int, default=None, help="硬字幕最多占几行，默认 2")
    ap.add_argument("--hard-bilingual", action="store_true", help="硬字幕把原文和译文都烧进去（默认只烧译文）")
    ap.add_argument("--out-dir", default=None, help="输出根目录，写在视频旁边失败时退到这里")
    ap.add_argument("--chunk", type=float, default=0.0, help="ASR 分块秒数，0 表示不分块；分块之间响应 PAUSE 文件")
    ap.add_argument("--ffmpeg-path", default=None)
    ap.add_argument("--ocr-model", default=None)
    ap.add_argument("--ocr-jp-model", default=None)
    ap.add_argument("--ocr-jp-dict", default=None)
    a = ap.parse_args(argv)

    cfg = {}
    if a.config and Path(a.config).exists():
        cfg = json.loads(Path(a.config).read_text(encoding="utf-8"))
    for key, val in (("modelRoot", a.model_root), ("ffmpegPath", a.ffmpeg_path),
                     ("outDir", a.out_dir), ("chunk", a.chunk), ("vad", not a.no_vad), ("separate", a.separate),
                     ("priceInput", a.price_in), ("priceOutput", a.price_out), ("priceCurrency", a.price_currency), ("ocrModel", a.ocr_model),
                     ("ocrJpModel", a.ocr_jp_model), ("ocrJpDict", a.ocr_jp_dict)):
        if val:
            cfg[key] = val
    # 布尔项不能靠 `if val:` 判断：False 是有效值，漏掉就会悄悄保持默认
    if a.device:
        cfg["asrDevice"] = a.device
    if a.compute_type:
        cfg["computeType"] = a.compute_type
    if a.hard_font_ratio is not None:
        cfg["hardFontRatio"] = a.hard_font_ratio
    if a.hard_lines is not None:
        cfg["hardMaxLines"] = a.hard_lines
    if a.hard_bilingual:
        cfg["hardBilingual"] = True
    if a.cookies_browser:
        cfg["cookiesBrowser"] = a.cookies_browser
    cfg["vad"] = not a.no_vad
    if a.asr_min_coverage is not None:
        cfg["asrMinCoverage"] = a.asr_min_coverage
    if a.no_auto_retry_vad:
        cfg["autoRetryVad"] = False
    if a.hard_sub_ratio is not None:
        cfg["hardSubRatio"] = a.hard_sub_ratio
    if a.no_hard_sub:
        cfg["hardSubDetect"] = False
    if a.no_hard_sub_fill:
        cfg["hardSubFill"] = False
    if a.dup_policy:
        cfg["dupPolicy"] = a.dup_policy
    if a.no_resplit:
        cfg["resplitLong"] = False
    if a.asr_mode:
        cfg["asrMode"] = a.asr_mode
    if a.no_word_ts:
        cfg["wordTimestamps"] = False
    if a.no_auto_model:
        cfg["autoModel"] = False
    if a.no_drop_non_speech:
        cfg["dropNonSpeech"] = False
    if a.no_speech_threshold is not None:
        cfg["noSpeechThreshold"] = a.no_speech_threshold
    if a.separate:
        cfg["separate"] = True
    cfg.setdefault("ocrJpModel", str(Path.home() / ".dsh" / "subs-models" / "japan_rec_crnn.onnx"))
    cfg.setdefault("ocrJpDict", str(Path.home() / ".dsh" / "subs-models" / "japan_dict.txt"))
    _LAST_CFG.clear()
    _LAST_CFG.update(cfg)
    if a.lang_ocr == "auto" and a.lang not in ("auto", None):
        a.lang_ocr = a.lang
    if a.lang_asr == "auto" and a.lang not in ("auto", None):
        a.lang_asr = a.lang

    video = Path(a.video)
    if a.cmd not in ("fetch", "device") and not video.exists():
        emit(ok=False, error="no such file: %s" % video)
        return 2
    od = None
    try:
        if a.cmd == "device":
            device, compute, threads = asr_runtime(cfg)
            emit(device=device, compute=compute, threads=threads, cuda=cuda_available())
        elif a.cmd == "probe":
            emit(probe=probe(video))
        elif a.cmd == "estimate":
            emit(estimate=do_estimate(video, cfg))
        elif a.cmd == "band":
            od = make_outdir(video, a.out, cfg)
            emit(**extras.detect_band(sys.modules[__name__], video, od, samples=int(a.max_strips or 6)))
        elif a.cmd == "convert":
            emit(**extras.do_convert(Path(a.video), Path(a.out) if a.out else None, a.format))
        elif a.cmd == "shift":
            emit(**extras.do_shift(Path(a.video), float(a.by or 0), Path(a.out) if a.out else None))
        elif a.cmd == "merge":
            emit(**extras.do_merge([Path(a.video)] + [Path(x) for x in (a.extra or "").split("|") if x],
                                   Path(a.out) if a.out else Path(a.video).with_name("merged.srt")))
        elif a.cmd == "mux":
            emit(**extras.do_mux(sys.modules[__name__], Path(a.video), Path(a.sub), Path(a.out),
                                 bool(a.hard), a.sub_lang or "chi", a.font_dir, None, cfg))
        elif a.cmd == "fetch":
            emit(**extras.do_fetch(a.video, Path(a.out or (Path.cwd() / "downloads")),
                                        a.sub_lang or "zh-Hans,zh-CN,ai-zh,zh,en", cfg,
                                        a.cookies, a.max_height, a.proxy))
        elif a.cmd == "live":
            od = make_outdir(Path(a.video), a.out, cfg)
            emit(**extras.do_live(cfg, a.lang_asr, float(a.by or 60), a.model, od / "live.srt"))
        elif a.cmd == "embedded":
            od = make_outdir(video, a.out, cfg)
            log("[out]", str(od))
            emit(**do_embedded(video, od, cfg))
        elif a.cmd == "asr":
            od = make_outdir(video, a.out, cfg)
            log("[out]", str(od))
            emit(**do_asr(video, od, cfg, a.lang_asr, a.model or cfg.get("whisperModel") or "small",
                          a.start, a.end))
        elif a.cmd == "ocr":
            od = make_outdir(video, a.out, cfg)
            log("[out]", str(od))
            emit(**do_ocr(video, od, cfg, a.lang_ocr, a.interval, a.crop, a.start, a.end, a.min_score))
        elif a.cmd == "strip":
            od = make_outdir(video, a.out, cfg)
            log("[out]", str(od))
            band = tuple(float(x) for x in a.band.split(",")) if a.band else None
            emit(**do_strip(video, od, cfg, a.from_s or 0, a.to, a.max_strips, a.strip_step, band))
        else:
            od = make_outdir(video, a.out, cfg)
            log("[out]", str(od))
            emit(**do_text(video, od, cfg, a))
    except Exception as exc:  # 把失败原因原样交出去，别只给一个 traceback
        import traceback
        emit(ok=False, error=friendly_error(exc), errorKind=type(exc).__name__,
             detail="%s: %s\n%s" % (type(exc).__name__, exc, traceback.format_exc()[-1600:]))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
