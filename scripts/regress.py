r"""dsh-subs 判定层回归测试：不碰 ASR、不碰 OCR，秒级出结果。

跑法：
    & 'H:\ds\Aurabot\pyenv\Scripts\python.exe' scripts/regress.py

为什么要有这个：改一行去重/过滤/时间轴，真跑一遍 977 要 5-13 分钟。
这一轮里至少五次失败调试本来可以 20 秒解决。判定层全部是纯函数，能直接喂数据。
"""
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "py"))
import subs  # noqa: E402

FAIL = []
PASS = 0


def check(name, got, want):
    global PASS
    if got == want:
        PASS += 1
        return
    FAIL.append("%s\n    got  %r\n    want %r" % (name, got, want))


def check_true(name, cond, note=""):
    check(name + (" (%s)" % note if note else ""), bool(cond), True)


# ---------------- OCR 垃圾判据 ----------------
junk_yes = ["02a8r!ち。", "ひ2oき下小た。", "1212131314141515", "4a8!と", "2a8r!と", "oy2a8トと"]
junk_no = ["テレパティのおりを口して下さい", "怪物に分ける", "Made byVoice Actress QMIKO DESH",
           "実は2019年の話", "so cute, a little water couldn't hurt"]
for t in junk_yes:
    check("junk: %s" % t, subs.looks_like_ocr_junk(t), True)
for t in junk_no:
    check("keep: %s" % t, subs.looks_like_ocr_junk(t), False)

# ---------------- 水印清洗 ----------------
# 注意：strip_watermark 结尾会把 . , : ; - 一起剥掉（字幕惯例，句末不加句号）
check("watermark 句尾签名", subs.strip_watermark("psychic magic to persuade them.@GasprArt"),
      "psychic magic to persuade them")
check("watermark 纯签名洗成空", subs.norm(subs.strip_watermark("@GasprArt")), "")

# ---------------- 跨语言重复 ----------------
tmp = Path(tempfile.mkdtemp())
srt = tmp / "case.srt"
en_adj = "can't give in to this monster"
ja_adj = "怪物に分ける"
en_ov = "should try to make my escape... soon"
ja_ov = "逃げ出さないと"


def dup(cues, ocr, policy="drop"):
    return subs.mark_cross_script_dup(cues, srt, {subs.norm(x) for x in ocr}, policy=policy)


out, r = dup([(163.84, 165.70, en_adj), (165.78, 171.78, ja_adj)], [en_adj])
check("dup 首尾相接 删1", r["dupRemoved"], 1)
check("dup 首尾相接 保留ASR", [t for _s, _e, t in out], [ja_adj])

out, r = dup([(128.38, 129.58, en_ov), (128.84, 134.84, ja_ov)], [en_ov])
check("dup 时间重叠 删1", r["dupRemoved"], 1)

out, r = dup([(163.84, 165.70, en_adj), (167.20, 169.00, ja_adj)], [en_adj])
check("dup 间隔1.5秒 不删", r["dupRemoved"], 0)

out, r = dup([(100.0, 102.0, "TEN MINUTES LATER"), (102.0, 104.0, "ここにいたんだ")],
             ["TEN MINUTES LATER"])
check("dup 全大写说明文字 不删", r["dupRemoved"], 0)

out, r = dup([(163.84, 165.70, en_adj), (165.78, 171.78, "I have to get out of here")], [en_adj])
check("dup 两条都是拉丁字 不删", r["dupRemoved"], 0)

out, r = dup([(163.84, 165.70, en_adj), (165.78, 171.78, ja_adj)], [en_adj], policy="mark")
check("dup policy=mark 不动主字幕", len(out), 2)
check("dup policy=mark 仍出备份", Path(r["dupSrt"]).exists(), True)

out, r = dup([(163.84, 165.70, en_adj), (165.78, 171.78, ja_adj)], [en_adj], policy="off")
check("dup policy=off 候选数0", r["dupCandidates"], 0)

# ---------------- 模型存在性（0.1.6 回归点） ----------------
vroot = r"H:\ds\models\whisper"
picked, _why = subs.pick_model("ja", 0.97, {}, vroot)
check_true("model_ready(绝对路径)", subs.model_ready(vroot, picked), picked)
check("model_ready(名字)", subs.model_ready(vroot, "medium"), True)
check("model_ready(不存在)", subs.model_ready(vroot, "bogus"), False)
# 语言判不准时不再默认 medium；pick_model 命中本地目录会返回绝对路径，所以看目录名
check_true("语言判不准 -> small",
           Path(subs.pick_model(None, 0.0, {}, vroot)[0]).name == "small-ct2",
           subs.pick_model(None, 0.0, {}, vroot)[0])

# ---------------- 时间戳 ----------------
check("fmt_ts 毫秒不进位", subs.fmt_ts(1.9996), "00:00:02,000")
check("fmt_ts 0.9999", subs.fmt_ts(0.9999), "00:00:01,000")
check("fmt_ts 3599.9996", subs.fmt_ts(3599.9996), "01:00:00,000")
check("fmt_ts 常规", subs.fmt_ts(83.456), "00:01:23,456")
check("fmt_ts 负数归零", subs.fmt_ts(-3), "00:00:00,000")

# ---------------- 时间轴不变量 ----------------
cues = [(0.0, 20.0, "一行很长的字幕一行很长的字幕一行很长的字幕")]
split = subs.split_long(0.0, 20.0, cues[0][2], 6.0)
check_true("split_long 切出多条", len(split) > 1)
check_true("split_long 不越界", all(s >= 0 and e <= 20.0 and e > s for s, e, _t in split))
throttled = subs.throttle([(0.0, 20.0, "x")], max_dur=6.0)
check_true("throttle 单条 ≤6 秒", all(e - s <= 6.05 for s, e, *_ in throttled))
bre = subs.breathe([(0.0, 1.0, "a"), (1.0, 2.0, "b")])
check_true("breathe 相邻留缝", all(bre[i + 1][0] >= bre[i][1] for i in range(len(bre) - 1)))

# 短文本铺在长时段上：不许切成一词一条（实测 "The"/"suite"/"is"/"pretty!" 四条 8 秒）
pieces = subs.split_long(0.0, 32.0, "The suite is pretty!", 6.0)
check_true("split_long 不打碎短句", len(pieces) <= 2, [p[2] for p in pieces])
check_true("split_long 每片 ≥2 个词", all(len(p[2].split(" ")) >= 2 for p in pieces),
           [p[2] for p in pieces])

# ---------------- 拟声过滤 ----------------
check("filler AHH.", subs.is_filler("AHH.", "en", 1.9), True)
check("filler Mm.", subs.is_filler("Mm.", "en", 1.0), True)
check("filler Oh.", subs.is_filler("Oh.", "en", 1.0), True)
check("filler 拉长的 Ahh...（6 秒也要丢）", subs.is_filler("Ahh...", "en", 6.4), True)
check("filler Damn. 不是拟声", subs.is_filler("Damn.", "en", 1.0), False)
check("filler うぅん", subs.is_filler("うぅん", "ja", 1.9), True)
check("filler 正常短句不动", subs.is_filler("No!", "en", 1.0), False)


# ---------------- 段落保留（吃台词的那条判据） ----------------
class _Seg:
    def __init__(self, text, start, end, no_speech=0.0):
        self.text, self.start, self.end = text, start, end
        self.no_speech_prob = no_speech


# no_speech_prob 高但句子完整：必须留（实测这批丢了 516 秒台词）
check("keep 高 no_speech 整句保留",
      subs.keep_segment(_Seg("No, sweetie, I want to go all the way.", 0, 8, 0.95), "en", {}), True)
check("keep 高 no_speech 短语气词丢弃",
      subs.keep_segment(_Seg("Mm.", 0, 1, 0.95), "en", {}), False)
check("keep 正常段落保留",
      subs.keep_segment(_Seg("What is this?", 0, 2, 0.2), "en", {}), True)
check("keep 空文本丢弃",
      subs.keep_segment(_Seg("", 0, 2, 0.0), "en", {}), False)
check("keep 关掉过滤时全留",
      subs.keep_segment(_Seg("Mm.", 0, 1, 0.99), "en", {"dropNonSpeech": False}), True)


# ---------------- 复读去重 ----------------
rep = subs.drop_repeats([
    (1129.0, 1131.0, "No, sweetie, I want to go all the way."),
    (1147.0, 1149.0, "No, sweetie, I want to go all the way."),   # 90 秒内原样复读
    (1180.0, 1182.0, "No!"),
    (1190.0, 1192.0, "No!"),                                     # 短句重复是正常的
])
check("repeats 去掉长句复读", len(rep), 3)
check_true("repeats 短句保留", sum(1 for _s, _e, t in rep if t == "No!") == 2)

# ---------------- 字幕带解析 ----------------
check("band 正常", subs.parse_band("0.716,0.934"), (0.716, 0.934))
check("band 越界夹紧", subs.parse_band("1.2,-0.3"), (0.0, 1.0))
check("band 太窄丢弃", subs.parse_band("0.5,0.5"), None)
check("band 非数字", subs.parse_band("abc"), None)
check("band 空值", subs.parse_band(None), None)
check("band 反序自动交换", subs.parse_band("0.9,0.7"), (0.7, 0.9))

# ---------------- VAD 切块数学 ----------------
# 相邻区间间隔小于 join_gap 要合并；超长要切成 ≤max_block 的块；时间轴不能漂
b1 = subs.merge_blocks([(10.0, 12.0), (12.2, 14.0)], 100.0)
check("blocks 合并近邻", len(b1), 1)
check("blocks 带前后垫", (round(b1[0][0], 2), round(b1[0][1], 2)), (9.75, 14.25))
b2 = subs.merge_blocks([(0.0, 60.0)], 100.0, pad=0.0)
check("blocks 超长切开", len(b2), 3)
check_true("blocks 每块 ≤25 秒", all(e - s <= 25.001 for s, e in b2))
b3 = subs.merge_blocks([(0.0, 1.0), (50.0, 51.0)], 100.0, pad=0.0)
check("blocks 远隔不合并", len(b3), 2)
b4 = subs.merge_blocks([(0.0, 100.0)], 10.0, pad=0.0)
check_true("blocks 不越过音频末尾", all(e <= 10.0 for s, e in b4))
check("blocks 太短的丢掉", len(subs.merge_blocks([(5.0, 5.05)], 100.0, pad=0.0)), 0)

# 3 个词的句子不该被切成 "I'm tired" / "already."
three = subs.split_long(0.0, 12.0, "I'm tired already.", 6.0)
check("split_long 3 词不切", len(three), 1)
four = subs.split_long(0.0, 32.0, "The suite is pretty!", 6.0)
check("split_long 4 词切 2 片", len(four), 2)

print("通过 %d 项" % PASS)
if FAIL:
    print("\n失败 %d 项：" % len(FAIL))
    for f in FAIL:
        print("  - " + f)
    sys.exit(1)
print("全部通过")
