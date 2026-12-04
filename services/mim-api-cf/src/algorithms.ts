/**
 * 社区自研排序 / 相关性纯函数（从 services/mim-api/src/algorithms 逐段移植）。
 *
 * 与 Node 版保持同一口径：分词、BM25、热度、MMR 多样性、综合混合打分全部为纯函数，
 * 不依赖 better-sqlite3 / express，可直接在 Workers isolate 内运行；DB 配置读取在路由层完成。
 */

// ===== 分词与文本相似度（对应 Node algorithms/text.ts） =====

// CJK 统一表意文字主区：覆盖日常简体/繁体正文
const CJK_MAIN_START = 0x4e00; // 主区起始码位
const CJK_MAIN_END = 0x9fff; // 主区结束码位
// 扩展 A 区：生僻字与部分古籍用字，避免被判成拉丁符号而丢词
const CJK_EXT_A_START = 0x3400; // 扩展 A 起始码位
const CJK_EXT_A_END = 0x4dbf; // 扩展 A 结束码位
// 兼容表意区：历史编码兼容字符，统一并入 CJK 处理
const CJK_COMPAT_START = 0xf900; // 兼容区起始码位
const CJK_COMPAT_END = 0xfaff; // 兼容区结束码位

/** 判断单个码位是否属于需要按字切分的 CJK 区段。 */
export function isCjkCode(code: number): boolean {
  return (
    (code >= CJK_MAIN_START && code <= CJK_MAIN_END) || // 主区判定
    (code >= CJK_EXT_A_START && code <= CJK_EXT_A_END) || // 扩展 A 区判定
    (code >= CJK_COMPAT_START && code <= CJK_COMPAT_END) // 兼容区判定
  ); // 三个区段任一命中即为 CJK
}

// 中文停用字：单字级别剔除，二元词不受影响，避免把「的」「了」这类高频字当成强相关信号
const CJK_STOP_CHARS = new Set(['的', '了', '是', '我', '你', '他', '她', '它', '在', '和', '就', '不', '有', '这', '那', '也', '很', '与', '及', '把', '被', '吗', '吧', '呢', '啊']); // 停用字集合

// 拉丁停用词：英文虚词会显著抬高常见文档得分，检索时直接忽略
const LATIN_STOP_WORDS = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'is', 'are', 'was', 'were', 'be', 'been', 'it', 'this', 'that', 'as', 'at', 'by', 'from']); // 停用词集合

/** 全角转半角：仅处理 ASCII 可见区与全角空格，其余字符保持原样。 */
function foldFullWidth(code: number): number {
  if (code === 0x3000) return 0x20; // 全角空格归一为普通空格
  if (code >= 0xff01 && code <= 0xff5e) return code - 0xfee0; // 全角 ASCII 区整体平移
  return code; // 其余码位不处理
}

/** 归一化原文：全角转半角、统一小写、压缩空白。 */
export function normalizeText(input: string): string {
  const chars: string[] = []; // 逐字符重建，便于做码位级折叠
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0; // 取当前字符码位
    chars.push(String.fromCodePoint(foldFullWidth(code))); // 折叠后写回
  }
  return chars.join('').toLowerCase().replace(/\s+/g, ' ').trim(); // 小写、压缩空白并去首尾
}

/** 拉丁词轻量词形归一：只做最常见复数/所有格收缩，避免过度词干化误伤专有名词。 */
function stemLatin(word: string): string {
  if (word.length <= 3) return word; // 短词一律保留原形（如 api、ui）
  if (word.endsWith("'s")) return word.slice(0, -2); // 所有格去尾
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`; // studies → study
  if (word.endsWith('es') && word.length > 4) return word.slice(0, -2); // boxes → box
  if (word.endsWith('s')) return word.slice(0, -1); // 普通复数去尾
  return word; // 无匹配则保持原形
}

/** 把一段 CJK 字符序列展开为词项：单字保留、多字取相邻二元词。 */
function flushCjkRun(run: string, out: string[]): void {
  if (run.length === 1) { // 单字 CJK 序列：无相邻二元词，直接按停用字过滤
    if (!CJK_STOP_CHARS.has(run)) out.push(run); // 非停用字才入词
    return; // 单字处理完毕
  }
  for (let i = 0; i + 1 < run.length; i += 1) {
    const pair = run.slice(i, i + 2); // 取相邻两字
    if (CJK_STOP_CHARS.has(pair[0]) && CJK_STOP_CHARS.has(pair[1])) continue; // 两字都是停用字则丢弃
    out.push(pair); // 二元词入列
  }
}

/** 把一段拉丁/数字序列归一后入词。 */
function flushLatinRun(run: string, out: string[]): void {
  if (!run) return; // 空串直接返回
  const word = stemLatin(run.toLowerCase()); // 小写并做轻量词形归一
  if (word.length < 2) return; // 单字符不构成有效词项
  if (LATIN_STOP_WORDS.has(word)) return; // 停用词丢弃
  out.push(word); // 有效词入列
}

/** 分词主函数：中文二元切分 + 拉丁词归一，确定性可复现。 */
export function tokenize(input: string): string[] {
  const text = normalizeText(input); // 先归一化再切分
  const out: string[] = []; // 词项输出
  let cjkRun = ''; // 当前累积的 CJK 连续串
  let latinRun = ''; // 当前累积的拉丁/数字连续串
  const flushAll = (): void => {
    if (cjkRun) { flushCjkRun(cjkRun, out); cjkRun = ''; } // 提交 CJK 缓冲并清空
    if (latinRun) { flushLatinRun(latinRun, out); latinRun = ''; } // 提交拉丁缓冲并清空
  };
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0; // 取码位
    const isCjk = isCjkCode(code); // 是否 CJK
    const isLatin = /[a-z0-9]/.test(ch); // 是否拉丁字母或数字
    if (isCjk) {
      if (latinRun) { flushLatinRun(latinRun, out); latinRun = ''; } // 先提交拉丁缓冲
      cjkRun += ch; // 累积 CJK 串
      continue;
    }
    if (isLatin) {
      if (cjkRun) { flushCjkRun(cjkRun, out); cjkRun = ''; } // 先提交 CJK 缓冲
      latinRun += ch; // 累积拉丁串
      continue;
    }
    flushAll(); // 其它字符（空格/标点）作为边界统一提交
  }
  flushAll(); // 文本结尾补一次提交，避免尾部缓冲丢失
  return out;
}

/** 统计词频：用于 BM25 的词频项与相似度计算。 */
export function termFrequency(tokens: string[]): Map<string, number> {
  const freq = new Map<string, number>(); // 词 → 次数
  for (const token of tokens) freq.set(token, (freq.get(token) ?? 0) + 1); // 累加计数
  return freq;
}

/** Jaccard 相似度：集合交并比，用于衡量两段文本的词项重合度。 */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1; // 两个空集视为完全相似（都无信息量）
  let intersection = 0; // 交集大小
  for (const item of a) if (b.has(item)) intersection += 1; // 统计交集
  const union = a.size + b.size - intersection; // 并集大小
  return union === 0 ? 0 : intersection / union; // 并集为 0 时返回 0，避免除零
}

/** 生成词项集合（去重），供 Jaccard 与多样性重排使用。 */
export function tokenSet(input: string): Set<string> {
  return new Set(tokenize(input)); // 直接复用分词结果
}

// ===== BM25 相关性（对应 Node algorithms/bm25.ts） =====

/** 参与打分的字段：text 为字段原文，weight 为该字段的词频放大倍数（默认 1）。 */
export interface Bm25Field {
  text: string; // 字段原文
  weight?: number; // 字段权重：标题给 3，摘要 2，正文 1
}

/** 一个待打分文档：id 供回查业务行，fields 为参与打分的字段集合。 */
export interface Bm25Doc {
  id: string; // 业务主键
  fields: Bm25Field[]; // 字段集合
}

/** BM25 参数：k1 控制词频饱和速度，b 控制长度归一强度。 */
export interface Bm25Options {
  k1?: number; // 词频饱和参数，默认 1.2
  b?: number; // 长度归一参数，默认 0.75
}

/** 单条打分结果。 */
export interface Bm25Hit {
  id: string; // 业务主键
  score: number; // 相关性得分
}

/** 文档预处理结果：加权词频表与加权文档长度。 */
interface PreparedDoc {
  id: string; // 业务主键
  freq: Map<string, number>; // 加权词频
  length: number; // 加权长度（用于长度归一）
}

/** 预处理单个文档：把多字段词频按权重合并成一张表。 */
function prepareDoc(doc: Bm25Doc): PreparedDoc {
  const freq = new Map<string, number>(); // 合并后的加权词频
  let length = 0; // 加权总长度
  for (const field of doc.fields) {
    const weight = field.weight && field.weight > 0 ? field.weight : 1; // 权重非法时回落 1
    const tokens = tokenize(field.text ?? ''); // 字段分词
    if (tokens.length === 0) continue; // 空字段跳过，避免污染平均长度
    for (const token of tokens) {
      freq.set(token, (freq.get(token) ?? 0) + weight); // 按权重加权计数
      length += weight; // 长度同步按权重累加
    }
  }
  return { id: doc.id, freq, length };
}

/** 四舍五入到 4 位小数，避免浮点噪声让排序在等分时抖动。 */
function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000; // 保留 4 位
}

/** 对一组文档按查询词打 BM25 分并返回排序结果。 */
export function bm25Rank(query: string, docs: Bm25Doc[], options: Bm25Options = {}): Bm25Hit[] {
  const k1 = options.k1 ?? 1.2; // 默认饱和参数
  const b = options.b ?? 0.75; // 默认长度归一强度
  const queryTerms = Array.from(new Set(tokenize(query))); // 查询词去重，重复词不重复加权
  const prepared = docs.map(prepareDoc); // 预处理全部文档
  if (prepared.length === 0 || queryTerms.length === 0) { // 无文档或无查询词时短路，避免除零与空加权
    return docs.map((doc) => ({ id: doc.id, score: 0 })); // 全 0 分保持原序
  }
  const totalLength = prepared.reduce((sum, item) => sum + item.length, 0); // 语料总长度
  const avgLength = totalLength > 0 ? totalLength / prepared.length : 1; // 平均长度，0 时兜底 1
  const docFreq = new Map<string, number>(); // 词项文档频率
  for (const term of queryTerms) {
    let df = 0; // 命中该词的文档数
    for (const item of prepared) if (item.freq.has(term)) df += 1;
    docFreq.set(term, df);
  }
  const hits = prepared.map((item) => {
    let score = 0; // 累计得分
    const dl = item.length > 0 ? item.length : avgLength; // 空文档按平均长度处理
    for (const term of queryTerms) {
      const tf = item.freq.get(term); // 该词的加权词频
      if (!tf) continue; // 未命中则该项为 0
      const df = docFreq.get(term) ?? 0; // 文档频率
      const idf = Math.log(1 + (prepared.length - df + 0.5) / (df + 0.5)); // 逆文档频率：常见词权重低
      const norm = k1 * (1 - b + (b * dl) / avgLength); // 长度归一项
      score += idf * ((tf * (k1 + 1)) / (tf + norm)); // BM25 词项得分
    }
    return { id: item.id, score: round4(score) };
  });
  return hits.sort((left, right) => right.score - left.score || (left.id < right.id ? -1 : 1)); // 分数降序，同分按 id 稳定排序
}

// ===== 综合排序分（对应 Node algorithms/rank.ts） =====

/** 综合打分输入。 */
export interface BlendInput {
  relevance: number; // 相关性原始分（通常来自 BM25）
  ageDays: number; // 距今天数
  likes: number; // 点赞数
  replies: number; // 回复数
}

/** 综合打分参数。 */
export interface BlendOptions {
  halfLifeDays?: number; // 相关性半衰期（天），默认 7
  engagementWeight?: number; // 互动微调权重，默认 0.02
}

/** 半衰期衰减因子：ageDays=0 时为 1，等于半衰期时为 0.5。 */
export function freshnessDecay(ageDays: number, halfLifeDays = 7): number {
  const hl = Math.max(0.5, halfLifeDays); // 半衰期下限 0.5 天，避免除零
  const age = Math.max(0, Number.isFinite(ageDays) ? ageDays : 0); // 负年龄与非法值归零
  return Math.pow(0.5, age / hl); // 指数衰减
}

/** 计算综合排序分：relevance·decay + w·ln(1 + 2·likes + 3·replies)。 */
export function blendScore(input: BlendInput, options: BlendOptions = {}): number {
  const halfLifeDays = options.halfLifeDays ?? 7; // 默认半衰期 7 天
  const engagementWeight = options.engagementWeight ?? 0.02; // 默认互动权重 2%
  const relevance = Number.isFinite(input.relevance) ? Math.max(0, input.relevance) : 0; // 相关性非法归零
  const decay = freshnessDecay(input.ageDays, halfLifeDays); // 时效衰减
  const engagement = Math.log1p(2 * Math.max(0, input.likes ?? 0) + 3 * Math.max(0, input.replies ?? 0)); // 对数压缩的互动项
  return round4(relevance * decay + engagementWeight * engagement); // 合成并四舍五入
}

// ===== 热度算法（对应 Node algorithms/heat.ts） =====

/** 热度输入：全部为帖子当前的真实互动量。 */
export interface HeatInput {
  likes: number; // 点赞数
  replies: number; // 回复数
  views: number; // 浏览数
  favorites: number; // 收藏数
  createdAt: string; // 发布时间（ISO 串）
}

/** 热度权重与衰减参数。 */
export interface HeatOptions {
  likes?: number; // 点赞权重，默认 3
  replies?: number; // 回复权重，默认 5
  views?: number; // 浏览权重，默认 0.3
  favorites?: number; // 收藏权重，默认 6
  gravity?: number; // 重力指数，默认 1.5，越大越偏向新内容
}

/** 默认参数：回复/收藏的创作成本最高，权重最大；浏览最廉价，权重最小。 */
export const DEFAULT_HEAT_OPTIONS: Required<HeatOptions> = { likes: 3, replies: 5, views: 0.3, favorites: 6, gravity: 1.5 };

/** 求年龄小时数；发布时间无法解析时按 0 小时处理（视为刚发布，宁可稍微放大也不丢内容）。 */
function ageHoursOf(createdAt: string, now: Date): number {
  const created = Date.parse(createdAt); // 解析发布时间
  if (!Number.isFinite(created)) return 0; // 脏时间按刚发布处理
  return Math.max(0, (now.getTime() - created) / 3_600_000); // 负数年龄归零
}

/** 计算热度分：engagement / (ageHours + 2)^gravity。 */
export function heatScore(input: HeatInput, now: Date = new Date(), options: HeatOptions = {}): number {
  const cfg = { ...DEFAULT_HEAT_OPTIONS, ...options }; // 合并默认与覆盖参数
  const engagement =
    cfg.likes * Math.max(0, input.likes ?? 0) + // 点赞加权
    cfg.replies * Math.max(0, input.replies ?? 0) + // 回复加权
    cfg.favorites * Math.max(0, input.favorites ?? 0) + // 收藏加权
    cfg.views * Math.max(0, input.views ?? 0); // 浏览加权
  const ageHours = ageHoursOf(input.createdAt, now); // 年龄小时数
  const denominator = Math.pow(ageHours + 2, Math.max(0.5, cfg.gravity)); // 分母：常数 2 防除零
  return round4(engagement / denominator); // 输出热度分
}

/** 单条热度结果：id 供回查业务行，heat 为热度分。 */
export interface HeatHit {
  id: string; // 业务主键
  heat: number; // 热度分
}

/** 对一组条目按热度排序；同分按 id 稳定排序，保证分页结果稳定。 */
export function rankByHeat(
  items: Array<{ id: string } & HeatInput>,
  now: Date = new Date(),
  options: HeatOptions = {},
): HeatHit[] {
  return items
    .map((item) => ({ id: item.id, heat: heatScore(item, now, options) })) // 逐条算分
    .sort((left, right) => right.heat - left.heat || (left.id < right.id ? -1 : 1)); // 降序并稳定排序
}

// ===== MMR 多样性重排（对应 Node algorithms/mmr.ts） =====

/** 重排所需的回调：相关性取值与任意两条的相似度。 */
export interface MmrOptions<T> {
  relevance: (item: T) => number; // 相关性得分（越大越相关）
  similarity: (left: T, right: T) => number; // 相似度（0~1，越大越重复）
  lambda?: number; // 相关性权重，默认 0.7（相关为主、去重为辅）
}

/** 把相似度夹到 [0,1]，避免调用方返回越界值破坏公式。 */
function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0; // 非有限值视为不相似
  if (value < 0) return 0; // 下界夹取
  if (value > 1) return 1; // 上界夹取
  return value; // 区间内原样返回
}

/** 对候选集做 MMR 贪心重排，返回与输入等长的新数组（不改动入参）。 */
export function mmrRerank<T>(items: T[], options: MmrOptions<T>): T[] {
  const lambda = Number.isFinite(options.lambda ?? 0.7) ? Math.min(1, Math.max(0, options.lambda ?? 0.7)) : 0.7; // λ 夹到 [0,1]，非法回落 0.7
  if (items.length <= 1) return [...items]; // 0/1 条无需重排
  const remaining = items.map((item, index) => ({ item, index, rel: options.relevance(item) })); // 预计算相关性
  const selected: Array<{ item: T; index: number; rel: number }> = []; // 已选队列
  while (remaining.length > 0) {
    let bestPos = 0; // 本轮最优候选下标
    let bestScore = -Infinity; // 本轮最优分数
    for (let pos = 0; pos < remaining.length; pos += 1) {
      const candidate = remaining[pos]; // 当前候选
      let maxSim = 0; // 与已选集合的最大相似度
      for (const chosen of selected) {
        const sim = clamp01(options.similarity(candidate.item, chosen.item)); // 计算相似度并夹取
        if (sim > maxSim) maxSim = sim; // 记录最大值
      }
      const score = lambda * candidate.rel - (1 - lambda) * maxSim; // MMR 综合分
      if (score > bestScore + 1e-12) { bestScore = score; bestPos = pos; }
      else if (Math.abs(score - bestScore) <= 1e-12 && candidate.index < remaining[bestPos].index) { bestPos = pos; } // 同分按原始顺序
    }
    selected.push(remaining[bestPos]); // 选入本轮最优
    remaining.splice(bestPos, 1); // 从候选池移除
  }
  return selected.map((entry) => entry.item); // 返回重排后的条目
}

// ===== 算法权重配置（对应 Node algorithms/config.ts，DB 读取在路由层异步完成） =====

/** BM25 参数与字段权重。 */
export interface AlgorithmBm25Weights {
  k1: number; // 词频饱和参数
  b: number; // 长度归一强度
  title: number; // 标题字段权重
  summary: number; // 摘要字段权重
  body: number; // 正文字段权重
}

/** 综合排序参数。 */
export interface AlgorithmRankWeights {
  halfLifeDays: number; // 相关性半衰期（天）
  engagementWeight: number; // 互动对数项权重
}

/** 热度参数。 */
export interface AlgorithmHeatWeights {
  likes: number; // 点赞权重
  replies: number; // 回复权重
  views: number; // 浏览权重
  favorites: number; // 收藏权重
  gravity: number; // 年龄重力指数
}

/** 候选窗口：搜索 / 热榜各自的最大参与排序条数。 */
export interface AlgorithmWindow {
  search: number; // 搜索候选窗口
  trending: number; // 热榜候选窗口
}

/** 算法全量参数。 */
export interface AlgorithmWeights {
  bm25: AlgorithmBm25Weights; // 相关性
  rank: AlgorithmRankWeights; // 综合分
  heat: AlgorithmHeatWeights; // 热度
  window: AlgorithmWindow; // 窗口
}

/** 内置默认值：与接入时写入文档的口径一致。 */
export const DEFAULT_ALGORITHM_WEIGHTS: AlgorithmWeights = {
  bm25: { k1: 1.2, b: 0.75, title: 3, summary: 2, body: 1 }, // 标题权重最高
  rank: { halfLifeDays: 7, engagementWeight: 0.02 }, // 一周半衰期
  heat: { likes: 3, replies: 5, views: 0.3, favorites: 6, gravity: 1.5 }, // 创作成本越高权重越大
  window: { search: 5000, trending: 500 }, // 窗口上限：搜索全量可翻页，热榜取较大样本
};

/** site_settings 中保存算法参数的键。 */
export const ALGORITHM_WEIGHTS_KEY = 'community_algorithm_weights';

/** 数值夹取：非有限值直接回落默认，越界夹到区间。 */
function clamp(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number.NaN; // 只接受数字，字符串不隐式转换
  if (!Number.isFinite(num)) return fallback; // 非法值回落默认
  return Math.min(max, Math.max(min, num)); // 夹到区间
}

/** 深合并并夹取全部字段；patch 缺项保持 base 原值。 */
export function mergeAlgorithmWeights(base: AlgorithmWeights, patch: unknown): AlgorithmWeights {
  const p = (patch && typeof patch === 'object' ? patch : {}) as Partial<Record<keyof AlgorithmWeights, unknown>>; // 只接受对象
  const bm25 = (p.bm25 && typeof p.bm25 === 'object' ? p.bm25 : {}) as Partial<AlgorithmBm25Weights>; // BM25 段
  const rank = (p.rank && typeof p.rank === 'object' ? p.rank : {}) as Partial<AlgorithmRankWeights>; // 综合分段
  const heat = (p.heat && typeof p.heat === 'object' ? p.heat : {}) as Partial<AlgorithmHeatWeights>; // 热度段
  const windowCfg = (p.window && typeof p.window === 'object' ? p.window : {}) as Partial<AlgorithmWindow>; // 窗口段
  return {
    bm25: {
      k1: clamp(bm25.k1, base.bm25.k1, 0.1, 3), // k1 区间
      b: clamp(bm25.b, base.bm25.b, 0, 1), // b 区间
      title: clamp(bm25.title, base.bm25.title, 0, 10), // 标题权重区间
      summary: clamp(bm25.summary, base.bm25.summary, 0, 10), // 摘要权重区间
      body: clamp(bm25.body, base.bm25.body, 0, 10), // 正文权重区间
    },
    rank: {
      halfLifeDays: clamp(rank.halfLifeDays, base.rank.halfLifeDays, 0.5, 365), // 半衰期区间
      engagementWeight: clamp(rank.engagementWeight, base.rank.engagementWeight, 0, 1), // 互动权重区间
    },
    heat: {
      likes: clamp(heat.likes, base.heat.likes, 0, 50), // 点赞权重区间
      replies: clamp(heat.replies, base.heat.replies, 0, 50), // 回复权重区间
      views: clamp(heat.views, base.heat.views, 0, 50), // 浏览权重区间
      favorites: clamp(heat.favorites, base.heat.favorites, 0, 50), // 收藏权重区间
      gravity: clamp(heat.gravity, base.heat.gravity, 0.5, 3), // 重力区间
    },
    window: {
      search: Math.round(clamp(windowCfg.search, base.window.search, 50, 20000)), // 搜索窗口：至少 50 条
      trending: Math.round(clamp(windowCfg.trending, base.window.trending, 10, 5000)), // 热榜窗口：至少 10 条
    },
  };
}

/** 参数来源：便于接口回显与线上对账。 */
export type AlgorithmWeightSource = 'env' | 'settings' | 'default';
