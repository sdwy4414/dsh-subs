r"""用 VAD 当"真值"审计成品字幕漏掉了多少真实语音。

用法：
    & 'H:\ds\Aurabot\pyenv\Scripts\python.exe' scripts\audit.py "G:\新建文件夹\406695-1080p.mp4"
    （不给参数就审计 subs-output 下的全部任务）

判定方式：Silero VAD 找出所有语音区间（这就是"应该被翻到的话"），
再看这些区间被 srt 覆盖了多少。没覆盖到的按长度排序输出，并可选择把缺口重转一遍，
直接看到漏掉的原话是什么——比人耳逐句对快得多，也不依赖耳朵。
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "py"))
import subs  # noqa: E402


def uncovered_spans(regions, cues, min_len=1.0, join_gap=0.3):
    """把「VAD 说有人说话」减去「字幕已经覆盖」的空档算出来，只留这些片段。

    以前是按整个 VAD 区域重新解码：一个 58.6 秒的区域里可能只有 41.9 秒没覆盖，
    另外 17 秒是已经识别过的，白白又跑一遍。现在只解真正缺的那几段，
    并把间隔小于 join_gap 的缝合并掉，省掉重复解码。
    """
    spans = []
    for s, e in regions:
        pieces = [(s, e)]
        for cs, ce, _t in cues:
            if ce <= s or cs >= e:
                continue
            nxt = []
            for a, b in pieces:
                if ce <= a or cs >= b:
                    nxt.append((a, b))
                    continue
                if a < cs:
                    nxt.append((a, min(b, cs)))
                if b > ce:
                    nxt.append((max(a, ce), b))
            pieces = nxt
        spans.extend(pieces)
    spans.sort()
    merged = []
    for a, b in spans:
        if merged and a - merged[-1][1] <= join_gap:
            merged[-1] = (merged[-1][0], b)
        else:
            merged.append((a, b))
    return [(a, b) for a, b in merged if b - a >= min_len]


def audit(video: Path, out_root: Path, retranscribe=12, budget=180.0):
    from faster_whisper import WhisperModel
    from faster_whisper.vad import VadOptions, get_speech_timestamps

    stem = subs.safe_name(video.stem)
    od = out_root / stem
    srt = od / (stem + ".srt")
    wav = od / "audio16k.wav"
    if not srt.exists() or not wav.exists():
        print("%s: 缺 srt 或 audio16k.wav，跳过" % stem)
        return
    audio = subs.read_wav16k(wav)
    cues = subs.parse_srt(srt)
    dur = len(audio) / 16000
    regions = [(r["start"] / 16000, r["end"] / 16000)
               for r in get_speech_timestamps(audio, VadOptions(min_silence_duration_ms=300, threshold=0.5))]
    speech = sum(e - s for s, e in regions)

    def ov(a0, a1, b0, b1):
        return max(0.0, min(a1, b1) - max(a0, b0))

    covered = 0.0
    hole_reports = []
    for s, e in regions:
        got = sum(ov(s, e, cs, ce) for cs, ce, _t in cues)
        covered += got
        if (e - s) - got >= 1.5:
            hole_reports.append((s, e, round(e - s - got, 1)))

    # 真正要重新解码的：VAD 区域减去已覆盖字幕，得到精确的未覆盖片段
    spans = uncovered_spans(regions, cues)
    hole_seconds = sum(b - a for a, b in spans)

    print("== %s ==  音频 %.0f 秒，字幕 %d 条" % (stem, dur, len(cues)))
    print("VAD 语音 %.0f 秒（%.0f%%），字幕覆盖 %.0f 秒（%.0f%%），漏 %.0f 秒 / %d 个缺口"
          % (speech, speech / dur * 100, covered, covered / speech * 100,
             speech - covered, len(spans)))

    prev, gaps = 0.0, []
    for s, e, _t in cues:
        if s - prev > 4.0:
            gaps.append((prev, s, round(s - prev, 1)))
        prev = max(prev, e)
    print("字幕之间 >4 秒的空白：%d 处，共 %.0f 秒" % (len(gaps), sum(g[2] for g in gaps)))

    hole_reports.sort(key=lambda x: -x[2])
    if hole_reports:
        print("\n最大的缺口：")
        for s, e, miss in hole_reports[:10]:
            print("  %s - %s  丢 %.1f 秒" % (subs.fmt_ts(s), subs.fmt_ts(e), miss))

    # 只解真正没覆盖的片段，并且给总时长上预算：不再把整段 VAD 区域重跑一遍
    todo, used = [], 0.0
    for a, b in sorted(spans, key=lambda x: -(x[1] - x[0])):
        if len(todo) >= retranscribe or used + (b - a) > budget:
            continue
        todo.append((a, b))
        used += b - a
    if not todo:
        return
    m = WhisperModel(r"H:\ds\models\whisper\small-ct2", device="cpu",
                     compute_type="int8", cpu_threads=8)
    # 这里只判断"有没有台词"，不需要最好的解码质量：
    # beam=1 + 关掉温度回退。音乐/喘息为主的片段会让默认设置反复重试
    # （压缩比检查不过就换温度再来一遍），实测 159 秒片段能耗 16 分钟。
    lang_guess = None
    try:
        lang_guess = ("ja" if any("\u3040" <= ch <= "\u30ff" for _s, _e, t in cues[:50] for ch in t)
                      else "en")
    except Exception:
        lang_guess = None
    print("\n只重解未覆盖的片段（%d 段 / %.0f 秒，总缺口 %.0f 秒）："
          % (len(todo), used, hole_seconds))
    real, noise, loop = 0.0, 0.0, 0.0
    for s, e in todo:
        miss = e - s
        a = max(0, int((s - 0.2) * 16000))
        b = int((e + 0.2) * 16000)
        segs, _i = m.transcribe(audio[a:b], language=lang_guess, vad_filter=False, beam_size=1,
                                temperature=[0.0], condition_on_previous_text=False)
        got = [(x.text or "").strip() for x in segs if (x.text or "").strip()]
        if not got:
            noise += miss
            print("  %-12s 缺 %5.1fs  → 只有声音、没台词（拟声/音乐）" % (subs.fmt_ts(s), miss))
            continue
        # 复读判据（三条任一命中就算不是真漏）：
        # 1. 缺口内同一句出现 ≥2 次；2. 与附近已有字幕重复；3. 词表极单调
        #    （"Ha ha ha…" / "Oh! Oh! Oh!…" 这种，拟声和笑场都长这样）
        norm = [subs.norm(x) for x in got]
        dup_in = any(norm.count(x) >= 2 for x in norm if len(x) > 6)
        near = [subs.norm(t) for cs, ce, t in cues if abs(cs - s) < 90]
        dup_out = any(x in near for x in norm if len(x) > 6)
        words = [w for x in got for w in x.lower().split() if w.strip(".,!?…")]
        flat = len(words) >= 4 and len(set(words)) / len(words) < 0.3
        txt = " / ".join(got)
        if dup_in or dup_out or flat:
            loop += miss
            print("  %-12s 缺 %5.1fs  → 复读/拟声，不算真漏：%s" % (subs.fmt_ts(s), miss, txt[:64]))
        else:
            real += miss
            print("  %-12s 缺 %5.1fs  → 真漏：%s" % (subs.fmt_ts(s), miss, txt[:80]))
    print("\n本轮解了 %.0f 秒：真漏 %.0f 秒 · 拟声/音乐 %.0f 秒 · 复读幻觉 %.0f 秒"
          % (used, real, noise, loop))


def main():
    root = Path(r"H:\ds\dsh-subs\subs-output")
    args = sys.argv[1:]
    if args:
        audit(Path(args[0]), root)
    else:
        for d in sorted(root.iterdir()):
            if d.is_dir():
                for v in Path(r"G:\新建文件夹").glob(d.name + ".*"):
                    audit(v, root)
                    break


if __name__ == "__main__":
    main()
