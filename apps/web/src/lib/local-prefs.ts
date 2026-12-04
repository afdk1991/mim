/**
 * 本地偏好降级存储（纯前端，不接后端、不随账号上云）。
 *
 * 口径对齐 `appearance.ts readStoredMode` 与 `api/request.ts parseSession`：
 *   - 键名带版本段（`.v1`），结构升级时新增键隔离旧数据；
 *   - 读取走 try/catch，解析失败 / 类型不符一律回落空默认，不让脏值打崩视图；
 *   - 写入走 try/catch，隐私模式或存储不可用时静默回落本次内存态，不阻断交互；
 *   - 字段白名单校验：只接受声明过的字段与合法取值，多余键丢弃。
 *
 * 本轮只落地社区 / 图库偏好、搜索历史、最近浏览四类本地记录；
 * 社区列表偏好的接线点在遗留 `Community.tsx`，本轮仅提供读写能力，待该文件解锁后接入。
 */

/** 社区列表偏好：板块 / 类型 / 排序（当次会话的关键词、分页不落本地）。 */
export interface CommunityPrefs {
  board?: string; // 板块 slug
  kind?: string; // 内容类型
  sort?: string; // 排序口径
} // CommunityPrefs 结束

/** 图库偏好：排序 / 板块 / 只看收藏。 */
export interface GalleryPrefs {
  sort?: 'latest' | 'oldest' | 'favorites'; // 排序口径
  board_slug?: string; // 板块 slug
  favorited_only?: boolean; // 只看我的收藏
} // GalleryPrefs 结束

/** 最近浏览条目：帖子主键 + 标题 + 打开时刻。 */
export interface RecentThread {
  id: string; // 帖子主键
  title: string; // 帖子标题（列表回显用）
  opened_at: string; // 打开时刻 ISO8601
} // RecentThread 结束

/** 本地存储键：前缀 `mim.` + 域 + 用途 + 版本段。 */
const COMMUNITY_PREFS_KEY = 'mim.community.prefs.v1'; // 社区列表偏好
const GALLERY_PREFS_KEY = 'mim.gallery.prefs.v1'; // 图库偏好
const SEARCH_HISTORY_KEY = 'mim.community.search-history.v1'; // 搜索历史
const RECENT_THREADS_KEY = 'mim.recent.threads.v1'; // 最近浏览

/** 搜索历史与最近浏览的条数上限，超出按 LRU 淘汰最旧一条。 */
const HISTORY_LIMIT = 10; // 历史上限

/** 读取并解析本地原始值：空值 / 损坏 JSON / 存储异常统一回落 null。 */
function readRaw(key: string): unknown {
  try { // 进入尝试块，异常在下方统一捕获
    const raw = localStorage.getItem(key); // 读取本地记录
    return raw == null ? null : JSON.parse(raw); // 解析失败抛错由外层兜住
  } catch { // 捕获异常并转成本地化提示
    return null; // 脏数据或隐私模式按无记录处理
  } // try/catch 结束
} // readRaw 结束

/** 写入本地原始值：存储不可用时静默放弃持久化，不影响本次交互。 */
function writeRaw(key: string, value: unknown): void {
  try { // 进入尝试块，异常在下方统一捕获
    localStorage.setItem(key, JSON.stringify(value)); // 落盘
  } catch { // 捕获异常并转成本地化提示
    /* 存储被禁用时仅本次会话有效，不抛错 */
  } // try/catch 结束
} // writeRaw 结束

/** 取合法非空字符串字段：非字符串或纯空白回落 undefined。 */
function strField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined; // 裁剪后仍非空才保留
} // strField 结束

/** 规范化社区偏好：逐项白名单校验，非法字段丢弃。 */
function normalizeCommunityPrefs(raw: unknown): CommunityPrefs {
  if (!raw || typeof raw !== 'object') return {}; // 非对象按空偏好处理
  const source = raw as Record<string, unknown>; // 仅用于逐字段读取
  const out: CommunityPrefs = {}; // 清洗结果
  const board = strField(source.board); // 板块
  const kind = strField(source.kind); // 类型
  const sort = strField(source.sort); // 排序
  if (board) out.board = board; // 合法板块保留
  if (kind) out.kind = kind; // 合法类型保留
  if (sort) out.sort = sort; // 合法排序保留
  return out; // 返回清洗结果
} // normalizeCommunityPrefs 结束

/** 规范化图库偏好：排序只认三档枚举，收藏开关只认布尔。 */
function normalizeGalleryPrefs(raw: unknown): GalleryPrefs {
  if (!raw || typeof raw !== 'object') return {}; // 非对象按空偏好处理
  const source = raw as Record<string, unknown>; // 仅用于逐字段读取
  const out: GalleryPrefs = {}; // 清洗结果
  const sort = strField(source.sort); // 排序
  if (sort === 'latest' || sort === 'oldest' || sort === 'favorites') out.sort = sort; // 仅认枚举档
  const boardSlug = strField(source.board_slug); // 板块
  if (boardSlug) out.board_slug = boardSlug; // 合法板块保留
  if (typeof source.favorited_only === 'boolean') out.favorited_only = source.favorited_only; // 布尔开关原样保留
  return out; // 返回清洗结果
} // normalizeGalleryPrefs 结束

/** 读取社区列表偏好：无记录或脏值返回空对象。 */
export function readCommunityPrefs(): CommunityPrefs {
  return normalizeCommunityPrefs(readRaw(COMMUNITY_PREFS_KEY)); // 规范化后返回
} // readCommunityPrefs 结束

/** 写回社区列表偏好：只持久化白名单内字段。 */
export function writeCommunityPrefs(prefs: CommunityPrefs): void {
  writeRaw(COMMUNITY_PREFS_KEY, normalizeCommunityPrefs(prefs)); // 清洗后落盘
} // writeCommunityPrefs 结束

/** 读取图库偏好：无记录或脏值返回空对象。 */
export function readGalleryPrefs(): GalleryPrefs {
  return normalizeGalleryPrefs(readRaw(GALLERY_PREFS_KEY)); // 规范化后返回
} // readGalleryPrefs 结束

/** 写回图库偏好：只持久化白名单内字段。 */
export function writeGalleryPrefs(prefs: GalleryPrefs): void {
  writeRaw(GALLERY_PREFS_KEY, normalizeGalleryPrefs(prefs)); // 清洗后落盘
} // writeGalleryPrefs 结束

/** 规范化搜索历史：字符串数组去重、去空白、截断到上限。 */
function normalizeSearchHistory(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []; // 非数组按空历史处理
  const seen = new Set<string>(); // 去重索引
  const out: string[] = []; // 清洗结果
  // 循环体：逐项处理集合元素
  for (const item of raw) {
    const text = strField(item); // 逐条清洗
    if (text && !seen.has(text)) { // 条件判断：成立时进入该分支
      seen.add(text); // 登记已见
      out.push(text); // 保留合法词
    } // 条件结束
  } // 遍历结束
  return out.slice(0, HISTORY_LIMIT); // 截断到上限
} // normalizeSearchHistory 结束

/** 读取搜索历史：最新在前，无记录返回空数组。 */
export function readSearchHistory(): string[] {
  return normalizeSearchHistory(readRaw(SEARCH_HISTORY_KEY)); // 规范化后返回
} // readSearchHistory 结束

/**
 * 追加一条搜索词：已存在则提到最前（LRU），新词插到队首，超出上限淘汰最旧。
 * @param keyword 搜索关键词，纯空白视为无效记录
 * @returns 写回后的最新历史列表
 */
export function pushSearchHistory(keyword: string): string[] {
  const text = strField(keyword); // 清洗关键词
  const next = readSearchHistory().filter((item) => item !== text); // 先剔除同词，便于提到队首
  if (text) next.unshift(text); // 新词 / 重读词置顶
  const capped = next.slice(0, HISTORY_LIMIT); // 截断到上限
  writeRaw(SEARCH_HISTORY_KEY, capped); // 落盘
  return capped; // 返回最新列表
} // pushSearchHistory 结束

/** 规范化最近浏览：对象数组逐条校验主键与标题，重复主键去重。 */
function normalizeRecentThreads(raw: unknown): RecentThread[] {
  if (!Array.isArray(raw)) return []; // 非数组按空记录处理
  const seen = new Set<string>(); // 主键去重索引
  const out: RecentThread[] = []; // 清洗结果
  // 循环体：逐项处理集合元素
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue; // 跳过非对象条目
    const source = item as Record<string, unknown>; // 仅用于逐字段读取
    const id = strField(source.id); // 主键
    const title = strField(source.title); // 标题
    if (!id || !title || seen.has(id)) continue; // 缺字段或重复主键跳过
    const openedAt = typeof source.opened_at === 'string' && source.opened_at ? source.opened_at : new Date().toISOString(); // 时刻缺失补当前时间
    seen.add(id); // 登记主键
    out.push({ id, title, opened_at: openedAt }); // 保留合法条目
  } // 遍历结束
  return out.slice(0, HISTORY_LIMIT); // 截断到上限
} // normalizeRecentThreads 结束

/** 读取最近浏览：最新在前，无记录返回空数组。 */
export function readRecentThreads(): RecentThread[] {
  return normalizeRecentThreads(readRaw(RECENT_THREADS_KEY)); // 规范化后返回
} // readRecentThreads 结束

/**
 * 记录一条最近浏览：已浏览过则提到最前（LRU），超出上限淘汰最旧。
 * @param thread 帖子主键与标题
 * @returns 写回后的最近浏览列表
 */
export function pushRecentThread(thread: { id: string; title: string }): RecentThread[] {
  const id = strField(thread.id); // 清洗主键
  const title = strField(thread.title); // 清洗标题
  const prev = readRecentThreads().filter((row) => row.id !== id); // 先剔除同帖，便于提到队首
  if (id && title) prev.unshift({ id, title, opened_at: new Date().toISOString() }); // 新浏览置顶
  const capped = prev.slice(0, HISTORY_LIMIT); // 截断到上限
  writeRaw(RECENT_THREADS_KEY, capped); // 落盘
  return capped; // 返回最新列表
} // pushRecentThread 结束
