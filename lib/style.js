/**
 * 翻译口吻这一层：风格预设、给模型的写作要求、上下文拼装、翻译腔检测。
 *
 * 目的只有一个：让译文像人写的字幕，而不是像把原文逐词搬过来的文章。
 * 所有规则都写在这里，job/verify/面板共用同一份，避免三处口径不一致。
 */

export const STYLES = {
  natural: {
    label: '自然口语',
    brief: [
      '这是视频字幕，是给人一边看画面一边读的，不是文章。',
      '用短句，一句一个意思；一条字幕尽量不超过 18 个汉字，宁可断句也别写长句。',
      '像正常人说话：保留语气词（啊、嘛、吧、呢、诶），该粗就粗，该软就软，不替说话人抬高或压低语气。',
      '不用书面腔和翻译腔：不要「进行/使得/旨在/致力于/与此同时/不仅仅/极大地/显著地/在一定程度上」这类词。',
      '不要为了通顺加原文没有的信息，也不要省略原文有的态度；不写括号补充、不加解释。',
    ],
  },
  spoken: {
    label: '直播 / 口播',
    brief: [
      '这是直播或口播字幕，说话人是在即兴讲话。',
      '句子要短、要碎，允许口语的重复和停顿感；用「你/我」这种直呼，不用「您」除非原文是敬语。',
      '把语气词保留下来（啊、诶、嘛、对吧、就是说），删掉原文没有的客套。',
      '不写书面语连接词（然而、此外、因此），用「所以」「但是」这类。',
    ],
  },
  formal: {
    label: '正式 / 纪录片',
    brief: [
      '这是纪录片或正式场合的字幕，语气克制、信息密度高。',
      '用完整的短句，不用语气词，也不用网络用语。',
      '术语前后一致，第一次出现时按原文给全称，之后可用简称。',
      '不写「我们看到」「不得不说」这类评论性插入。',
    ],
  },
  subtitle: {
    label: '字幕组风格',
    brief: [
      '按字幕组的习惯处理：贴着原文走，句子短，节奏跟画面。',
      '专名、口头禅、称呼保持一致；角色语气差别要听得出来。',
      '允许适度意译让笑点和语气落地，但不改事实、不加梗。',
    ],
  },
}

export function styleBrief(styleKey) {
  const style = STYLES[styleKey] ?? STYLES.natural
  return { label: style.label, lines: style.brief }
}

/** 每个批次前面贴的那段「怎么写」要求。 */
export function briefBlock(styleKey, { target = 'zh', contextSize = 3, polish = false } = {}) {
  const style = styleBrief(styleKey)
  const lines = []
  if (polish) {
    lines.push('【润色任务】下面是已经译过的字幕，读起来有翻译腔。改写成正常人会说会写的中文。')
    lines.push('意思不变、信息不增不减、名字和数字不动；长度尽量不增加；只输出改写后的译文。')
  } else {
    lines.push(`【写作要求 · ${style.label}】`)
  }
  lines.push(...style.lines)
  lines.push(...[
    '清单里带 `U（同一句被切成 N 条：序号…）` 标记的，说明那几条是同一句话被切开的：先按整句理解',
    '再逐条给译文，让它们连起来读是一句通顺的中文，不要在每条里重复主语，也不要把同一个词劈到两行。',
    '中文语序和原文不同是正常的：该提前的前提、该后置的修饰，按中文习惯重排。',
    '译不出来的人名/专名保留原文，不要音译成一个新名字；同一角色在全片用同一个称呼。',
  ])
  lines.push(`目标语言：${target}。前后各 ${contextSize} 条上下文会一起给出，人称、称呼、时态要接得上。`)
  lines.push('返回格式：每行 `序号<TAB>译文`，序号就是行首那个数字（不是 U 后面的编号），一条都不能少。')
  return lines
}

/**
 * 批次上下文：前几条已译 + 后几条原文。
 * 批次边界是最容易翻车的地方——上一批的最后一句和这一批的第一句常常是同一句话。
 */
export function contextLines(cues, from, to, size = 3) {
  const before = []
  const after = []
  for (const cue of cues) {
    if (cue.i < from) before.push(cue)
    else if (cue.i > to) after.push(cue)
    if (before.length > size) before.shift()
  }
  const tail = after.slice(0, size)
  return {
    before: before.map((c) => `${c.i}\t${c.source}${c.translation ? `\n\t→ ${c.translation}` : ''}`),
    after: tail.map((c) => `${c.i}\t${c.source}`),
  }
}

/** 翻译腔标记：命中率高就提示润色，不改译文本身。 */
const STIFF = [
  '进行', '使得', '旨在', '致力于', '与此同时', '不仅仅', '极大地', '显著地',
  '在一定程度上', '需要注意的是', '总的来说', '这就是为什么', '作为一个', '方面',
  '的话', '我们认为', '值得注意的是',
]

export function stiffHits(text) {
  const hits = []
  for (const word of STIFF) {
    if (text.includes(word)) hits.push(word)
  }
  return hits
}

export function stiffReport(cues, { warnRatio = 0.15 } = {}) {
  const flagged = []
  for (const cue of cues) {
    const text = cue.translation ?? ''
    const hits = stiffHits(text)
    if (hits.length) flagged.push({ index: cue.i, hits, text: text.slice(0, 40) })
  }
  const ratio = cues.length ? flagged.length / cues.length : 0
  return { flagged, ratio, warn: ratio >= warnRatio }
}
