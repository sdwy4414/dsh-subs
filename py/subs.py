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


def _det():
    """检测器复用，避免每帧重建。"""
    global _detector
    if _detector is None:
        from rapidocr_onnxruntime import RapidOCR
        _detector = RapidOCR(use_rec=False, use_cls=False,
                             det_limit_side_len=736, det_limit_type="max")
    return _detector


run_ff = None  # 在 run() 定义后指向它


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
def ffmpeg_exe(cfg):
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
            streams.append(item)
    return {
        "duration": round(dur, 2),
        "streams": streams,
        "hasTextSub": any(s.get("type") == "subtitle" and s.get("textBased") for s in streams),
        "hasAudio": any(s.get("type") == "audio" for s in streams),
        "hasVideo": any(s.get("type") == "video" for s in streams),
    }


# ---------------- SRT ----------------
def fmt_ts(t):
    t = max(0.0, t)
    h, m, s = int(t // 3600), int(t % 3600 // 60), int(t % 60)
    ms = int(round((t - int(t)) * 1000))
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
        per = max(1, round(len(words) / parts))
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


def write_srt(cues, path: Path):
    blocks = []
    for i, (s, e, txt) in enumerate(cues, 1):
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
def read_wav16k(path: Path):
    import wave
    import numpy as np
    with wave.open(str(path), "rb") as w:
        assert w.getsampwidth() == 2 and w.getframerate() == 16000
        ch, raw = w.getnchannels(), w.readframes(w.getnframes())
    data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    return data.reshape(-1, ch).mean(axis=1) if ch > 1 else data


def do_asr(video: Path, od: Path, cfg, lang, model_name, start=None, end=None, vad=None):
    from faster_whisper import WhisperModel

    model_name = model_name or cfg.get("whisperModel") or "small"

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
    log("[asr] model=%s threads=%s" % (model_name, cfg.get("threads")))
    model = WhisperModel(model_name, device="cpu", compute_type="int8", download_root=vroot,
                         cpu_threads=int(cfg.get("threads") or max(4, (os.cpu_count() or 8) - 1)))
    use_vad = bool(cfg.get("vad", True)) if vad is None else bool(vad)
    segs, inf = model.transcribe(audio, language=None if lang in (None, "", "auto") else lang,
                                 vad_filter=use_vad, beam_size=5, condition_on_previous_text=False)
    off = start or 0.0
    cues = []
    seen = 0
    audio_dur = len(audio) / 16000.0
    progress("asr", 0, round(audio_dur, 1))
    pause_file = od / "PAUSE"
    chunk = float(cfg.get("chunk") or 0)
    if chunk > 0:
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
            part, _info = model.transcribe(audio[a:b], language=None if lang in (None, "", "auto") else lang,
                                           vad_filter=use_vad, beam_size=5, condition_on_previous_text=False)
            for s in part:
                txt = (s.text or "").strip()
                if txt:
                    cues.extend(split_long(round(s.start + off + pos, 2), round(s.end + off + pos, 2), txt,
                                            float(cfg.get("maxCue") or 8.0)))
            pos = end_at
            write_srt(cues, srt_path(video, od))
            ckpt_path.write_text(json.dumps({"cues": cues, "doneSeconds": pos}, ensure_ascii=False),
                                 encoding="utf-8")
            progress("asr", round(min(pos, audio_dur), 1), round(audio_dur, 1))
        progress("asr", round(audio_dur, 1), round(audio_dur, 1))
    else:
        progress("asr", 0, round(audio_dur, 1))
        for s in segs:
            seen += 1
            txt = (s.text or "").strip()
            if txt:
                cues.extend(split_long(round(s.start + off, 2), round(s.end + off, 2), txt,
                                        float(cfg.get("maxCue") or 8.0)))
            if seen % 10 == 0:
                progress("asr", round(min(s.end, audio_dur), 1), round(audio_dur, 1))
        progress("asr", round(audio_dur, 1), round(audio_dur, 1))
    srt = write_srt(cues, srt_path(video, od))
    return {"status": "applied", "engine": "asr", "srt": str(srt), "cues": len(cues),
            "language": inf.language, "langProb": round(float(inf.language_probability), 3)}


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


def make_engine(lang, cfg):
    if lang == "ja":
        return JapanCRNN(Path(cfg["ocrJpModel"]), Path(cfg["ocrJpDict"]))
    return RapidCJK()


def do_ocr(video: Path, od: Path, cfg, lang, interval, crop, start, end, min_score, band_auto=False):
    import cv2
    band = None
    if band_auto:
        got = extras.detect_band(sys.modules[__name__], video, od, samples=6)
        log("[ocr] band detect:", got)
        if got.get("ok"):
            band = tuple(got["band"])
    frames = sample_band(video, od, cfg, interval, crop, start, end, band=band)
    if not frames:
        return {"status": "failed", "reason": "no-frames"}
    base = start or 0.0
    times = [base + (i + 1) * interval for i in range(len(frames))]

    if lang == "auto":
        import numpy as np
        probe_idx = [0, len(frames) // 3, 2 * len(frames) // 3, len(frames) - 1]
        scores = {}
        for name in ("zh", "ja"):
            eng = make_engine(name, cfg)
            got = []
            for i in probe_idx:
                img = cv2.imread(str(frames[i]))
                if img is None:
                    continue
                txt, sc = eng(img)
                if norm(txt):
                    got.append(sc)
            scores[name] = float(np.mean(got)) if got else 0.0
            log("[ocr] auto probe %s score=%.2f" % (name, scores[name]))
        lang = "ja" if scores.get("ja", 0) > scores.get("zh", 0) + 0.05 else "zh"
        log("[ocr] auto picked %s" % lang)

    eng = make_engine(lang, cfg)
    items = []
    progress("ocr", 0, len(frames), {"lang": lang, "engine": eng.name})
    for i, f in enumerate(frames):
        img = cv2.imread(str(f))
        if img is None:
            continue
        txt, sc = eng(img)
        if sc >= min_score and norm(txt):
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
    result = {"status": "applied", "engine": eng.name, "lang": lang, "srt": str(srt),
              "frames": len(frames), "cues": len(cues), "suspect": len(suspect),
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
        img = cv2.imread(str(out))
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
    """auto 模式下的一票否决：字幕条数太少或占总时长比例太低就继续降级。"""
    srt = result.get("srt")
    if not srt or not Path(srt).exists():
        return False, "no-srt"
    cues = parse_srt(Path(srt))
    dur = probe(video)["duration"] or 0
    covered = sum(max(0.0, e - s) for s, e, _ in cues)
    cover = (covered / dur) if dur else 0.0
    if dur > 60 and len(cues) < min_cues:
        return False, "too-few-cues(%d)" % len(cues)
    if cover < min_cover:
        return False, "coverage-%.0f%%" % (cover * 100)
    return True, "ok"


def do_text(video: Path, od: Path, cfg, args):
    src = args.source
    order = {"auto": ["embedded", "asr", "ocr"], "embedded": ["embedded"],
             "asr": ["asr"], "ocr": ["ocr"], "strip": ["strip"]}[src]
    tried = []
    for step in order:
        if step == "embedded":
            r = do_embedded(video, od, cfg)
        elif step == "asr":
            if not probe(video)["hasAudio"]:
                r = {"status": "skipped", "reason": "no-audio"}
            else:
                r = do_asr(video, od, cfg, args.lang_asr, args.model, args.start, args.end)
        elif step == "ocr":
            r = do_ocr(video, od, cfg, args.lang_ocr, args.interval, args.crop,
                       args.start, args.end, args.min_score)
        else:
            band = tuple(float(x) for x in args.band.split(",")) if args.band else None
            r = do_strip(video, od, cfg, args.start or 0, args.end, args.max_strips,
                         args.strip_step, band)
        if r.get("status") == "applied" and src == "auto" and step in ("embedded", "asr"):
            ok, why = quality_gate(step, r, video)
            if not ok:
                r = {**r, "status": "rejected", "reason": "quality-gate:" + why}
        tried.append({"step": step, **r})
        if r.get("status") == "applied":
            return {"status": "applied", "chosen": step, "result": r, "tried": tried}
    return {"status": "failed", "reason": "no-text-source", "tried": tried}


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
    batch = int(cfg.get("translateBatch") or 60)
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
                                  "band", "convert", "shift", "merge", "mux", "fetch", "live"])
    ap.add_argument("video")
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
    ap.add_argument("--cookies", default=None, help="yt-dlp 用的 cookies.txt 路径（B 站 1080p 需要登录）")
    ap.add_argument("--cookies-browser", default=None, help="直接从浏览器读 cookie：edge / chrome / firefox")
    ap.add_argument("--max-height", type=int, default=1080, help="下载画质上限，例如 720 / 1080")
    ap.add_argument("--proxy", default=None, help="下载走代理时填，形如 http://localhost:PORT")
    ap.add_argument("--deliver", default="srt", help="交付形态：srt|soft|hard|soft+hard")
    ap.add_argument("--model-root", default=None)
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
    if a.cookies_browser:
        cfg["cookiesBrowser"] = a.cookies_browser
    cfg["vad"] = not a.no_vad
    if a.separate:
        cfg["separate"] = True
    cfg.setdefault("ocrJpModel", str(Path.home() / ".dsh" / "subs-models" / "japan_rec_crnn.onnx"))
    cfg.setdefault("ocrJpDict", str(Path.home() / ".dsh" / "subs-models" / "japan_dict.txt"))
    if a.lang_ocr == "auto" and a.lang not in ("auto", None):
        a.lang_ocr = a.lang
    if a.lang_asr == "auto" and a.lang not in ("auto", None):
        a.lang_asr = a.lang

    video = Path(a.video)
    if a.cmd != "fetch" and not video.exists():
        emit(ok=False, error="no such file: %s" % video)
        return 2
    od = None
    try:
        if a.cmd == "probe":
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
                                 bool(a.hard), a.sub_lang or "chi", a.font_dir))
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
        emit(ok=False, error=type(exc).__name__, detail="%s: %s\n%s" % (
            type(exc).__name__, exc, traceback.format_exc()[-1600:]))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
