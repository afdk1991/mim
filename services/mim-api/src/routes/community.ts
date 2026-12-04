/** 社区与变现路由：论坛 / 付费阅读 / VIP / 钱包积分 / 独立商城 / 优惠码 / 推广分成 */

import { Router } from 'express'; // Express 路由容器
import { randomUUID } from 'node:crypto'; // 稳定主键生成
import { z } from 'zod'; // 入参声明式校验
import { AppError } from '@mim/core-domain'; // 统一业务异常
import { parse } from '../validate.js'; // 校验失败统一翻译
import { idempotency, optionalAuth, requireAuth, requirePermission } from '../middleware.js'; // 鉴权 / 可选鉴权 / 权限门禁 / 写操作幂等
import { auditText, assertPublicHttpUrl, verifyCaptcha } from '../security.js'; // 内容审核 / 远程链接 SSRF / 场景验证码
import { readPointsConfig } from '../commerce/config.js'; // 积分兑换比例与单笔上限配置
import { recordCommunityPurchase } from '../commerce/unified.js'; // 付费阅读落单统一交易域
import { computeDeduction, deductPoints, getPointsBalance } from '../commerce/points.js'; // 积分抵扣纯计算 + 事务扣减
import type { ApiDeps } from '../types.js'; // 引入依赖：声明本文件使用的外部能力
import { checkPostRateLimit, resolveQuota } from '../community/limits.js'; // 三期：发帖频控与配额
import { loadWeights, refreshRecommendScore, saveWeights, DEFAULT_WEIGHTS } from '../community/recommend.js'; // 三期：推荐指数
import { bm25Rank, blendScore, DEFAULT_ALGORITHM_WEIGHTS, jaccard, loadAlgorithmWeights, mmrRerank, rankByHeat, saveAlgorithmWeights, tokenSet } from '../algorithms/index.js'; // 自研算法包：BM25 / 综合分 / 多样性 / 热度 / 参数配置
import { DEFAULT_TABS, loadBoardTabs, saveBoardTabs, SORT_BY_KEYS, type TabInput } from '../community/tabs.js'; // 三期：板块 Tab 组合
import { readHomeSetting, writeHomeSetting, boardReviewEnabled, saveBoardReviewEnabled, type HomeView } from '../community/settings.js'; // 三期：首页指向与审核开关
import { findBlockedWord } from '../community/sensitive.js'; // 三期：本地敏感词校验 // 依赖容器
import { optionFlag } from './site-options.js'; // 后台「商城与付费」总开关：积分抵扣 / 会员购买 / 付费解锁
import { assertSafeObjectKey, mimeForObjectKey } from '../storage.js'; // 附件对象键安全校验（禁止路径穿越）+ 后缀推导 MIME
import { baseUrlOf } from './media.js'; // 附件签名下载复用媒体域的公网基址推导，避免两套口径并存
import { performCheckin } from '../growth/service.js'; // 签到统一走激励链（签到+发分+等级+徽章同事务）
import { parseLimit, parseOffset } from '../content/shared.js'; // 个人列表分页参数解析

const now = () => new Date().toISOString(); // 统一 UTC 时间

/** 商城订单状态合法枚举：与 shop_orders 表 CHECK 一致；非法筛选参数按 400 拒绝。 */
const SHOP_ORDER_STATUSES = ['pending', 'paid', 'delivered', 'refunded', 'cancelled'] as const;
/** 售后申请状态合法枚举：与 after_sales_requests 表 CHECK 一致；非法筛选参数按 400 拒绝。 */
const AFTER_SALES_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;

/** 图库 / 视频媒体入参：既支持站内路径与 http(s) 地址，也支持预签名直传后的对象键。 */
const mediaInputSchema = z // 入参声明：与发帖 / 编辑共用同一套媒体口径
  .object({ // 对象字段：声明结构中的一项数据
    kind: z.enum(['image', 'video']), // 媒体类型：图片 / 视频
    url: z.string().min(1).max(500).optional(), // 站内路径或 http(s) 直链
    object_key: z.string().min(1).max(512).optional(), // 预签名直传后的对象键
    poster_url: z.string().max(500).optional(), // 视频封面直链
    poster_key: z.string().min(1).max(512).optional(), // 视频封面对象键
    mime: z.string().max(160).optional(), // MIME：缺省按对象键后缀推导
    size_bytes: z.number().int().min(0).max(2_000_000_000).optional(), // 体积：以存储实测为准
    duration_seconds: z.number().int().min(0).max(86_400).optional(), // 视频时长（秒）
    width: z.number().int().min(0).max(16_384).optional(), // 视频 / 图片宽度
    height: z.number().int().min(0).max(16_384).optional(), // 视频 / 图片高度
  }) // 结束代码块：本层作用域收尾
  .refine((item) => !!item.url || !!item.object_key, { message: '媒体需要 url 或 object_key' }); // 必须二者其一，避免写入空媒体

/** 媒体入参的 TypeScript 形态：从 zod schema 推导，避免两处手写漂移。 */
type MediaInput = z.infer<typeof mediaInputSchema>; // 类型别名：复用校验声明

/** 媒体落库行：对象键与元数据分离存储，读接口再按权限签短时地址。 */
interface CommunityMediaRow { // 接口声明：约束落库字段
  kind: 'image' | 'video'; // 媒体类型
  url: string; // 外部 / 站内地址；对象键媒体此列为空串
  poster_url: string | null; // 封面直链
  storage_key: string | null; // 媒体对象键
  poster_key: string | null; // 封面对象键
  mime: string; // MIME
  size_bytes: number; // 体积
  duration_seconds: number; // 视频时长（秒）
  width: number; // 宽度
  height: number; // 高度
} // 接口声明结束

/** 图库列表行：媒体 + 原帖 + 板块 + 当前用户准入事实。 */
interface GalleryMediaRow extends CommunityMediaRow { // 继承媒体落库字段
  id: string; // 媒体主键
  thread_id: string; // 原帖
  sort_order: number; // 排序
  created_at: string; // 上传时间
  thread_title: string; // 原帖标题
  thread_summary: string; // 原帖摘要
  price_cents: number; // 单帖价格
  author_id: string | null; // 作者
  board_slug: string; // 板块 slug
  board_name: string; // 板块名
  board_price_cents: number; // 板块价格
  board_visibility: string; // 板块可见性
  author_name: string | null; // 作者名
  purchased: number; // 是否已购
  board_joined: number; // 是否已加入板块
  board_followed: number; // 是否已关注板块
  favorited: number; // 我是否已收藏
  favorite_count: number; // 收藏总数
} // 接口声明结束

/** 图库聚合行：只保留分组与封面需要的字段。 */
interface GalleryCollectionRow { // 接口声明：聚合查询结果
  id: string; // 媒体主键
  thread_id: string; // 原帖
  kind: 'image' | 'video'; // 媒体类型
  url: string; // 直链
  poster_url: string | null; // 封面直链
  storage_key: string | null; // 媒体对象键
  poster_key: string | null; // 封面对象键
  created_at: string; // 上传时间
  thread_title: string; // 原帖标题
  price_cents: number; // 单帖价格
  author_id: string | null; // 作者
  board_price_cents: number; // 板块价格
  board_visibility: string; // 板块可见性
  author_name: string | null; // 作者名
  purchased: number; // 是否已购
  board_joined: number; // 是否已加入板块
  board_followed: number; // 是否已关注板块
} // 接口声明结束

/** 收藏校验行：媒体 + 付费墙判定字段。 */
interface GalleryFavoriteRow { // 接口声明：收藏前校验
  id: string; // 媒体主键
  price_cents: number; // 单帖价格
  author_id: string | null; // 作者
  board_price_cents: number; // 板块价格
  board_visibility: string; // 板块可见性
  purchased: number; // 是否已购
  board_joined: number; // 是否已加入板块
  board_followed: number; // 是否已关注板块
} // 接口声明结束

/** 判断一个媒体引用是否对象键：站内路径 / 带协议地址之外的都按对象键处理。 */
function isObjectRef(value: string | null | undefined): value is string { // 定义函数 isObjectRef：统一识别存储引用
  if (!value) return false; // 空值不是对象键
  return !value.startsWith('/') && !/^[a-z][a-z0-9+.-]*:/i.test(value); // 排除站内路径与 http(s)/data: 等协议地址
} // 函数结束

/** 校验媒体地址：站内路径直接放行，绝对地址统一走 SSRF 白名单。 */
async function assertMediaUrl(raw: string, label: string) { // 定义函数 assertMediaUrl：封装媒体地址校验
  if (raw.startsWith('/')) return; // 站内相对路径无需远程校验
  void label; // 标签仅用于调用方可读性，这里无需参与校验
  await assertPublicHttpUrl(raw); // 远程地址复用既有 SSRF 防护
} // 函数结束

/** 对象键归属与存在性校验：与附件同一口径，拒绝挂他人文件或凭空键。 */
async function assertOwnedObjectKey(deps: ApiDeps, userId: string, key: string, label: string) { // 定义函数 assertOwnedObjectKey：封装对象键校验
  assertSafeObjectKey(key); // 先挡路径穿越
  if (!key.startsWith(`${userId}/`)) throw new AppError('FORBIDDEN', `${label}不属于当前账号`, { object_key: key }); // 首段必须是本人 user_id
  if (!deps.storage) throw new AppError('STORAGE_NOT_CONFIGURED', '对象存储未配置或不可用'); // 无存储时显式报错
  const head = await deps.storage.headObject(key); // 探测对象是否真的上传完成
  if (!head) throw new AppError('VALIDATION_FAILED', `${label}尚未上传完成或已失效`, { object_key: key }); // 不存在的对象不允许入库
  return head; // 返回存储实测元数据
} // 函数结束

/** 把媒体入参规范化为落库行：对象键媒体的体积 / MIME 以存储实测为准，避免客户端虚报。 */
async function normalizeCommunityMedia(deps: ApiDeps, userId: string, items: MediaInput[]): Promise<CommunityMediaRow[]> { // 定义函数 normalizeCommunityMedia：统一媒体入库口径
  const rows: CommunityMediaRow[] = []; // 结果集：按入参顺序落库
  for (const item of items) { // 逐个媒体校验
    let storageKey: string | null = null; // 默认无对象键
    let sizeBytes = item.size_bytes ?? 0; // 客户端上报体积仅作缺省
    let mime = item.mime ?? ''; // 客户端上报 MIME 仅作缺省
    if (item.object_key) { // 直传媒体：校验对象键并回读真实元数据
      const head = await assertOwnedObjectKey(deps, userId, item.object_key, '媒体'); // 复用附件校验口径
      storageKey = item.object_key; // 记录对象键
      sizeBytes = head.size_bytes ?? sizeBytes; // 以存储实测为准
      mime = mime || mimeForObjectKey(item.object_key); // 缺省按后缀推导
    } else if (item.url) { // 外链 / 站内地址媒体
      await assertMediaUrl(item.url, '媒体'); // SSRF 校验
    } // 结束条件分支：本层作用域收尾
    let posterKey: string | null = null; // 默认无封面对象键
    let posterUrl: string | null = null; // 默认无封面直链
    if (item.poster_key) { // 封面直传
      await assertOwnedObjectKey(deps, userId, item.poster_key, '视频封面'); // 封面同样要求归属本人且真实存在
      posterKey = item.poster_key; // 记录封面对象键
    } else if (item.poster_url) { // 封面外链
      await assertMediaUrl(item.poster_url, '视频封面'); // SSRF 校验
      posterUrl = item.poster_url; // 记录封面直链
    } // 结束条件分支：本层作用域收尾
    rows.push({ // 写回规范化行
      kind: item.kind, // 媒体类型
      url: item.url ?? '', // 对象键媒体 url 留空，避免把键当直链吐给前端
      poster_url: posterUrl, // 封面直链
      storage_key: storageKey, // 媒体对象键
      poster_key: posterKey, // 封面对象键
      mime: mime, // MIME
      size_bytes: sizeBytes, // 体积
      duration_seconds: item.duration_seconds ?? 0, // 时长
      width: item.width ?? 0, // 宽度
      height: item.height ?? 0, // 高度
    }); // 调用结束：参数列表与链式调用收尾
  } // 结束循环体：本层作用域收尾
  return rows; // 返回规范化结果
} // 函数结束

/** 规范化帖子封面：支持对象键（上传封面）与站内 / 外链地址。 */
async function normalizeCoverRef(deps: ApiDeps, userId: string, raw: string | null | undefined): Promise<string | null> { // 定义函数 normalizeCoverRef：统一封面口径
  if (!raw) return null; // 空值表示无封面
  if (isObjectRef(raw)) { // 对象键封面
    await assertOwnedObjectKey(deps, userId, raw, '封面'); // 归属与存在性校验
    return raw; // 原样存储对象键，列表 / 详情读出时再签地址
  } // 结束条件分支：本层作用域收尾
  await assertMediaUrl(raw, '封面'); // 站内 / 外链封面校验
  return raw; // 返回合法引用
} // 函数结束

/** 把对象键引用换成短时签名地址；非对象键（站内 / 外链）原样返回。 */
async function signObjectRef(deps: ApiDeps, req: Parameters<typeof baseUrlOf>[0], value: string | null): Promise<string> { // 定义函数 signObjectRef：统一签名出口
  if (!value) return ''; // 空值直接返回空串
  if (!isObjectRef(value)) return value; // 非对象键无需签名
  const storage = deps.storage; // 取存储适配器
  if (!storage) return ''; // 未配置存储时不暴露内部键
  try { // 签名失败不应中断列表 / 详情
    const presigned = await storage.presignDownload({ key: value, expires_seconds: 600, base_url: baseUrlOf(req as never, deps.env) }); // 10 分钟有效：覆盖一次浏览会话
    return presigned.url; // 只回签名地址
  } catch { // 对象被清理 / 存储故障
    return ''; // 回落为空，前端显示占位
  } // 结束异常分支
} // 函数结束

/** 图库媒体可见性：与帖子详情 / 附件严格同一口径（付费帖只认单帖解锁，免费帖才回落到板块准入）。 */
function mediaAccess( // 定义函数 mediaAccess：图库读接口与收藏共用
  row: { // 入参：帖子 / 板块 / 当前用户的准入事实
    price_cents: number; // 单帖价格
    purchased: number; // 是否已购
    author_id: string | null; // 作者
    board_price_cents: number; // 板块价格
    board_joined: number; // 是否已加入板块
    board_visibility: string; // 板块可见性
    board_followed: number; // 是否已关注板块
  }, // 入参声明结束
  userId: string, // 当前用户；匿名传空串
  level: number, // 当前 VIP 等级
): boolean { // 返回是否可见
  const threadPaidUnlocked = row.price_cents > 0 && (row.purchased > 0 || level > 0 || row.author_id === userId); // 单帖已购 / VIP / 作者本人
  const boardUnlocked = // 板块准入：付费板块需已加入或 VIP；followers 板块需已关注
    !(row.board_price_cents > 0 && row.board_joined === 0 && level === 0) && // 付费板块门槛
    !(row.board_visibility === 'followers' && row.board_followed === 0); // 关注可见板块门槛
  return row.price_cents > 0 ? threadPaidUnlocked : boardUnlocked; // 收费单帖不得因板块开放而放行
} // 函数结束

/** 图库时间区间边界：支持 YYYY-MM-DD 与完整 ISO；纯日期按当天首 / 末毫秒补全。 */
function galleryDateBound(raw: unknown, edge: 'start' | 'end'): string { // 定义函数 galleryDateBound：统一筛选边界口径
  const value = typeof raw === 'string' ? raw.trim() : ''; // 非字符串与空值一律视为未筛选
  if (!value) return ''; // 未传即不参与 where
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) { // 纯日期：本地口径按 UTC 整天覆盖
    return `${value}T${edge === 'start' ? '00:00:00.000' : '23:59:59.999'}Z`; // 首 / 末毫秒
  } // 结束条件分支
  const parsed = new Date(value); // 完整时间串按 ISO 解析
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString(); // 非法值忽略，避免整段筛选失效
} // 函数结束

/** 确保当前用户有钱包行；新用户开箱即 0 余额、100 积分。 */
function ensureWallet(deps: ApiDeps, userId: string) { // 定义函数 ensureWallet：封装可复用业务步骤
  const existing = deps.db.prepare('SELECT user_id, balance_cents, points FROM wallets WHERE user_id = ?').get(userId) as // 保存 existing：承载本步骤的计算结果供后续使用
    | { user_id: string; balance_cents: number; points: number } // 业务步骤：推进当前流程的下一项处理
    | undefined; // 业务步骤：推进当前流程的下一项处理
  if (existing) return existing; // 条件分支：仅在满足业务前置条件时继续
  const row = { user_id: userId, balance_cents: 0, points: 100 }; // 保存 row：承载本步骤的计算结果供后续使用
  deps.db.prepare('INSERT INTO wallets (user_id, balance_cents, points, updated_at) VALUES (?, ?, ?, ?)').run( // 预编译 SQL：固定语句结构后绑定参数执行
    userId, // 业务步骤：推进当前流程的下一项处理
    row.balance_cents, // 业务步骤：推进当前流程的下一项处理
    row.points, // 业务步骤：推进当前流程的下一项处理
    now(), // 业务步骤：推进当前流程的下一项处理
  ); // 调用结束：参数列表与链式调用收尾
  deps.db.prepare( // 预编译 SQL：固定语句结构后绑定参数执行
    `INSERT INTO wallet_transactions (id, user_id, kind, points, note, created_at) VALUES (?, ?, 'points', 100, '新用户见面礼', ?)`, // 业务步骤：推进当前流程的下一项处理
  ).run(`wt-${randomUUID()}`, userId, now()); // 执行写入：把参数落库并返回影响结果
  return row; // 返回结果：把本步骤产物交给调用方
} // 结束函数体：本层作用域收尾

/** 读取当前用户 Mim ID，用于积分转账备注。 */
function walletOfMember(deps: ApiDeps, userId: string): string { // 定义函数 walletOfMember：封装可复用业务步骤
  const row = deps.db.prepare('SELECT member_no FROM users WHERE id = ?').get(userId) as { member_no: string | null } | undefined; // 保存 row：承载本步骤的计算结果供后续使用
  return row?.member_no ?? userId; // 返回结果：把本步骤产物交给调用方
} // 结束函数体：本层作用域收尾

/** 当前有效 VIP 等级；0 表示非会员。 */
function vipLevel(deps: ApiDeps, userId: string): number {  const row = deps.db // 定义函数 vipLevel：封装可复用业务步骤
    .prepare(`SELECT level FROM vip_memberships WHERE user_id = ? AND status = 'active' AND expires_at > ? ORDER BY level DESC LIMIT 1`) // 预编译 SQL：固定语句结构后绑定参数执行
    .get(userId, now()) as { level: number } | undefined; // 查询单行：读取一条记录供判定使用
  return row?.level ?? 0; // 返回结果：把本步骤产物交给调用方
} // 结束函数体：本层作用域收尾

/** 当前用户是否有权查看某帖：免费 / 作者本人 / 已购 / VIP。 */
function hasThreadAccess(deps: ApiDeps, userId: string, threadId: string, priceCents: number): boolean { // 定义函数 hasThreadAccess：封装可复用业务步骤
  if (priceCents <= 0) return true; // 条件分支：仅在满足业务前置条件时继续
  if (deps.db.prepare('SELECT 1 AS ok FROM community_threads WHERE id = ? AND author_id = ?').get(threadId, userId)) return true; // 作者本人无需购买
  if (vipLevel(deps, userId) > 0) return true; // 条件分支：仅在满足业务前置条件时继续
  return !!deps.db.prepare('SELECT 1 AS ok FROM community_purchases WHERE user_id = ? AND thread_id = ?').get(userId, threadId); // 返回结果：把本步骤产物交给调用方
} // 结束函数体：本层作用域收尾

/** 当前用户等级：与 growth 路由同一口径（积分 / 订单 / 签到），用于板块发帖门槛。 */
function levelOfUser(deps: ApiDeps, userId: string): number { // 定义函数 levelOfUser：封装可复用业务步骤
  const points = (deps.db.prepare('SELECT points FROM wallets WHERE user_id = ?').get(userId) as { points: number } | undefined)?.points ?? 0; // 保存 points：承载本步骤的计算结果供后续使用
  const orders = (deps.db.prepare('SELECT COUNT(*) AS count FROM shop_orders WHERE user_id = ?').get(userId) as { count: number } | undefined)?.count ?? 0; // 保存 orders：承载本步骤的计算结果供后续使用
  return Math.min(10, 1 + Math.floor(points / 300) + Math.floor(orders / 3)); // 返回结果：把本步骤产物交给调用方
} // 结束函数体：本层作用域收尾

/** 板块访问：付费门槛 + followers 可见性；版主 / 创建者 / 运营不受关注限制。 */
function hasBoardAccess(deps: ApiDeps, userId: string, boardId: string, boardPriceCents?: number): boolean { // 定义函数 hasBoardAccess：封装可复用业务步骤
  const board = deps.db // 保存 board：承载本步骤的计算结果供后续使用
    .prepare('SELECT id, price_cents, visibility, created_by, moderator_id FROM community_boards WHERE id = ?') // 预编译 SQL：固定语句结构后绑定参数执行
    .get(boardId) as { id: string; price_cents: number; visibility: string; created_by: string | null; moderator_id: string | null } | undefined; // 查询单行：读取一条记录供判定使用
  if (!board) return false; // 条件分支：仅在满足业务前置条件时继续
  const price = boardPriceCents ?? board.price_cents; // 保存 price：承载本步骤的计算结果供后续使用
  if (price > 0 && vipLevel(deps, userId) === 0) { // 条件分支：仅在满足业务前置条件时继续
    const joined = deps.db.prepare('SELECT 1 AS ok FROM community_board_memberships WHERE board_id = ? AND user_id = ?').get(boardId, userId); // 保存 joined：承载本步骤的计算结果供后续使用
    if (!joined) return false; // 条件分支：仅在满足业务前置条件时继续
  } // 结束条件分支：本层作用域收尾
  if (board.visibility === 'followers' && board.created_by !== userId && board.moderator_id !== userId) { // 条件分支：仅在满足业务前置条件时继续
    const followed = deps.db.prepare('SELECT 1 AS ok FROM community_board_follows WHERE board_id = ? AND user_id = ?').get(boardId, userId); // 保存 followed：承载本步骤的计算结果供后续使用
    if (!followed) return false; // 条件分支：仅在满足业务前置条件时继续
  } // 结束条件分支：本层作用域收尾
  return true; // 返回结果：把本步骤产物交给调用方
} // 结束函数体：本层作用域收尾

/** 对外可见性口径：price_cents > 0 即付费板块（paid），否则按 visibility 列取值。 */
function effectiveVisibility(board: { price_cents: number; visibility: string }): string { // 定义函数 effectiveVisibility：封装可复用业务步骤
  return board.price_cents > 0 ? 'paid' : board.visibility; // 返回结果：把本步骤产物交给调用方
} // 结束代码块：本层作用域收尾

/** 当前用户是否可管理该板块：创建者 / 版主本人，或后续由运营权限端点放行。 */
function canModerateBoard(board: { created_by: string | null; moderator_id: string | null }, userId: string): boolean { // 定义函数 canModerateBoard：封装可复用业务步骤
  return board.created_by === userId || board.moderator_id === userId; // 返回结果：把本步骤产物交给调用方
} // 结束代码块：本层作用域收尾

/** 站内通知：落一条收件箱记录；自己触发自己、或收件人为空时直接跳过。 */
function notify( // 定义函数 notify：封装可复用业务步骤
  deps: ApiDeps, // 依赖容器：数据库等
  input: { userId: string | null | undefined; kind: string; threadId?: string | null; postId?: string | null; actorId: string; content: string }, // 通知内容
): void { // 函数体开始
  if (!input.userId || input.userId === input.actorId) return; // 无需自通知
  deps.db // 业务步骤：推进当前流程的下一项处理
    .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
      `INSERT INTO community_notifications (id, user_id, kind, thread_id, post_id, actor_id, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, // 收件箱一行
    ) // 调用结束：参数列表与链式调用收尾
    .run(`notif-${randomUUID()}`, input.userId, input.kind, input.threadId ?? null, input.postId ?? null, input.actorId, input.content.slice(0, 120), now()); // 执行写入：把参数落库并返回影响结果
} // 结束函数体：本层作用域收尾

/** 把 LIKE 关键词转成可安全嵌入正则的字面量，用于搜索高亮片段。 */
function escapeRegExp(value: string): string { // 定义函数 escapeRegExp：封装可复用业务步骤
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); // 返回结果：把本步骤产物交给调用方
} // 结束代码块：本层作用域收尾

/** 从正文中截取命中关键词的一段摘要，用 <mark> 标出命中词；未命中时回落标题 / 摘要。 */
function buildSnippet(text: string, keyword: string, radius = 40): string { // 定义函数 buildSnippet：封装可复用业务步骤
  const plain = text.replace(/\s+/g, ' ').trim(); // 压平空白，避免摘要里出现大段换行
  if (!plain) return ''; // 空正文直接返回
  const lower = plain.toLowerCase(); // 统一小写做不区分大小写匹配
  const at = lower.indexOf(keyword.toLowerCase()); // 命中位置
  const start = at < 0 ? 0 : Math.max(0, at - radius); // 命中点前留一段上下文
  const slice = plain.slice(start, start + radius * 2 + keyword.length); // 截取片段
  const html = slice.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char] as string)); // 先转义，再插高亮标签
  if (!keyword) return html; // 无关键词时只返回转义文本
  return html.replace(new RegExp(escapeRegExp(keyword), 'gi'), (hit) => `<mark>${hit}</mark>`); // 高亮命中词
} // 结束代码块：本层作用域收尾

/** 标签合法字符：中文 / 字母 / 数字 / 下划线 / 短横 / 井号 / 间隔号 / 空格；长度由归一化后校验。 */
const TAG_NAME_RE = /^[\p{L}\p{N}_#·\- ]{2,12}$/u; // 仅放行可见字符，杜绝分隔符 / 控制字符混入标签名

/** 标签归一化：去首尾空白、折叠内部连续空格、小写；非法（长度 2–12 或字符不在白名单）返回 null。 */
function normalizeTag(raw: string): { slug: string; name: string } | null { // 定义函数 normalizeTag：发帖标签入参清洗与去重键生成
  const name = String(raw ?? '').trim().replace(/\s+/g, ' '); // 折叠空白，避免「前端 」与「前端」被当成两个标签
  if (name.length < 2 || name.length > 12) return null; // 长度口径：2–12 字，超出交由路由层 400
  if (!TAG_NAME_RE.test(name)) return null; // 字符白名单不命中：拒绝分隔符 / 特殊符号
  return { slug: name.toLowerCase(), name }; // slug 为去重键（小写归一化），name 为展示名原样保留
} // normalizeTag 结束

/** 批量回读一批帖子挂载的标签：按 thread_id 分组，供列表 / 详情一次性回带，避免逐帖 N+1 查询。 */
function tagsForThreadIds(deps: ApiDeps, threadIds: string[]): Map<string, Array<{ slug: string; name: string }>> { // 定义函数 tagsForThreadIds：关系表字典连表批量读取
  const map = new Map<string, Array<{ slug: string; name: string }>>(); // 主键 → 标签数组
  if (threadIds.length === 0) return map; // 空集合不发起 SQL
  const placeholders = threadIds.map(() => '?').join(', '); // 占位符与入参一一绑定，不拼接外部字符串
  const rows = deps.db // 预编译 SQL：关系表连标签字典，按帖子分组回读
    .prepare(
      `SELECT tt.thread_id AS thread_id, tg.slug, tg.name
         FROM community_thread_tags tt
         JOIN community_tags tg ON tg.id = tt.tag_id
        WHERE tt.thread_id IN (${placeholders})
        ORDER BY tg.name ASC`,
    ) // 调用结束：参数列表与链式调用收尾
    .all(...threadIds) as Array<{ thread_id: string; slug: string; name: string }>; // 查询多行：读取列表供分组
  for (const row of rows) { // 逐行归入对应帖子
    const list = map.get(row.thread_id) ?? []; // 取既有数组，首帖时新建
    list.push({ slug: row.slug, name: row.name }); // 追加标签
    map.set(row.thread_id, list); // 回写分组
  } // 循环结束
  return map; // 返回分组结果
} // tagsForThreadIds 结束

/** 建板块门槛：等级阈值与每人数量上限；板块配置为 0 时回落环境变量 / 内置默认。 */
function createLimits(deps: ApiDeps, board: { create_min_level?: number | null; create_max_per_user?: number | null }): { minLevel: number; maxPerUser: number } { // 定义函数 createLimits：封装可复用业务步骤
  const env = deps.env; // 保存 env：承载本步骤的计算结果供后续使用
  const minLevel = (board.create_min_level ?? 0) > 0 ? (board.create_min_level as number) : Number(env.MIM_COMMUNITY_CREATE_MIN_LEVEL ?? '5') || 5; // 保存 minLevel：承载本步骤的计算结果供后续使用
  const maxPerUser = (board.create_max_per_user ?? 0) > 0 ? (board.create_max_per_user as number) : Number(env.MIM_COMMUNITY_CREATE_MAX ?? '3') || 3; // 保存 maxPerUser：承载本步骤的计算结果供后续使用
  return { minLevel, maxPerUser }; // 返回结果：把本步骤产物交给调用方
} // 结束代码块：本层作用域收尾

/** 钱包余额是否足够；不足抛带 details 的校验错误，前端可识别。 */
function requireBalance(deps: ApiDeps, userId: string, amount: number): { balance_cents: number; points: number } { // 定义函数 requireBalance：封装可复用业务步骤
  const wallet = ensureWallet(deps, userId); // 保存 wallet：承载本步骤的计算结果供后续使用
  if (wallet.balance_cents < amount) // 条件分支：仅在满足业务前置条件时继续
    throw new AppError('VALIDATION_FAILED', '余额不足，请先在钱包用卡密充值', { // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
      reason: 'INSUFFICIENT_BALANCE', // 对象字段：声明结构中的一项数据
      required_cents: amount, // 对象字段：声明结构中的一项数据
      balance_cents: wallet.balance_cents, // 对象字段：声明结构中的一项数据
    }); // 结束代码块：本层作用域收尾
  return wallet; // 返回结果：把本步骤产物交给调用方
} // 结束代码块：本层作用域收尾

/** 扣余额并写一条消费流水。 */
function debit(deps: ApiDeps, userId: string, amount: number, refType: string, refId: string, note: string) { // 定义函数 debit：封装可复用业务步骤
  ensureWallet(deps, userId); // 先保证钱包行存在，否则首次消费的 UPDATE 会静默落空
  deps.db.prepare('UPDATE wallets SET balance_cents = balance_cents - ?, updated_at = ? WHERE user_id = ?').run(amount, now(), userId); // 预编译 SQL：固定语句结构后绑定参数执行
  deps.db // 业务步骤：推进当前流程的下一项处理
    .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
      `INSERT INTO wallet_transactions (id, user_id, kind, amount_cents, ref_type, ref_id, note, created_at) VALUES (?, ?, 'consume', ?, ?, ?, ?, ?)`, // 业务步骤：推进当前流程的下一项处理
    ) // 调用结束：参数列表与链式调用收尾
    .run(`wt-${randomUUID()}`, userId, -amount, refType, refId, note, now()); // 执行写入：把参数落库并返回影响结果
} // 结束函数体：本层作用域收尾

/** 加余额并写一条充值 / 退款流水。 */
function credit(deps: ApiDeps, userId: string, amount: number, kind: 'recharge' | 'refund' | 'commission', note: string) { // 定义函数 credit：封装可复用业务步骤
  ensureWallet(deps, userId); // 先保证钱包行存在，避免首次充值 / 退款 / 分成的 UPDATE 静默落空
  deps.db.prepare('UPDATE wallets SET balance_cents = balance_cents + ?, updated_at = ? WHERE user_id = ?').run(amount, now(), userId); // 预编译 SQL：固定语句结构后绑定参数执行
  deps.db // 业务步骤：推进当前流程的下一项处理
    .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
      `INSERT INTO wallet_transactions (id, user_id, kind, amount_cents, note, created_at) VALUES (?, ?, ?, ?, ?, ?)`, // 业务步骤：推进当前流程的下一项处理
    ) // 调用结束：参数列表与链式调用收尾
    .run(`wt-${randomUUID()}`, userId, kind, amount, note, now()); // 执行写入：把参数落库并返回影响结果
} // 结束函数体：本层作用域收尾

/** 计算优惠码折扣：fixed 固定立减，percent 百分比（value=20 即 8 折）。 */
function couponDiscount(deps: ApiDeps, code: string | undefined, amount: number): { code: string | null; discount: number; couponId: string | null } { // 定义函数 couponDiscount：封装可复用业务步骤
  if (!code) return { code: null, discount: 0, couponId: null }; // 条件分支：仅在满足业务前置条件时继续
  const coupon = deps.db.prepare('SELECT * FROM coupons WHERE code = ? AND active = 1').get(code.toUpperCase()) as // 保存 coupon：承载本步骤的计算结果供后续使用
    | { id: string; kind: 'fixed' | 'percent'; value: number; min_amount_cents: number; max_uses: number; used_count: number; expires_at: string | null } // 业务步骤：推进当前流程的下一项处理
    | undefined; // 业务步骤：推进当前流程的下一项处理
  if (!coupon) throw new AppError('NOT_FOUND', '优惠码不存在或已停用'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
  if (coupon.expires_at && coupon.expires_at < now()) throw new AppError('VALIDATION_FAILED', '优惠码已过期'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
  if (coupon.max_uses > 0 && coupon.used_count >= coupon.max_uses) throw new AppError('VALIDATION_FAILED', '优惠码已使用完'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
  if (amount < coupon.min_amount_cents) // 条件分支：仅在满足业务前置条件时继续
    throw new AppError('VALIDATION_FAILED', `订单满 ${(coupon.min_amount_cents / 100).toFixed(2)} 元可用`, { // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
      reason: 'COUPON_MIN_AMOUNT', // 对象字段：声明结构中的一项数据
      min_amount_cents: coupon.min_amount_cents, // 对象字段：声明结构中的一项数据
    }); // 结束代码块：本层作用域收尾
  const discount = coupon.kind === 'fixed' ? Math.min(coupon.value, amount) : Math.min(Math.round((amount * coupon.value) / 100), amount); // 保存 discount：承载本步骤的计算结果供后续使用
  return { code: coupon.id, discount, couponId: coupon.id }; // 返回结果：把本步骤产物交给调用方
} // 结束代码块：本层作用域收尾

// 本路由承载的全部命名空间前缀：鉴权与幂等只挂在这些前缀上，
// 避免裸 router.use 全局拦截穿过本 router 的其他命名空间（如后台 /admin）请求。
const COMMUNITY_PREFIXES = ['/community', '/vip', '/wallet', '/shop', '/coupons', '/referral', '/after-sales']; // 保存 COMMUNITY_PREFIXES：承载本步骤的计算结果供后续使用（/after-sales 为用户侧售后查询，同样要求登录）

export function createCommunityRouter(deps: ApiDeps): Router { // 定义函数 createCommunityRouter：封装可复用业务步骤
  const router = Router(); // 保存 router：承载本步骤的计算结果供后续使用

  // ---- 公开只读端点：先于 requireAuth 注册，匿名访客也可读取权威展示配置 ----

  /** 论坛设为首页：读取当前首页指向（community 论坛 / portal 门户），权威配置由前端消费。 */
  router.get('/community/home-setting', (_req, res) => { // 路由 GET /community/home-setting：注册入口并绑定鉴权与处理逻辑
    res.json({ home: readHomeSetting(deps.db) }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 板块 Tab 栏目配置读取：缺省清单 + 板块持久化覆盖，公开供板块页渲染。 */
  router.get('/community/boards/:slug/tabs', (req, res) => { // 路由 GET /community/boards/:slug/tabs：注册入口并绑定鉴权与处理逻辑
    const board = deps.db.prepare('SELECT id, status FROM community_boards WHERE slug = ?').get(req.params.slug) as // 保存 board：承载本步骤的计算结果供后续使用
      | { id: string; status: string } // 业务步骤：推进当前流程的下一项处理
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!board) throw new AppError('NOT_FOUND', '板块不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    res.json({ tabs: loadBoardTabs(deps.db, board.id) }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 推荐指数权重读取：公开当前生效权重（环境变量覆盖不在此回显，仅回显持久化 / 默认值）。 */
  router.get('/community/recommend-weights', (_req, res) => { // 路由 GET /community/recommend-weights：注册入口并绑定鉴权与处理逻辑
    res.json({ weights: loadWeights(deps.env, deps.db), defaults: DEFAULT_WEIGHTS }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  // ---- 运营管理端点：先于 requireAuth 注册，requirePermission 内部识别超管引导令牌通道 ----

  /** 待审核板块队列：运营查看 pending 板块列表。 */
  router.get('/community/boards/pending', requirePermission('appearance:write'), (_req, res) => { // 路由 GET /community/boards/pending：注册入口并绑定鉴权与处理逻辑
    const boards = deps.db // 保存 boards：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT b.id, b.slug, b.name, b.description, b.icon, b.price_cents, b.visibility, b.status, b.created_by, b.created_at,
                u.display_name AS creator_name
           FROM community_boards b LEFT JOIN users u ON u.id = b.created_by
          WHERE b.status = 'pending' ORDER BY b.created_at ASC`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(); // 查询多行：读取列表供批量处理
    res.json({ boards }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 审核通过：板块上架，普通访客可见可发帖。 */
  router.post('/community/boards/:slug/approve', requirePermission('appearance:write'), (req, res) => { // 路由 POST /community/boards/:slug/approve：注册入口并绑定鉴权与处理逻辑
    const board = deps.db.prepare('SELECT id, status FROM community_boards WHERE slug = ?').get(req.params.slug) as { id: string; status: string } | undefined; // 保存 board：承载本步骤的计算结果供后续使用
    if (!board) throw new AppError('NOT_FOUND', '板块不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (board.status !== 'pending') throw new AppError('CONFLICT', '该板块不在待审核队列'); // 业务拒绝 CONFLICT：以统一错误码终止当前请求
    deps.db.prepare("UPDATE community_boards SET status = 'active', review_note = NULL, reviewed_at = ? WHERE id = ?").run(now(), board.id); // 预编译 SQL：固定语句结构后绑定参数执行
    res.json({ ok: true, slug: req.params.slug, status: 'active' }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 审核驳回：记录原因，板块保持不可见。 */
  router.post('/community/boards/:slug/reject', requirePermission('appearance:write'), (req, res) => { // 路由 POST /community/boards/:slug/reject：注册入口并绑定鉴权与处理逻辑
    const board = deps.db.prepare('SELECT id, status FROM community_boards WHERE slug = ?').get(req.params.slug) as { id: string; status: string } | undefined; // 保存 board：承载本步骤的计算结果供后续使用
    if (!board) throw new AppError('NOT_FOUND', '板块不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (board.status !== 'pending') throw new AppError('CONFLICT', '该板块不在待审核队列'); // 业务拒绝 CONFLICT：以统一错误码终止当前请求
    const body = parse(z.object({ note: z.string().max(200).default('') }), req.body); // 保存 body：承载本步骤的计算结果供后续使用
    deps.db.prepare("UPDATE community_boards SET status = 'rejected', review_note = ?, reviewed_at = ? WHERE id = ?").run(body.note, now(), board.id); // 预编译 SQL：固定语句结构后绑定参数执行
    res.json({ ok: true, slug: req.params.slug, status: 'rejected' }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 论坛设为首页：运营写入首页指向（community 论坛 / portal 门户），权威配置供前端消费。 */
  router.put('/community/home-setting', requirePermission('appearance:write'), (req, res) => { // 路由 PUT /community/home-setting：注册入口并绑定鉴权与处理逻辑
    const body = parse(z.object({ home: z.enum(['community', 'portal']) }), req.body); // 保存 body：承载本步骤的计算结果供后续使用
    writeHomeSetting(deps.db, body.home as HomeView, now()); // 业务步骤：推进当前流程的下一项处理
    res.json({ ok: true, home: readHomeSetting(deps.db) }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 建板块审核开关：运营读取 / 切换新板块是否进入 pending 队列。 */
  router.get('/community/review-setting', requirePermission('appearance:write'), (_req, res) => { // 路由 GET /community/review-setting：注册入口并绑定鉴权与处理逻辑
    res.json({ review_enabled: boardReviewEnabled(deps.db, deps.env) }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾
  router.put('/community/review-setting', requirePermission('appearance:write'), (req, res) => { // 路由 PUT /community/review-setting：注册入口并绑定鉴权与处理逻辑
    const body = parse(z.object({ enabled: z.boolean() }), req.body); // 保存 body：承载本步骤的计算结果供后续使用
    saveBoardReviewEnabled(deps.db, body.enabled, now()); // 业务步骤：推进当前流程的下一项处理
    res.json({ ok: true, review_enabled: boardReviewEnabled(deps.db, deps.env) }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 推荐指数权重：运营持久化可调权重；环境变量 JSON 覆盖仍优先生效。 */
  router.put('/community/recommend-weights', requirePermission('appearance:write'), (req, res) => { // 路由 PUT /community/recommend-weights：注册入口并绑定鉴权与处理逻辑
    const body = parse( // 保存 body：承载本步骤的计算结果供后续使用
      z.object({ // 业务步骤：推进当前流程的下一项处理
        views: z.number().min(0).max(1000).optional(), // 对象字段：声明结构中的一项数据
        replies: z.number().min(0).max(1000).optional(), // 对象字段：声明结构中的一项数据
        favorites: z.number().min(0).max(1000).optional(), // 对象字段：声明结构中的一项数据
        rating: z.number().min(0).max(1000).optional(), // 对象字段：声明结构中的一项数据
        halfLifeDays: z.number().min(0.5).max(365).optional(), // 对象字段：声明结构中的一项数据
      }), // 结束代码块：本层作用域收尾
      req.body, // 读取请求：取得入参、身份或上下文
    ); // 调用结束：参数列表与链式调用收尾
    const current = loadWeights(deps.env, deps.db); // 保存 current：承载本步骤的计算结果供后续使用
    const merged = { ...current, ...Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)) }; // 保存 merged：承载本步骤的计算结果供后续使用
    saveWeights(deps.db, merged, now()); // 业务步骤：推进当前流程的下一项处理
    res.json({ ok: true, weights: loadWeights(deps.env, deps.db) }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /**
   * 算法参数读取：注册在匿名守卫之前，避免被 requireAuth 提前拦截；
   * 只回显数值参数与来源，不含任何用户数据，匿名与登录用户均可对账。
   */
  router.get('/community/algorithm-weights', requirePermission('appearance:write'), (_req, res) => { // 路由 GET /community/algorithm-weights：运营只读
    const loaded = loadAlgorithmWeights(deps.env, deps.db); // 读取生效参数与来源
    res.json({ weights: loaded.weights, defaults: DEFAULT_ALGORITHM_WEIGHTS, source: loaded.source }); // 回显参数、默认值与来源
  }); // 结束函数体：本层作用域收尾

  /** 算法参数写入：局部覆盖并落 site_settings，幂等可重复提交；环境变量覆盖仍优先。 */
  router.put('/community/algorithm-weights', requirePermission('appearance:write'), (req, res) => { // 路由 PUT：需要 appearance:write 权限
    const body = parse( // 入参校验：只接受已知分段，未知字段直接拒绝
      z.object({ // 允许多段局部提交
        bm25: z.object({ k1: z.number(), b: z.number(), title: z.number(), summary: z.number(), body: z.number() }).partial().optional(), // BM25 段（可缺项）
        rank: z.object({ halfLifeDays: z.number(), engagementWeight: z.number() }).partial().optional(), // 综合分段（可缺项）
        heat: z.object({ likes: z.number(), replies: z.number(), views: z.number(), favorites: z.number(), gravity: z.number() }).partial().optional(), // 热度段（可缺项）
        window: z.object({ search: z.number(), trending: z.number() }).partial().optional(), // 窗口段（可缺项）
      }).strict(), // 拒绝未知字段，避免拼写错误静默失效
      req.body, // 请求体
    ); // 校验结束
    const saved = saveAlgorithmWeights(deps.db, body, now()); // 合并 + 夹取 + 幂等 upsert
    res.json({ weights: saved, source: loadAlgorithmWeights(deps.env, deps.db).source }); // 返回落库后的完整参数与生效来源
  }); // 结束函数体：本层作用域收尾

  // 匿名可读白名单：只放 GET 的列表 / 详情，写操作仍逐条走 requireAuth。  // 路径按完整 originalUrl 匹配（router.use 带前缀注册后 req.path 会被裁剪，不能用于这里）。
  const ANONYMOUS_READ_PATTERNS = [
    /^\/api\/v1\/community\/overview$/, // 社区首页聚合
    /^\/api\/v1\/community\/boards$/, // 板块列表
    /^\/api\/v1\/community\/boards\/[^/]+$/, // 板块详情（匿名只读；不存在返回 404，不被鉴权掩盖）
    /^\/api\/v1\/community\/threads$/, // 帖子列表
    /^\/api\/v1\/community\/threads\/[^/]+$/, // 帖子详情
    /^\/api\/v1\/community\/threads\/[^/]+\/attachments\/[^/]+\/download$/, // 附件签名下载（免费帖访客可下，付费帖在处理函数内按解锁口径拦截）
    /^\/api\/v1\/community\/search$/, // 社区搜索（标题 / 摘要 / 正文 + 板块 / 标签分组）
    /^\/api\/v1\/community\/authors\/[^/]+$/, // 作者公开卡（昵称 / Mim ID / 等级 / 徽章 / 发帖数 / 获赞；不含收藏关注）
    /^\/api\/v1\/community\/trending$/, // 社区热榜（只读聚合，无个人数据）
    /^\/api\/v1\/community\/gallery\/items$/, // 图库 / 视频列表：按帖子权限过滤，锁定项不下发地址
    /^\/api\/v1\/community\/gallery\/collections$/, // 图库聚合：按帖 / 按作者分组
    /^\/api\/v1\/vip\/plans$/, // VIP 套餐
    /^\/api\/v1\/shop\/products$/, // 商城商品列表
  ];
  // 已下线的公开读旧地址：处理器已删，显式放行到路由层返回 404，避免被私密读鉴权拦成 401。
  const REMOVED_READ_PATTERNS = [
    /^\/api\/v1\/community\/tags$/, // 热门标签目录（目录检索中心下线）
    /^\/api\/v1\/community\/archive$/, // 按月归档（目录检索中心下线）
  ];
  router.use(COMMUNITY_PREFIXES, (req, res, next) => { // 按「方法 + 路径」分流：读放行、写要登录
    const method = req.method.toUpperCase(); // 统一大写，避免大小写绕过
    const pathname = req.originalUrl.split('?')[0] ?? ''; // 去掉查询串
    const publicRead = (method === 'GET' || method === 'HEAD') && ANONYMOUS_READ_PATTERNS.some((pattern) => pattern.test(pathname)); // 仅安全方法命中白名单才放行
    if (publicRead) { optionalAuth(req, res, next); return; } // 匿名放行；带令牌时保留个人化字段
    const removedRead = (method === 'GET' || method === 'HEAD') && REMOVED_READ_PATTERNS.some((pattern) => pattern.test(pathname)); // 已下线旧读路径
    if (removedRead) { next(); return; } // 落到路由层 404，不提前鉴权
    // /vip 命名空间保留的私密操作只有 POST /vip/subscribe（写方法，下方仍拦登录）；
    // GET 未命中白名单的均为已下线的定价规则旧地址，放行到路由层返回 404，避免鉴权层 401 掩盖「路由不存在」。
    if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/api/v1/vip/')) { next(); return; }
    requireAuth(req, res, next); // 其余（全部写操作 + 私密读）仍要求会话
  });
  router.use(COMMUNITY_PREFIXES, idempotency); // 写操作幂等，防重复扣款 / 重复发卡

  /** 社区首页聚合：板块、统计、当前会员与钱包。 */
  router.get('/community/overview', (req, res) => { // 路由 GET /community/overview：注册入口并绑定鉴权与处理逻辑
    const userId = req.user?.id ?? ''; // 匿名可读：无会话时用空串，个人化字段自然回落为 0
    const boards = deps.db // 保存 boards：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT b.slug, b.name, b.description, b.icon, b.sort_order, b.price_cents,
                b.visibility, b.post_min_level, b.status,
                (SELECT COUNT(*) FROM community_board_memberships m WHERE m.board_id = b.id AND m.user_id = ?) AS joined,
                (SELECT COUNT(*) FROM community_board_follows cf WHERE cf.board_id = b.id AND cf.user_id = ?) AS followed,
                (SELECT COUNT(*) FROM community_threads t WHERE t.board_id = b.id AND t.status = 'published') AS thread_count,
                CASE WHEN b.moderator_id = ? OR b.created_by = ? THEN 1 ELSE 0 END AS is_moderator
         FROM community_boards b
         WHERE b.status = 'active' OR b.created_by = ? OR b.moderator_id = ?
         ORDER BY b.sort_order ASC`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(userId, userId, userId, userId, userId, userId); // 查询多行：读取列表供批量处理
    const stats = deps.db // 保存 stats：承载本步骤的计算结果供后续使用
      .prepare(`SELECT COUNT(*) AS threads, COALESCE(SUM(views), 0) AS views, COALESCE(SUM(likes), 0) AS likes FROM community_threads WHERE status = 'published'`) // 预编译 SQL：固定语句结构后绑定参数执行
      .get(); // 查询单行：读取一条记录供判定使用
    const wallet = userId ? ensureWallet(deps, userId) : { user_id: '', balance_cents: 0, points: 0 }; // 匿名不建钱包行，返回只读零值快照
    const level = vipLevel(deps, userId); // 保存 level：承载本步骤的计算结果供后续使用
    const vip = deps.db // 保存 vip：承载本步骤的计算结果供后续使用
      .prepare(`SELECT plan_id, level, expires_at FROM vip_memberships WHERE user_id = ? AND status = 'active' AND expires_at > ? ORDER BY level DESC LIMIT 1`) // 预编译 SQL：固定语句结构后绑定参数执行
      .get(userId, now()) as { plan_id: string; level: number; expires_at: string } | undefined; // 查询单行：读取一条记录供判定使用
    res.json({ boards, stats, wallet, vip_level: level, vip: vip ?? null, user_level: levelOfUser(deps, userId) }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 板块列表。 */
  router.get('/community/boards', (req, res) => { // 路由 GET /community/boards：注册入口并绑定鉴权与处理逻辑
    const userId = req.user?.id ?? ''; // 匿名可读：无会话时 joined / followed / is_moderator 回落为 0
    const boards = deps.db // 保存 boards：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT b.slug, b.name, b.description, b.icon, b.price_cents,
                b.visibility, b.post_min_level, b.status,
                (SELECT COUNT(*) FROM community_board_memberships m WHERE m.board_id = b.id AND m.user_id = ?) AS joined,
                (SELECT COUNT(*) FROM community_board_follows cf WHERE cf.board_id = b.id AND cf.user_id = ?) AS followed,
                (SELECT COUNT(*) FROM community_threads t WHERE t.board_id = b.id AND t.status = 'published') AS thread_count,
                CASE WHEN b.moderator_id = ? OR b.created_by = ? THEN 1 ELSE 0 END AS is_moderator
         FROM community_boards b
         WHERE b.status = 'active' OR b.created_by = ? OR b.moderator_id = ?
         ORDER BY b.sort_order ASC`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(userId, userId, userId, userId, userId, userId); // 查询多行：读取列表供批量处理
    res.json({ boards }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 板块详情：匿名只读，返回板块元信息；不存在或未上线返回 404（不被鉴权中间件掩盖成 401）。 */
  router.get('/community/boards/:slug', (req, res) => { // 路由 GET /community/boards/:slug：注册入口并绑定鉴权
    const slug = String(req.params.slug ?? '').trim(); // 板块别名，去首尾空白
    const userId = req.user?.id ?? ''; // 匿名可读：无会话时个人化字段回落为空用户
    const board = deps.db // 预编译查询：按 slug 取单板块元信息
      .prepare(
        `SELECT b.id, b.slug, b.name, b.description, b.icon, b.sort_order, b.price_cents,
                b.visibility, b.post_min_level, b.status, b.created_by, b.moderator_id,
                (SELECT COUNT(*) FROM community_threads t WHERE t.board_id = b.id AND t.status = 'published') AS thread_count,
                (SELECT COUNT(*) FROM community_board_memberships m WHERE m.board_id = b.id AND m.user_id = ?) AS joined,
                (SELECT COUNT(*) FROM community_board_follows cf WHERE cf.board_id = b.id AND cf.user_id = ?) AS followed,
                CASE WHEN b.moderator_id = ? OR b.created_by = ? THEN 1 ELSE 0 END AS is_moderator
         FROM community_boards b
         WHERE b.slug = ?`,
      ) // 命中板块后再校验可见性：未上线板块仅创建者 / 版主可见
      .get(userId, userId, userId, userId, slug) as // 查询单行：读取一条记录供判定使用
      | (Record<string, unknown> & { status: string; created_by: string | null; moderator_id: string | null })
      | undefined; // 未命中落 undefined
    if (!board || (board.status !== 'active' && board.created_by !== userId && board.moderator_id !== userId)) { // 条件分支：不存在或未上线
      throw new AppError('NOT_FOUND', '板块不存在'); // 404：与帖子详情同一错误码口径
    } // 可见性校验结束
    res.json({ board }); // 输出板块元信息
  }); // 结束函数体：本层作用域收尾

  /** 帖子列表：板块 / 形态 / 排序 / 关键词 / 分页。 */
  router.get('/community/threads', async (req, res) => { // 路由 GET /community/threads：注册入口并绑定鉴权与处理逻辑
    const userId = req.user?.id ?? ''; // 匿名可读：无会话时个人化过滤回落为空用户
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : ''; // 保存 q：承载本步骤的计算结果供后续使用
    const board = typeof req.query.board === 'string' && req.query.board !== 'all' ? req.query.board : ''; // 保存 board：承载本步骤的计算结果供后续使用
    const kind = typeof req.query.kind === 'string' && req.query.kind !== 'all' ? req.query.kind : ''; // 保存 kind：二级类型过滤（text/video/gallery/series/qa/poll）
    const tag = typeof req.query.tag === 'string' && req.query.tag !== 'all' ? req.query.tag.trim() : ''; // 保存 tag：标签 slug 过滤
    const sort = ['hot', 'views', 'replies', 'favorites', 'rating', 'recommend'].includes(String(req.query.sort)) // 保存 sort：承载本步骤的计算结果供后续使用
      ? String(req.query.sort) // 业务步骤：推进当前流程的下一项处理
      : 'latest'; // 业务步骤：推进当前流程的下一项处理
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '24'), 10) || 24, 1), 60); // 保存 limit：承载本步骤的计算结果供后续使用
    const offset = Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0); // 分页偏移：0 起算，非法值回落首页
    const where: string[] = ["t.status = 'published'", "(b.status = 'active' OR b.created_by = ? OR b.moderator_id = ?)"]; // 保存 where：承载本步骤的计算结果供后续使用
    const args: unknown[] = [userId, userId]; // 保存 args：承载本步骤的计算结果供后续使用
    if (board) { // 条件分支：仅在满足业务前置条件时继续
      where.push('b.slug = ?'); // 业务步骤：推进当前流程的下一项处理
      args.push(board); // 业务步骤：推进当前流程的下一项处理
    } // 结束条件分支：本层作用域收尾
    if (kind) { // 条件分支：仅在满足业务前置条件时继续
      where.push('t.kind = ?'); // 业务步骤：推进当前流程的下一项处理
      args.push(kind); // 业务步骤：推进当前流程的下一项处理
    } // 结束条件分支：本层作用域收尾
    if (tag) { // 条件分支：标签过滤走关系表子查询，避免 JOIN 放大分页行数
      where.push('t.id IN (SELECT tt.thread_id FROM community_thread_tags tt JOIN community_tags tg ON tg.id = tt.tag_id WHERE tg.slug = ?)'); // 命中该标签的帖子主键集合
      args.push(tag); // 业务步骤：推进当前流程的下一项处理
    } // 结束条件分支：本层作用域收尾
    if (q) { // 条件分支：仅在满足业务前置条件时继续
      where.push('(t.title LIKE ? OR t.summary LIKE ? OR t.body LIKE ?)'); // 标题 / 摘要 / 正文三处命中，避免只搜标题漏掉正文
      args.push(`%${q}%`, `%${q}%`, `%${q}%`); // 业务步骤：推进当前流程的下一项处理
    } // 结束函数体：本层作用域收尾
    const order = // 保存 order：承载本步骤的计算结果供后续使用
      sort === 'hot' // 赋值：更新当前作用域中的状态
        ? 't.likes DESC, t.views DESC, t.last_activity_at DESC' // 业务步骤：推进当前流程的下一项处理
        : sort === 'views' // 业务步骤：推进当前流程的下一项处理
          ? 't.views DESC, t.last_activity_at DESC' // 业务步骤：推进当前流程的下一项处理
          : sort === 'replies' // 业务步骤：推进当前流程的下一项处理
            ? 't.reply_count DESC, t.last_activity_at DESC' // 业务步骤：推进当前流程的下一项处理
            : sort === 'favorites' // 业务步骤：推进当前流程的下一项处理
              ? 'favorite_count DESC, t.last_activity_at DESC' // 业务步骤：推进当前流程的下一项处理
              : sort === 'rating' // 业务步骤：推进当前流程的下一项处理
                ? 'rating_avg DESC, rating_count DESC, t.last_activity_at DESC' // 业务步骤：推进当前流程的下一项处理
                : sort === 'recommend' // 业务步骤：推进当前流程的下一项处理
                  ? 't.recommend_score DESC, t.last_activity_at DESC' // 业务步骤：推进当前流程的下一项处理
                  : 't.last_activity_at DESC'; // 业务步骤：推进当前流程的下一项处理
    const total = (deps.db // 真分页总数：与列表同 WHERE 同参数，避免两套口径漂移
      .prepare(`SELECT COUNT(*) AS n FROM community_threads t JOIN community_boards b ON b.id = t.board_id WHERE ${where.join(' AND ')}`) // 预编译 SQL：固定语句结构后绑定参数执行
      .get(...args) as { n: number }).n; // 查询单行：读取一条记录供判定使用
    const rows = deps.db // 保存 rows：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT t.id, t.title, t.summary, t.kind, t.cover_url, t.price_cents, t.views, t.likes, t.reply_count,
                t.pinned, t.locked AS reply_locked,
                t.recommend_score,
                t.created_at, t.last_activity_at, t.author_id, b.slug AS board_slug, b.name AS board_name, b.price_cents AS board_price_cents,
                b.visibility AS board_visibility, b.post_min_level AS board_post_min_level,
                u.display_name AS author_name,
                (SELECT COUNT(*) FROM community_purchases p WHERE p.thread_id = t.id AND p.user_id = ?) AS purchased,
                (SELECT COUNT(*) FROM community_favorites f WHERE f.thread_id = t.id AND f.user_id = ?) AS favorited,
                (SELECT COUNT(*) FROM community_favorites f WHERE f.thread_id = t.id) AS favorite_count,
                (SELECT ROUND(AVG(r.rating), 2) FROM community_ratings r WHERE r.thread_id = t.id) AS rating_avg,
                (SELECT COUNT(*) FROM community_ratings r WHERE r.thread_id = t.id) AS rating_count,
                (SELECT COUNT(*) FROM community_board_memberships m WHERE m.board_id = b.id AND m.user_id = ?) AS board_joined,
                (SELECT COUNT(*) FROM community_board_follows cf WHERE cf.board_id = b.id AND cf.user_id = ?) AS board_followed
         FROM community_threads t
         JOIN community_boards b ON b.id = t.board_id
         LEFT JOIN users u ON u.id = t.author_id
         WHERE ${where.join(' AND ')}
         ORDER BY t.pinned DESC, ${order}
         LIMIT ? OFFSET ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(userId, userId, userId, userId, ...args, limit, offset); // 查询多行：读取列表供批量处理
    const level = vipLevel(deps, userId); // 保存 level：承载本步骤的计算结果供后续使用
    const items = await Promise.all((rows as Array<Record<string, unknown> & { cover_url: string | null; price_cents: number; purchased: number; board_price_cents: number; board_joined: number; board_visibility: string; board_followed: number; author_id: string | null }>).map(async (row) => { // 保存 items：承载本步骤的计算结果供后续使用
      const boardOpen = // 与详情 hasBoardAccess 同口径：付费板块需已加入或 VIP；followers 板块需已关注
        !(row.board_price_cents > 0 && row.board_joined === 0 && level === 0) && // 付费板块门槛
        !(row.board_visibility === 'followers' && row.board_followed === 0); // 关注可见板块门槛
      const threadOpen = row.price_cents > 0 && (row.purchased > 0 || level > 0 || row.author_id === userId); // 单帖已购 / VIP / 作者本人
      const locked = !boardOpen && !threadOpen; // 与详情 unlocked = boardUnlocked || threadPaidUnlocked 严格同源
      const cover = locked ? '' : await signObjectRef(deps, req, row.cover_url); // 锁帖不签发封面，避免对象键封面绕过付费墙
      return { ...row, cover_url: cover, locked }; // 封面换成短时地址后下发
    })); // 结束函数体：本层作用域收尾
    const rowIds = (rows as Array<{ id: string }>).map((row) => row.id); // 原始行主键列表：与 items 顺序一一对应
    const tagMap = tagsForThreadIds(deps, rowIds); // 批量回带标签，避免逐帖 N+1 查询
    const itemsWithTags = items.map((entry, index) => ({ ...entry, tags: tagMap.get(rowIds[index]) ?? [] })); // 每帖附 tags 数组（无标签为空数组）
    res.json({ items: itemsWithTags, total, offset, limit, sort, vip_level: level }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束代码块：本层作用域收尾

  /** 帖子详情：未解锁时隐藏正文与回复。 */
  router.get('/community/threads/:id', async (req, res) => { // 路由 GET /community/threads/:id：注册入口并绑定鉴权与处理逻辑
    const userId = req.user?.id ?? ''; // 匿名可读：无会话时购买 / 收藏 / 点赞等个人化字段回落为 false
    const id = req.params.id; // 保存 id：承载本步骤的计算结果供后续使用
    const thread = deps.db // 保存 thread：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT t.*, b.slug AS board_slug, b.id AS board_id, b.name AS board_name, b.price_cents AS board_price_cents,
                b.visibility AS board_visibility, b.status AS board_status, b.created_by AS board_created_by, b.moderator_id AS board_moderator_id,
                u.display_name AS author_name,
                (SELECT COUNT(*) FROM community_purchases p WHERE p.thread_id = t.id AND p.user_id = ?) AS purchased,
                (SELECT COUNT(*) FROM community_favorites f WHERE f.thread_id = t.id AND f.user_id = ?) AS favorited,
                (SELECT COUNT(*) FROM community_board_follows cf WHERE cf.board_id = b.id AND cf.user_id = ?) AS board_followed,
                (SELECT ROUND(AVG(r.rating), 2) FROM community_ratings r WHERE r.thread_id = t.id) AS rating_avg,
                (SELECT COUNT(*) FROM community_ratings r WHERE r.thread_id = t.id) AS rating_count,
                (SELECT rating FROM community_ratings r WHERE r.thread_id = t.id AND r.user_id = ?) AS my_rating
         FROM community_threads t JOIN community_boards b ON b.id = t.board_id LEFT JOIN users u ON u.id = t.author_id
         WHERE t.id = ? AND t.status = 'published'`,
      ) // 调用结束：参数列表与链式调用收尾
      .get(userId, userId, userId, userId, id) as // 查询单行：读取一条记录供判定使用
      | (Record<string, unknown> & { // 业务步骤：推进当前流程的下一项处理
          price_cents: number; // 对象字段：声明结构中的一项数据
          purchased: number; // 对象字段：声明结构中的一项数据
          board_id: string; // 对象字段：声明结构中的一项数据
          board_price_cents: number; // 对象字段：声明结构中的一项数据
          body: string; // 对象字段：声明结构中的一项数据
          favorited: number; // 对象字段：声明结构中的一项数据
          board_followed: number; // 对象字段：声明结构中的一项数据
          board_created_by: string | null; // 对象字段：声明结构中的一项数据
          board_moderator_id: string | null; // 对象字段：声明结构中的一项数据
          board_status: string; // 对象字段：声明结构中的一项数据
          author_id: string | null; // 对象字段：声明结构中的一项数据
          accepted_post_id: string | null; // 对象字段：声明结构中的一项数据
        }) // 结束代码块：本层作用域收尾
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (thread.board_status !== 'active' && thread.board_created_by !== userId && thread.board_moderator_id !== userId && thread.author_id !== userId) { // 条件分支：仅在满足业务前置条件时继续
      throw new AppError('NOT_FOUND', '帖子不存在'); // 待审核 / 被驳回板块的帖子对普通访客不可见
    } // 结束条件分支：本层作用域收尾
    // 浏览计数：同一账号对同一帖子只计一次（终身），刷新 / 反复进入不重复累加。
    // 先用 INSERT OR IGNORE 抢去重账本的主键，只有真正插入成功时才 +1，避免并发下双计。
    const firstView = userId !== '' && deps.db // 匿名单次浏览不写去重账本，避免空用户键污染
      .prepare('INSERT OR IGNORE INTO community_thread_views (thread_id, user_id, created_at) VALUES (?, ?, ?)')
      .run(id, userId, new Date().toISOString()).changes > 0; // 首次浏览标记
    if (firstView) { // 只有首次浏览才写浏览量
      deps.db.prepare('UPDATE community_threads SET views = views + 1 WHERE id = ?').run(id); // 预编译 SQL：固定语句结构后绑定参数执行
      refreshRecommendScore(deps, id); // 浏览量计入推荐指数
    } // 首次浏览分支结束
    // 列表与详情同源：写入后一次性回读浏览量与推荐指数，避免「views 已 +1、分数还是写前快照」的短暂不自洽
    const current = deps.db.prepare('SELECT views, recommend_score FROM community_threads WHERE id = ?').get(id) as {
      views: number; // 真实浏览量（含本次首访）
      recommend_score: number; // 与上面浏览量同一次读取的推荐指数
    };
    const boardUnlocked = hasBoardAccess(deps, userId, thread.board_id, thread.board_price_cents); // 保存 boardUnlocked：承载本步骤的计算结果供后续使用
    // 板块会员准入 + 单帖已购两条解锁路径：付费帖可单独购买，不强制先加入板块；免费内容仍受板块门槛约束。
    const threadPaidUnlocked = thread.price_cents > 0 && hasThreadAccess(deps, userId, id, thread.price_cents); // 保存 threadPaidUnlocked：承载本步骤的计算结果供后续使用
    const unlocked = boardUnlocked || threadPaidUnlocked; // 保存 unlocked：承载本步骤的计算结果供后续使用
    const liked = !!deps.db.prepare('SELECT 1 AS ok FROM community_thread_likes WHERE thread_id = ? AND user_id = ?').get(id, userId); // 保存 liked：承载本步骤的计算结果供后续使用
    // 媒体可见口径与附件完全一致：单帖收费只认单帖解锁，免费帖才回落到板块准入，防止付费墙被板块开放绕过。
    const mediaVisible = thread.price_cents > 0 ? threadPaidUnlocked : boardUnlocked; // 保存 mediaVisible：承载本步骤的计算结果供后续使用
    const mediaRows = deps.db // 保存 mediaRows：承载本步骤的计算结果供后续使用
      .prepare('SELECT id, kind, url, poster_url, storage_key, poster_key, mime, size_bytes, duration_seconds, width, height, sort_order FROM community_thread_media WHERE thread_id = ? ORDER BY sort_order ASC') // 预编译 SQL：固定语句结构后绑定参数执行
      .all(id) as Array<CommunityMediaRow & { id: string; sort_order: number }>; // 查询多行：读取列表供批量处理
    const media = mediaVisible // 解锁才签发短时地址；对象键绝不直接回给前端
      ? await Promise.all(mediaRows.map(async (item) => ({ // 逐个签名：媒体与封面分别换短时地址
          id: item.id, // 媒体主键
          kind: item.kind, // 图片 / 视频
          url: item.storage_key ? await signObjectRef(deps, req, item.storage_key) : item.url, // 对象键媒体签发地址
          poster_url: item.poster_key ? await signObjectRef(deps, req, item.poster_key) : (item.poster_url ?? ''), // 封面同理
          mime: item.mime, // MIME：前端据此决定渲染方式
          size_bytes: item.size_bytes, // 体积
          duration_seconds: item.duration_seconds, // 视频时长
          width: item.width, // 宽度
          height: item.height, // 高度
          sort_order: item.sort_order, // 排序
        }))) // 结束签名映射
      : []; // 锁帖不下发任何媒体地址
    const coverUrl = mediaVisible ? await signObjectRef(deps, req, thread.cover_url as string | null) : ''; // 封面同样按可见性签发
    const options = deps.db // 保存 options：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT o.id, o.label,
                (SELECT COUNT(*) FROM community_poll_votes v WHERE v.option_id = o.id) AS votes,
                (SELECT COUNT(*) FROM community_poll_votes v WHERE v.option_id = o.id AND v.user_id = ?) AS mine
         FROM community_poll_options o WHERE o.thread_id = ? ORDER BY o.sort_order ASC`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(userId, id) as Array<{ id: string; label: string; votes: number; mine: number }>; // 查询多行：读取列表供批量处理
    const myVote = deps.db.prepare('SELECT option_id FROM community_poll_votes WHERE thread_id = ? AND user_id = ?').get(id, userId) as // 保存 myVote：承载本步骤的计算结果供后续使用
      | { option_id: string } // 业务步骤：推进当前流程的下一项处理
      | undefined; // 业务步骤：推进当前流程的下一项处理
    const postLimit = Math.min(Math.max(parseInt(String(req.query.post_limit ?? '50'), 10) || 50, 1), 200); // 回复分页：单页上限 200，避免长楼一次拉爆
    const postOffset = Math.max(parseInt(String(req.query.post_offset ?? '0'), 10) || 0, 0); // 回复分页偏移
    const postsTotal = unlocked // 保存 postsTotal：仅解锁时统计，避免把锁帖的回复数量透给未购用户
      ? (deps.db.prepare('SELECT COUNT(*) AS n FROM community_posts WHERE thread_id = ? AND deleted_at IS NULL').get(id) as { n: number }).n // 已删回复不计入
      : 0; // 锁帖不外泄回复数
    const posts = unlocked // 保存 posts：承载本步骤的计算结果供后续使用
      ? deps.db // 业务步骤：推进当前流程的下一项处理
          .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
            `SELECT p.id, p.content, p.parent_id, p.author_id, p.created_at, u.display_name AS author_name, u.member_no AS author_member_no
             FROM community_posts p LEFT JOIN users u ON u.id = p.author_id
             WHERE p.thread_id = ? AND p.deleted_at IS NULL ORDER BY p.created_at ASC LIMIT ? OFFSET ?`,
          ) // 调用结束：参数列表与链式调用收尾
          .all(id, postLimit, postOffset) // 查询多行：读取列表供批量处理
      : []; // 业务步骤：推进当前流程的下一项处理
    const attachments = unlocked // 附件位：与媒体分开，仅解锁后下发；只回元数据，不回对象键
      ? deps.db.prepare('SELECT id, name, mime, size_bytes, sort_order FROM community_thread_attachments WHERE thread_id = ? ORDER BY sort_order ASC').all(id) // 预编译 SQL：固定语句结构后绑定参数执行
      : []; // 锁帖不暴露附件清单
    const episodes = unlocked && thread.kind === 'series' // 保存 episodes：承载本步骤的计算结果供后续使用
      ? deps.db.prepare('SELECT id, title, media_url, poster_url, sort_order FROM community_series_episodes WHERE thread_id = ? ORDER BY sort_order ASC').all(id) // 预编译 SQL：固定语句结构后绑定参数执行
      : []; // 业务步骤：推进当前流程的下一项处理
    const acceptedPost = unlocked && thread.accepted_post_id // 保存 acceptedPost：承载本步骤的计算结果供后续使用
      ? deps.db.prepare('SELECT p.id, p.content, p.created_at, u.display_name AS author_name FROM community_posts p LEFT JOIN users u ON u.id = p.author_id WHERE p.id = ?').get(thread.accepted_post_id) // 预编译 SQL：固定语句结构后绑定参数执行
      : null; // 业务步骤：推进当前流程的下一项处理
    const detailTags = tagsForThreadIds(deps, [id]).get(id) ?? []; // 该帖标签：公开只读，与付费墙无关（标签元信息不泄露正文）
    const canModerate = // 保存 canModerate：承载本步骤的计算结果供后续使用
      userId === thread.board_moderator_id || userId === thread.board_created_by || userId === thread.author_id; // 赋值：更新当前作用域中的状态
    res.json({ // 输出响应：把处理结果写回 HTTP 客户端
      thread: { // 对象字段：声明结构中的一项数据
        ...thread, // 链式调用：在上一步结果上继续处理
        views: current.views, // 浏览量：直接回读数据库，与列表页 / 总览同源
        recommend_score: current.recommend_score, // 推荐指数：与浏览量同一次回读，响应内自洽
        body: unlocked ? thread.body : '', // 对象字段：声明结构中的一项数据
        locked: !unlocked, // 对象字段：声明结构中的一项数据
        board_locked: !boardUnlocked, // 对象字段：声明结构中的一项数据
        cover_url: coverUrl, // 封面：对象键按可见性签发，锁帖不外泄
        media, // 媒体：严格付费墙口径，锁帖为空数组
        attachments, // 附件位：解锁后可见
        episodes, // 业务步骤：推进当前流程的下一项处理
        accepted_post: acceptedPost, // 对象字段：声明结构中的一项数据
        can_moderate: canModerate, // 对象字段：声明结构中的一项数据
        can_edit: userId !== '' && userId === thread.author_id, // 作者可编辑自己的帖子
        reply_locked: !!thread.locked, // 锁定后只读（与付费锁 locked 区分）
        poll: unlocked && options.length > 0 ? { options, total: (options as Array<{ votes: number }>).reduce((sum, option) => sum + option.votes, 0), my_option: myVote?.option_id ?? null } : null, // 对象字段：声明结构中的一项数据
        tags: detailTags, // 该帖标签 chips：点击带 tag 跳到目录页检索
      }, // 结束代码块：本层作用域收尾
      posts, // 业务步骤：推进当前流程的下一项处理
      posts_total: postsTotal, // 回复总数：前端据此显示「加载更多」
      post_limit: postLimit, // 当前页大小
      post_offset: postOffset, // 当前页偏移
      liked, // 业务步骤：推进当前流程的下一项处理
      unlocked, // 业务步骤：推进当前流程的下一项处理
      favorited: !!thread.favorited, // 对象字段：声明结构中的一项数据
    }); // 结束函数体：本层作用域收尾
  }); // 结束代码块：本层作用域收尾

  /**
   * 附件签名下载：免费帖匿名可下（与「读开放」一致），付费帖只认单帖解锁（已购 / 作者 / VIP）。
   * 只签发短时地址，不返回对象键；付费帖未解锁一律 403，附件与帖子权限绑定。
   */
  router.get('/community/threads/:id/attachments/:attachmentId/download', async (req, res) => { // 路由 GET /community/threads/:id/attachments/:attachmentId/download
    const userId = req.user?.id ?? ''; // 匿名可访问：免费帖附件允许访客下载，付费帖会在此后按权限拦下
    const thread = deps.db // 取帖子与板块的权限判定字段
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT t.id, t.price_cents, t.author_id, t.status,
                b.id AS board_id, b.price_cents AS board_price_cents, b.status AS board_status,
                b.created_by AS board_created_by, b.moderator_id AS board_moderator_id
           FROM community_threads t JOIN community_boards b ON b.id = t.board_id
          WHERE t.id = ? AND t.status = 'published'`,
      ) // 调用结束：参数列表与链式调用收尾
      .get(req.params.id) as // 查询单行：读取一条记录供判定使用
      | { // 业务步骤：推进当前流程的下一项处理
          id: string; // 帖子主键
          price_cents: number; // 单帖价格（0 表示免费）
          author_id: string | null; // 作者
          board_id: string; // 板块主键
          board_price_cents: number; // 板块价格
          board_status: string; // 板块审核状态
          board_created_by: string | null; // 板块创建者
          board_moderator_id: string | null; // 板块版主
        } // 结束代码块：本层作用域收尾
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 帖子不存在 / 未发布一律 404
    // 待审核 / 被驳回板块的帖子只对创建者、版主、作者可见，与详情页保持同一可见性口径。
    if (thread.board_status !== 'active' && thread.board_created_by !== userId && thread.board_moderator_id !== userId && thread.author_id !== userId) { // 条件分支：仅在满足业务前置条件时继续
      throw new AppError('NOT_FOUND', '帖子不存在'); // 与详情一致：不暴露未上架板块内容
    } // 结束条件分支：本层作用域收尾
    const boardUnlocked = hasBoardAccess(deps, userId, thread.board_id, thread.board_price_cents); // 板块准入（付费板块需加入 / VIP；followers 板块需关注）
    const threadPaidUnlocked = thread.price_cents > 0 && hasThreadAccess(deps, userId, thread.id, thread.price_cents); // 单帖已购 / 作者 / VIP
    // 付费帖只认单帖解锁：若沿用「板块准入或单帖解锁」，免费板块里的付费帖会被匿名访客绕过付费墙。
    const downloadable = thread.price_cents > 0 ? threadPaidUnlocked : boardUnlocked; // 免费帖沿用板块准入（公开板块匿名可下），付费帖必须单帖已解锁
    if (!downloadable) throw new AppError('FORBIDDEN', '请先解锁该帖子后再下载附件'); // 未解锁：附件受同一道付费墙约束
    const attachment = deps.db // 附件必须属于该帖子，防止跨帖借道
      .prepare('SELECT id, name, url, mime, size_bytes FROM community_thread_attachments WHERE id = ? AND thread_id = ?') // 预编译 SQL：固定语句结构后绑定参数执行
      .get(req.params.attachmentId, thread.id) as // 查询单行：读取一条记录供判定使用
      | { id: string; name: string; url: string; mime: string; size_bytes: number } // 业务步骤：推进当前流程的下一项处理
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!attachment) throw new AppError('NOT_FOUND', '附件不存在'); // 附件不存在或不归属该帖
    const storage = deps.storage; // 取存储适配器（附件只存在于对象存储）
    if (!storage) throw new AppError('STORAGE_NOT_CONFIGURED', '对象存储未配置或不可用'); // 未配置存储时显式报错
    if ((await storage.headObject(attachment.url)) === null) throw new AppError('NOT_FOUND', '附件不存在'); // 对象已被清理时不再签发地址
    const presigned = await storage.presignDownload({ // 生成短时签名地址（local 走 HMAC，s3 走 SigV4）
      key: attachment.url, // 对象键：列名沿用历史 url，但存的是键不是公开直链
      expires_seconds: 300, // 5 分钟有效：足够点击下载，又不会被长期转发
      base_url: baseUrlOf(req, deps.env), // 与媒体域共用同一套公网基址推导
    }); // presignDownload 调用结束
    res.json({ // 只回签名地址与展示元数据，不回对象键
      download: presigned, // 含 url / method / headers / expires_at
      attachment: { id: attachment.id, name: attachment.name, mime: attachment.mime, size_bytes: attachment.size_bytes }, // 附件元数据
      expires_at: presigned.expires_at, // 顶层再暴露一次过期时间
    }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束代码块：本层作用域收尾

  /** 发帖：支持文本 / 视频 / 图集 / 剧集 / 问答 / 投票与付费定价。 */
  router.post('/community/threads', async (req, res) => { // 路由 POST /community/threads：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const body = parse( // 保存 body：承载本步骤的计算结果供后续使用
      z.object({ // 业务步骤：推进当前流程的下一项处理
        board_slug: z.string().min(1).max(40), // 对象字段：声明结构中的一项数据
        title: z.string().min(4).max(80), // 对象字段：声明结构中的一项数据
        summary: z.string().max(200).optional(), // 对象字段：声明结构中的一项数据
        body: z.string().min(10).max(8000), // 对象字段：声明结构中的一项数据
        kind: z.enum(['text', 'video', 'gallery', 'series', 'qa', 'poll']).optional(), // 对象字段：声明结构中的一项数据
        cover_url: z.string().max(300).optional(), // 对象字段：声明结构中的一项数据
        price_cents: z.number().int().min(0).max(100000).optional(), // 对象字段：声明结构中的一项数据
        media: z // 对象字段：声明结构中的一项数据
          .array(mediaInputSchema) // 与编辑共用同一套媒体口径：地址 / 对象键 / 封面 / 时长 / 分辨率
          .max(12) // 链式调用：在上一步结果上继续处理
          .optional(), // 链式调用：在上一步结果上继续处理
        poll_options: z.array(z.string().min(1).max(60)).min(2).max(10).optional(), // 对象字段：声明结构中的一项数据
        episodes: z.array(z.object({ title: z.string().min(1).max(80), media_url: z.string().min(1).max(500), poster_url: z.string().max(500).optional() })).max(100).optional(), // 对象字段：声明结构中的一项数据
        attachments: z.array(z.object({ // 附件位：先经 /media/presign/upload 拿到 object_key，再随发帖提交
          name: z.string().min(1).max(120), // 展示文件名（另存为默认名）
          object_key: z.string().min(1).max(512), // 对象存储键，服务端校验必须属于本人
          mime: z.string().min(1).max(160).optional(), // 文件 MIME，缺省按对象键后缀推导
          size_bytes: z.number().int().min(0).max(2_000_000_000).optional(), // 声明大小，最终以存储实测为准
        })).max(6).optional(), // 单帖最多 6 个附件
        tags: z.array(z.string().max(20)).max(10).optional(), // 标签：数量上限 3 由手动校验输出明确错误码，zod 只做形状与单条长度兜底
      }), // 结束代码块：本层作用域收尾
      req.body, // 读取请求：取得入参、身份或上下文
    ); // 调用结束：参数列表与链式调用收尾
    const board = deps.db // 保存 board：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT id, slug, price_cents, post_min_level, status,
                rate_window_minutes, rate_window_max, daily_max, total_max
           FROM community_boards WHERE slug = ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .get(body.board_slug) as // 查询单行：读取一条记录供判定使用
      | { // 业务步骤：推进当前流程的下一项处理
          id: string; // 对象字段：声明结构中的一项数据
          slug: string; // 对象字段：声明结构中的一项数据
          price_cents: number; // 对象字段：声明结构中的一项数据
          post_min_level: number; // 对象字段：声明结构中的一项数据
          status: string; // 对象字段：声明结构中的一项数据
          rate_window_minutes: number | null; // 对象字段：声明结构中的一项数据
          rate_window_max: number | null; // 对象字段：声明结构中的一项数据
          daily_max: number | null; // 对象字段：声明结构中的一项数据
          total_max: number | null; // 对象字段：声明结构中的一项数据
        } // 结束代码块：本层作用域收尾
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!board) throw new AppError('NOT_FOUND', '板块不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (board.status !== 'active') throw new AppError('FORBIDDEN', '该板块尚未通过审核，暂不可发帖'); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    if (!hasBoardAccess(deps, userId, board.id, board.price_cents)) throw new AppError('FORBIDDEN', '请先加入 / 关注该板块'); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    if (board.post_min_level > 0 && levelOfUser(deps, userId) < board.post_min_level) { // 条件分支：仅在满足业务前置条件时继续
      throw new AppError('FORBIDDEN', `该板块发帖需 Lv.${board.post_min_level}`, { reason: 'LEVEL_TOO_LOW', required_level: board.post_min_level }); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    } // 结束函数体：本层作用域收尾
    const violation = checkPostRateLimit(deps.db, deps.env, userId, board.id, board); // 保存 violation：承载本步骤的计算结果供后续使用
    if (violation) { // 条件分支：仅在满足业务前置条件时继续
      res.setHeader('Retry-After', String(violation.retryAfter)); // 429 退避秒数，客户端据此排队重试
      throw new AppError('RATE_LIMITED', violation.message, { reason: violation.reason, retry_after: violation.retryAfter }); // 业务拒绝 RATE_LIMITED：以统一错误码终止当前请求
    } // 结束条件分支：本层作用域收尾
    const kind = body.kind ?? 'text'; // 保存 kind：承载本步骤的计算结果供后续使用
    const media = body.media ?? []; // 保存 media：承载本步骤的计算结果供后续使用
    const episodes = body.episodes ?? []; // 保存 episodes：承载本步骤的计算结果供后续使用
    const attachments = body.attachments ?? []; // 保存 attachments：附件位先上传拿键，再随发帖入库
    // 标签清洗：逐条归一化 → 同 slug 去重 → 上限 3；非法长度 / 字符按 400 拒绝，错误码明确
    const normalizedTags: Array<{ slug: string; name: string }> = []; // 去重后的合法标签
    for (const rawTag of body.tags ?? []) { // 逐条校验，空数组等价于不带标签
      const normalized = normalizeTag(rawTag); // 归一化同时做长度与字符白名单校验
      if (!normalized) throw new AppError('VALIDATION_FAILED', '标签需为 2–12 字，仅含中英文、数字、#、-、_、· 与空格', { reason: 'INVALID_TAG' }); // 400：非法标签
      if (!normalizedTags.some((item) => item.slug === normalized.slug)) normalizedTags.push(normalized); // 同归一化名只保留首现
    } // 标签循环结束
    if (normalizedTags.length > 3) throw new AppError('VALIDATION_FAILED', '每帖最多 3 个标签', { reason: 'TOO_MANY_TAGS' }); // 400：超出标签上限
    if ((kind === 'gallery' || kind === 'series') && !media.some((item) => item.kind === 'image')) throw new AppError('VALIDATION_FAILED', '图集/剧集至少需要一张图片'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    if (kind === 'video' && !media.some((item) => item.kind === 'video')) throw new AppError('VALIDATION_FAILED', '视频帖至少需要一个视频地址'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    if (kind === 'series' && episodes.length === 0) throw new AppError('VALIDATION_FAILED', '剧集帖至少需要一集'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    if (kind === 'poll' && (!body.poll_options || body.poll_options.length < 2)) throw new AppError('VALIDATION_FAILED', '投票帖至少需要两个选项'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    const mediaRows = await normalizeCommunityMedia(deps, userId, media); // 媒体统一规范化：外链走 SSRF，对象键走归属 + 存在性校验
    // 未显式传封面时，自动把第一个视频封面作为帖子封面，列表卡片才不会空白。
    const mediaCover = mediaRows.find((item) => item.poster_key || item.poster_url); // 找第一个可用封面
    const coverUrl = body.cover_url === undefined // 未传封面
      ? (mediaCover?.poster_key ?? mediaCover?.poster_url ?? null) // 回落到媒体封面
      : await normalizeCoverRef(deps, userId, body.cover_url); // 显式封面同样校验归属 / 地址
    for (const item of episodes) { // 循环处理：逐项完成批量数据操作
      if (!/^(https?:)?\//.test(item.media_url)) throw new AppError('VALIDATION_FAILED', '剧集地址必须是站内路径或 http(s) 地址');
      if (/^https?:/.test(item.media_url)) { // 条件分支：仅在满足业务前置条件时继续
        try { // 异常保护：确保失败路径可回收资源
          await assertPublicHttpUrl(item.media_url); // 等待异步结果：串行完成依赖操作
        } catch { // 结束代码块：本层作用域收尾
          throw new AppError('VALIDATION_FAILED', '剧集地址不允许指向内网或非法协议'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
        } // 结束代码块：本层作用域收尾
      } // 结束条件分支：本层作用域收尾
    } // 结束循环体：本层作用域收尾
    if (attachments.length > 0 && !deps.storage) throw new AppError('STORAGE_NOT_CONFIGURED', '对象存储未配置或不可用'); // 有附件但存储未配置：直接拒绝，避免落库指向不存在的对象
    for (const item of attachments) { // 附件校验：键安全 + 归属 + 对象真实存在，杜绝挂别人文件或凭空键
      assertSafeObjectKey(item.object_key); // 先挡路径穿越
      if (!item.object_key.startsWith(`${userId}/`)) throw new AppError('FORBIDDEN', '附件不属于当前账号', { object_key: item.object_key }); // 首段必须是本人 user_id
      const head = await deps.storage!.headObject(item.object_key); // 探测对象是否真的上传完成
      if (!head) throw new AppError('VALIDATION_FAILED', '附件尚未上传完成或已失效', { object_key: item.object_key }); // 不存在的对象不允许入库
      item.size_bytes = head.size_bytes; // 大小以存储实测为准，避免客户端虚报
      item.mime = item.mime ?? mimeForObjectKey(item.object_key); // MIME 缺省按对象键后缀推导
    } // 结束循环体：本层作用域收尾
    await verifyCaptcha(deps.db, deps.env, 'post', (req.body ?? {}) as Record<string, unknown>); // 发帖场景验证码：读取原始请求体（解析后会剥离验证码字段）；开关关闭时为空操作，默认放行
    const audit = await auditText(deps.env, `${body.title}\n${body.summary ?? ''}\n${body.body}`); // 保存 audit：承载本步骤的计算结果供后续使用
    if (!audit.ok) throw new AppError('VALIDATION_FAILED', audit.reason ?? '内容未通过审核'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    const id = `thread-${randomUUID()}`; // 保存 id：承载本步骤的计算结果供后续使用
    const ts = now(); // 保存 ts：承载本步骤的计算结果供后续使用
    const tx = deps.db.transaction(() => { // 保存 tx：承载本步骤的计算结果供后续使用
      deps.db // 业务步骤：推进当前流程的下一项处理
        .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
          `INSERT INTO community_threads (id, board_id, author_id, title, summary, body, kind, cover_url, price_cents, status, created_at, updated_at, last_activity_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?, ?)`,
        ) // 调用结束：参数列表与链式调用收尾
        .run(id, board.id, userId, body.title, body.summary ?? '', body.body, kind, coverUrl, body.price_cents ?? 0, ts, ts, ts); // 执行写入：把参数落库并返回影响结果
      mediaRows.forEach((item, index) => { // 媒体与元数据一起落库，读接口再按权限签短时地址
        deps.db // 业务步骤：推进当前流程的下一项处理
          .prepare('INSERT INTO community_thread_media (id, thread_id, kind, url, poster_url, storage_key, poster_key, mime, size_bytes, duration_seconds, width, height, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)') // 预编译 SQL：固定语句结构后绑定参数执行
          .run(`media-${randomUUID()}`, id, item.kind, item.url, item.poster_url, item.storage_key, item.poster_key, item.mime, item.size_bytes, item.duration_seconds, item.width, item.height, index, ts); // 执行写入：把参数落库并返回影响结果
      }); // 结束函数体：本层作用域收尾
      attachments.forEach((item, index) => { // 附件位写入：与帖子同事务，避免半成品帖
        deps.db // 业务步骤：推进当前流程的下一项处理
          .prepare('INSERT INTO community_thread_attachments (id, thread_id, name, url, mime, size_bytes, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)') // 预编译 SQL：固定语句结构后绑定参数执行
          .run(`att-${randomUUID()}`, id, item.name, item.object_key, item.mime ?? '', item.size_bytes ?? 0, index, ts); // url 列存对象键，下载时再签短时地址
      }); // 结束函数体：本层作用域收尾
      (body.poll_options ?? []).forEach((label, index) => { // 业务步骤：推进当前流程的下一项处理
        deps.db // 业务步骤：推进当前流程的下一项处理
          .prepare('INSERT INTO community_poll_options (id, thread_id, label, sort_order) VALUES (?, ?, ?, ?)') // 预编译 SQL：固定语句结构后绑定参数执行
          .run(`poll-${randomUUID()}`, id, label, index); // 执行写入：把参数落库并返回影响结果
      }); // 结束函数体：本层作用域收尾
      episodes.forEach((item, index) => { // 业务步骤：推进当前流程的下一项处理
        deps.db // 业务步骤：推进当前流程的下一项处理
          .prepare('INSERT INTO community_series_episodes (id, thread_id, title, media_url, poster_url, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)') // 预编译 SQL：固定语句结构后绑定参数执行
          .run(`episode-${randomUUID()}`, id, item.title, item.media_url, item.poster_url ?? null, index, ts); // 执行写入：把参数落库并返回影响结果
      }); // 结束函数体：本层作用域收尾
      normalizedTags.forEach((tag) => { // 标签字典幂等 upsert + 关系挂载，与帖子同事务避免半成品
        deps.db // 标签字典：slug 唯一，已存在则保留原行（不覆盖治理态），不存在才插入
          .prepare('INSERT OR IGNORE INTO community_tags (id, slug, name, status, created_by, created_at) VALUES (?, ?, ?, \'active\', ?, ?)')
          .run(`tag-${randomUUID()}`, tag.slug, tag.name, userId, ts); // 执行写入：占位符与参数一一绑定
        const tagRow = deps.db.prepare('SELECT id FROM community_tags WHERE slug = ?').get(tag.slug) as { id: string }; // 取回标签主键（新建或既有）
        deps.db.prepare('INSERT OR IGNORE INTO community_thread_tags (thread_id, tag_id) VALUES (?, ?)').run(id, tagRow.id); // 关系行：复合主键防重复挂载
      }); // 标签循环结束
    }); // 结束函数体：本层作用域收尾
    tx(); // 业务步骤：推进当前流程的下一项处理
    res.status(201).json({ thread_id: id }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束代码块：本层作用域收尾

  /** 解锁付费帖：作者 / VIP 直接放行；余额扣款与解锁凭据、统一订单同一事务落库。 */
  router.post('/community/threads/:id/unlock', (req, res) => { // 路由 POST /community/threads/:id/unlock：注册入口并绑定鉴权与处理逻辑
    if (!optionFlag(deps, 'paid_content_switch')) throw new AppError('FEATURE_NOT_AVAILABLE', '付费内容解锁已在后台关闭', { channel: 'paid_content' }); // 后台总开关关闭时不再受理新的解锁
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const id = req.params.id; // 保存 id：承载本步骤的计算结果供后续使用
    const thread = deps.db // 保存 thread：承载本步骤的计算结果供后续使用
      .prepare('SELECT t.price_cents, t.author_id, t.title, b.id AS board_id, b.price_cents AS board_price_cents FROM community_threads t JOIN community_boards b ON b.id = t.board_id WHERE t.id = ?') // 预编译 SQL：固定语句结构后绑定参数执行
      .get(id) as { price_cents: number; author_id: string | null; title: string; board_id: string; board_price_cents: number } | undefined; // 查询单行：读取一条记录供判定使用
    if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (thread.author_id === userId) return res.json({ unlocked: true, charged_cents: 0, via: 'author' }); // 作者读自己的帖不收费
    // 免费帖须先满足板块准入；付费帖允许单独购买解锁，不强制先加入板块。
    if (thread.price_cents <= 0 && !hasBoardAccess(deps, userId, thread.board_id, thread.board_price_cents)) throw new AppError('FORBIDDEN', '请先加入该付费板块'); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    if (thread.price_cents <= 0) return res.json({ unlocked: true, charged_cents: 0 }); // 条件分支：仅在满足业务前置条件时继续
    if (deps.db.prepare('SELECT 1 AS ok FROM community_purchases WHERE user_id = ? AND thread_id = ?').get(userId, id)) // 条件分支：仅在满足业务前置条件时继续
      return res.json({ unlocked: true, charged_cents: 0, via: 'owned' }); // 已购直接放行，不重复扣费
    if (vipLevel(deps, userId) > 0) { // 条件分支：仅在满足业务前置条件时继续
      deps.db.prepare('INSERT INTO community_purchases (id, user_id, thread_id, amount_cents, created_at) VALUES (?, ?, ?, 0, ?)').run(`cp-${randomUUID()}`, userId, id, now()); // 预编译 SQL：固定语句结构后绑定参数执行
      return res.json({ unlocked: true, charged_cents: 0, via: 'vip' }); // 返回结果：把本步骤产物交给调用方
    } // 结束条件分支：本层作用域收尾
    const price = thread.price_cents; // 保存 price：承载本步骤的计算结果供后续使用
    requireBalance(deps, userId, price); // 余额不足在开事务前抛出，避免无谓回滚
    const ts = now(); // 保存 ts：成交时间四处复用，保证口径一致
    const purchaseId = `cp-${randomUUID()}`; // 购买记录主键，同时派生统一订单 / 支付 / 履约主键
    const tx = deps.db.transaction(() => { // 保存 tx：承载本步骤的计算结果供后续使用
      debit(deps, userId, price, 'community_thread', id, '解锁付费帖'); // 余额扣减走唯一钱包账本
      deps.db.prepare('INSERT INTO community_purchases (id, user_id, thread_id, amount_cents, created_at) VALUES (?, ?, ?, ?, ?)').run(purchaseId, userId, id, price, ts); // 解锁凭据（永久可读）
      recordCommunityPurchase(deps.db, { purchase_id: purchaseId, user_id: userId, thread_id: id, thread_title: thread.title, board_id: thread.board_id, price_cents: price, created_at: ts }); // 订单 / 明细 / 支付 / 履约同事务写入统一交易域
    }); // 结束函数体：本层作用域收尾
    tx(); // 业务步骤：推进当前流程的下一项处理
    res.json({ unlocked: true, charged_cents: price }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 回复：必须已解锁；写入后刷新回帖数与活跃时间。 */
  router.post('/community/threads/:id/reply', async (req, res) => { // 路由 POST /community/threads/:id/reply：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const id = req.params.id; // 保存 id：承载本步骤的计算结果供后续使用
    const body = parse(z.object({ content: z.string().min(1).max(4000), parent_id: z.string().max(80).optional() }), req.body); // 保存 body：承载本步骤的计算结果供后续使用
    const thread = deps.db // 保存 thread：承载本步骤的计算结果供后续使用
      .prepare('SELECT t.price_cents, t.author_id, t.locked, t.title, b.id AS board_id, b.price_cents AS board_price_cents FROM community_threads t JOIN community_boards b ON b.id = t.board_id WHERE t.id = ?') // 预编译 SQL：固定语句结构后绑定参数执行
      .get(id) as { price_cents: number; author_id: string; locked: number; title: string; board_id: string; board_price_cents: number } | undefined; // 查询单行：读取一条记录供判定使用
    if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (thread.locked) throw new AppError('FORBIDDEN', '该帖已被锁定，暂不接受新回复'); // 版主锁定后只读
    if (!hasBoardAccess(deps, userId, thread.board_id, thread.board_price_cents)) throw new AppError('FORBIDDEN', '请先加入该付费板块'); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    if (!hasThreadAccess(deps, userId, id, thread.price_cents)) throw new AppError('FORBIDDEN', '请先解锁本帖'); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    const audit = await auditText(deps.env, body.content); // 保存 audit：承载本步骤的计算结果供后续使用
    if (!audit.ok) throw new AppError('VALIDATION_FAILED', audit.reason ?? '回复未通过审核'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    // 楼中楼：父回复必须属于本帖，避免跨帖串楼或伪造 parent_id 越权通知。
    const parent = body.parent_id // 保存 parent：承载本步骤的计算结果供后续使用
      ? (deps.db.prepare('SELECT id, author_id FROM community_posts WHERE id = ? AND thread_id = ? AND deleted_at IS NULL').get(body.parent_id, id) as // 查询单行：读取一条记录供判定使用
          | { id: string; author_id: string } // 业务步骤：推进当前流程的下一项处理
          | undefined) // 业务步骤：推进当前流程的下一项处理
      : undefined; // 无父回复时为普通楼层
    if (body.parent_id && !parent) throw new AppError('VALIDATION_FAILED', '被回复的楼层不存在'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    const ts = now(); // 保存 ts：承载本步骤的计算结果供后续使用
    const postId = `post-${randomUUID()}`; // 回复主键：写库与通知复用同一值
    deps.db // 业务步骤：推进当前流程的下一项处理
      .prepare('INSERT INTO community_posts (id, thread_id, author_id, parent_id, content, created_at) VALUES (?, ?, ?, ?, ?, ?)') // 预编译 SQL：固定语句结构后绑定参数执行
      .run(postId, id, userId, body.parent_id ?? null, body.content, ts); // 执行写入：把参数落库并返回影响结果
    deps.db.prepare('UPDATE community_threads SET reply_count = reply_count + 1, last_activity_at = ? WHERE id = ?').run(ts, id); // 预编译 SQL：固定语句结构后绑定参数执行
    refreshRecommendScore(deps, id); // 回复计入推荐指数
    const preview = body.content.slice(0, 60); // 通知摘要
    notify(deps, { userId: thread.author_id, kind: 'reply', threadId: id, postId, actorId: userId, content: preview }); // 通知楼主
    if (parent) notify(deps, { userId: parent.author_id, kind: 'reply', threadId: id, postId, actorId: userId, content: preview }); // 通知被回复楼层作者
    res.status(201).json({ ok: true, id: postId }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 点赞开关。 */
  router.post('/community/threads/:id/like', (req, res) => { // 路由 POST /community/threads/:id/like：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const id = req.params.id; // 保存 id：承载本步骤的计算结果供后续使用
    const thread = deps.db.prepare('SELECT author_id, title FROM community_threads WHERE id = ?').get(id) as { author_id: string; title: string } | undefined; // 点赞通知需要楼主信息
    if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    const existing = deps.db.prepare('SELECT 1 AS ok FROM community_thread_likes WHERE thread_id = ? AND user_id = ?').get(id, userId); // 保存 existing：承载本步骤的计算结果供后续使用
    if (existing) { // 条件分支：仅在满足业务前置条件时继续
      deps.db.prepare('DELETE FROM community_thread_likes WHERE thread_id = ? AND user_id = ?').run(id, userId); // 预编译 SQL：固定语句结构后绑定参数执行
      deps.db.prepare('UPDATE community_threads SET likes = MAX(0, likes - 1) WHERE id = ?').run(id); // 预编译 SQL：固定语句结构后绑定参数执行
      refreshRecommendScore(deps, id); // 业务步骤：推进当前流程的下一项处理
      return res.json({ liked: false }); // 返回结果：把本步骤产物交给调用方
    } // 结束条件分支：本层作用域收尾
    deps.db.prepare('INSERT INTO community_thread_likes (thread_id, user_id, created_at) VALUES (?, ?, ?)').run(id, userId, now()); // 预编译 SQL：固定语句结构后绑定参数执行
    deps.db.prepare('UPDATE community_threads SET likes = likes + 1 WHERE id = ?').run(id); // 预编译 SQL：固定语句结构后绑定参数执行
    notify(deps, { userId: thread.author_id, kind: 'like', threadId: id, actorId: userId, content: thread.title }); // 点赞通知楼主（取消点赞不撤回，避免反复扰动）
    refreshRecommendScore(deps, id); // 业务步骤：推进当前流程的下一项处理
    return res.json({ liked: true }); // 返回结果：把本步骤产物交给调用方
  }); // 结束函数体：本层作用域收尾

  /** 收藏开关。 */
  router.post('/community/threads/:id/favorite', (req, res) => { // 路由 POST /community/threads/:id/favorite：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const id = req.params.id; // 保存 id：承载本步骤的计算结果供后续使用
    if (!deps.db.prepare("SELECT 1 AS ok FROM community_threads WHERE id = ? AND status = 'published'").get(id)) throw new AppError('NOT_FOUND', '帖子不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    const thread = deps.db.prepare('SELECT author_id, title FROM community_threads WHERE id = ?').get(id) as { author_id: string; title: string }; // 收藏通知需要楼主信息
    const existing = deps.db.prepare('SELECT 1 AS ok FROM community_favorites WHERE thread_id = ? AND user_id = ?').get(id, userId); // 保存 existing：承载本步骤的计算结果供后续使用
    if (existing) { // 条件分支：仅在满足业务前置条件时继续
      deps.db.prepare('DELETE FROM community_favorites WHERE thread_id = ? AND user_id = ?').run(id, userId); // 预编译 SQL：固定语句结构后绑定参数执行
      refreshRecommendScore(deps, id); // 业务步骤：推进当前流程的下一项处理
      return res.json({ favorited: false }); // 返回结果：把本步骤产物交给调用方
    } // 结束条件分支：本层作用域收尾
    deps.db.prepare('INSERT INTO community_favorites (thread_id, user_id, created_at) VALUES (?, ?, ?)').run(id, userId, now()); // 预编译 SQL：固定语句结构后绑定参数执行
    notify(deps, { userId: thread.author_id, kind: 'favorite', threadId: id, actorId: userId, content: thread.title }); // 收藏通知楼主
    refreshRecommendScore(deps, id); // 收藏计入推荐指数
    return res.json({ favorited: true }); // 返回结果：把本步骤产物交给调用方
  }); // 结束函数体：本层作用域收尾

  /** 我的收藏（分页）。 */
  router.get('/community/favorites', (req, res) => { // 路由 GET /community/favorites：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 收藏归属人
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '20'), 10) || 20, 1), 50); // 单页上限 50
    const offset = Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0); // 分页偏移
    const total = (deps.db.prepare("SELECT COUNT(*) AS n FROM community_favorites f JOIN community_threads t ON t.id = f.thread_id WHERE f.user_id = ? AND t.status = 'published'").get(userId) as { n: number }).n; // 收藏总数
    const items = deps.db // 保存 items：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT t.id, t.title, t.summary, t.kind, t.cover_url, t.price_cents, t.views, t.likes, t.reply_count,
                b.slug AS board_slug, b.name AS board_name, f.created_at AS favorited_at
         FROM community_favorites f JOIN community_threads t ON t.id = f.thread_id JOIN community_boards b ON b.id = t.board_id
         WHERE f.user_id = ? AND t.status = 'published' ORDER BY f.created_at DESC LIMIT ? OFFSET ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(userId, limit, offset); // 查询多行：读取列表供批量处理
    res.json({ items, total, offset, limit }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 评分：1–5 星，一人一帖一条，可修改。 */
  router.post('/community/threads/:id/rate', (req, res) => { // 路由 POST /community/threads/:id/rate：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const body = parse(z.object({ rating: z.number().int().min(1).max(5) }), req.body); // 保存 body：承载本步骤的计算结果供后续使用
    const thread = deps.db.prepare('SELECT price_cents FROM community_threads WHERE id = ?').get(req.params.id) as { price_cents: number } | undefined; // 保存 thread：承载本步骤的计算结果供后续使用
    if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (!hasThreadAccess(deps, userId, req.params.id, thread.price_cents)) throw new AppError('FORBIDDEN', '请先解锁本帖'); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    const ts = now(); // 保存 ts：承载本步骤的计算结果供后续使用
    deps.db // 业务步骤：推进当前流程的下一项处理
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `INSERT INTO community_ratings (thread_id, user_id, rating, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(thread_id, user_id) DO UPDATE SET rating = excluded.rating, updated_at = excluded.updated_at`,
      ) // 调用结束：参数列表与链式调用收尾
      .run(req.params.id, userId, body.rating, ts, ts); // 执行写入：把参数落库并返回影响结果
    const summary = deps.db.prepare('SELECT ROUND(AVG(rating), 2) AS avg, COUNT(*) AS count FROM community_ratings WHERE thread_id = ?').get(req.params.id); // 保存 summary：承载本步骤的计算结果供后续使用
    refreshRecommendScore(deps, req.params.id); // 评分计入推荐指数
    res.json({ ok: true, summary }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 投票：一人一票，可改投；必须已解锁。 */
  router.post('/community/threads/:id/vote', (req, res) => { // 路由 POST /community/threads/:id/vote：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const body = parse(z.object({ option_id: z.string().min(1).max(80) }), req.body); // 保存 body：承载本步骤的计算结果供后续使用
    const thread = deps.db.prepare('SELECT price_cents FROM community_threads WHERE id = ?').get(req.params.id) as { price_cents: number } | undefined; // 保存 thread：承载本步骤的计算结果供后续使用
    if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (!hasThreadAccess(deps, userId, req.params.id, thread.price_cents)) throw new AppError('FORBIDDEN', '请先解锁本帖'); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    const option = deps.db.prepare('SELECT id FROM community_poll_options WHERE id = ? AND thread_id = ?').get(body.option_id, req.params.id); // 保存 option：承载本步骤的计算结果供后续使用
    if (!option) throw new AppError('NOT_FOUND', '投票选项不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    deps.db // 业务步骤：推进当前流程的下一项处理
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `INSERT INTO community_poll_votes (thread_id, option_id, user_id, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(thread_id, user_id) DO UPDATE SET option_id = excluded.option_id, created_at = excluded.created_at`,
      ) // 调用结束：参数列表与链式调用收尾
      .run(req.params.id, body.option_id, userId, now()); // 执行写入：把参数落库并返回影响结果
    res.json({ ok: true }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 加入付费板块：余额扣款；VIP 直接加入并记 0 元。 */
  router.post('/community/boards/:slug/join', (req, res) => { // 路由 POST /community/boards/:slug/join：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const board = deps.db.prepare('SELECT id, slug, name, price_cents FROM community_boards WHERE slug = ?').get(req.params.slug) as // 保存 board：承载本步骤的计算结果供后续使用
      | { id: string; slug: string; name: string; price_cents: number } // 业务步骤：推进当前流程的下一项处理
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!board) throw new AppError('NOT_FOUND', '板块不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (deps.db.prepare('SELECT 1 AS ok FROM community_board_memberships WHERE board_id = ? AND user_id = ?').get(board.id, userId)) { // 条件分支：仅在满足业务前置条件时继续
      return res.json({ joined: true, charged_cents: 0 }); // 返回结果：把本步骤产物交给调用方
    } // 结束条件分支：本层作用域收尾
    const viaVip = vipLevel(deps, userId) > 0; // 保存 viaVip：承载本步骤的计算结果供后续使用
    const charge = viaVip ? 0 : board.price_cents; // 保存 charge：承载本步骤的计算结果供后续使用
    if (charge > 0) requireBalance(deps, userId, charge); // 条件分支：仅在满足业务前置条件时继续
    const tx = deps.db.transaction(() => { // 保存 tx：承载本步骤的计算结果供后续使用
      if (charge > 0) debit(deps, userId, charge, 'community_board', board.id, `加入板块 ${board.name}`); // 条件分支：仅在满足业务前置条件时继续
      deps.db // 业务步骤：推进当前流程的下一项处理
        .prepare('INSERT INTO community_board_memberships (board_id, user_id, amount_cents, created_at) VALUES (?, ?, ?, ?)') // 预编译 SQL：固定语句结构后绑定参数执行
        .run(board.id, userId, charge, now()); // 执行写入：把参数落库并返回影响结果
    }); // 结束函数体：本层作用域收尾
    tx(); // 业务步骤：推进当前流程的下一项处理
    res.status(201).json({ joined: true, charged_cents: charge, via: viaVip ? 'vip' : 'balance' }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 关注 / 取消关注板块：followers 可见板块的准入动作，同时用于普通板块订阅。 */
  router.post('/community/boards/:slug/follow', (req, res) => { // 路由 POST /community/boards/:slug/follow：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const board = deps.db.prepare('SELECT id, name FROM community_boards WHERE slug = ?').get(req.params.slug) as { id: string; name: string } | undefined; // 保存 board：承载本步骤的计算结果供后续使用
    if (!board) throw new AppError('NOT_FOUND', '板块不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    const existing = deps.db.prepare('SELECT 1 AS ok FROM community_board_follows WHERE board_id = ? AND user_id = ?').get(board.id, userId); // 保存 existing：承载本步骤的计算结果供后续使用
    if (existing) { // 条件分支：仅在满足业务前置条件时继续
      deps.db.prepare('DELETE FROM community_board_follows WHERE board_id = ? AND user_id = ?').run(board.id, userId); // 预编译 SQL：固定语句结构后绑定参数执行
      return res.json({ followed: false }); // 返回结果：把本步骤产物交给调用方
    } // 结束条件分支：本层作用域收尾
    deps.db.prepare('INSERT INTO community_board_follows (board_id, user_id, created_at) VALUES (?, ?, ?)').run(board.id, userId, now()); // 预编译 SQL：固定语句结构后绑定参数执行
    return res.json({ followed: true }); // 返回结果：把本步骤产物交给调用方
  }); // 结束函数体：本层作用域收尾

  /** 创建板块：等级 / VIP 门槛 + 每人数量上限 + 重名 / 敏感词校验；需审核时进入 pending 队列。 */
  router.post('/community/boards', async (req, res) => { // 路由 POST /community/boards：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const body = parse( // 保存 body：承载本步骤的计算结果供后续使用
      z.object({ // 业务步骤：推进当前流程的下一项处理
        slug: z.string().min(2).max(40).regex(/^[a-z0-9-]+$/, 'slug 只能是小写字母、数字与连字符'), // 对象字段：声明结构中的一项数据
        name: z.string().min(2).max(40), // 对象字段：声明结构中的一项数据
        description: z.string().max(200).default(''), // 对象字段：声明结构中的一项数据
        icon: z.string().max(8).default('🧩'), // 对象字段：声明结构中的一项数据
        price_cents: z.number().int().min(0).max(100000).default(0), // 对象字段：声明结构中的一项数据
        visibility: z.enum(['public', 'followers', 'paid']).default('public'), // 对象字段：声明结构中的一项数据
        post_min_level: z.number().int().min(0).max(10).default(0), // 对象字段：声明结构中的一项数据
      }), // 结束代码块：本层作用域收尾
      req.body, // 读取请求：取得入参、身份或上下文
    ); // 调用结束：参数列表与链式调用收尾
    const limits = createLimits(deps, {}); // 保存 limits：承载本步骤的计算结果供后续使用
    if (vipLevel(deps, userId) === 0 && levelOfUser(deps, userId) < limits.minLevel) { // 条件分支：仅在满足业务前置条件时继续
      throw new AppError('FORBIDDEN', `创建板块需 Lv.${limits.minLevel} 或 VIP 会员`, { reason: 'BOARD_CREATE_FORBIDDEN', required_level: limits.minLevel }); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    } // 结束函数体：本层作用域收尾
    const created = deps.db.prepare('SELECT COUNT(*) AS count FROM community_boards WHERE created_by = ?').get(userId) as { count: number }; // 保存 created：承载本步骤的计算结果供后续使用
    if (created.count >= limits.maxPerUser) { // 条件分支：仅在满足业务前置条件时继续
      throw new AppError('VALIDATION_FAILED', `每人最多创建 ${limits.maxPerUser} 个板块`, { reason: 'BOARD_CREATE_LIMIT', max_per_user: limits.maxPerUser }); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    } // 结束代码块：本层作用域收尾
    if (deps.db.prepare('SELECT 1 AS ok FROM community_boards WHERE slug = ?').get(body.slug)) throw new AppError('CONFLICT', '板块 slug 已存在'); // 业务拒绝 CONFLICT：以统一错误码终止当前请求
    const dupName = deps.db.prepare('SELECT 1 AS ok FROM community_boards WHERE lower(trim(name)) = lower(trim(?))').get(body.name); // 保存 dupName：承载本步骤的计算结果供后续使用
    if (dupName) throw new AppError('CONFLICT', '板块名称已存在', { reason: 'BOARD_NAME_DUPLICATE' }); // 业务拒绝 CONFLICT：以统一错误码终止当前请求
    const blocked = findBlockedWord(deps.env, `${body.name}\n${body.description}`); // 保存 blocked：承载本步骤的计算结果供后续使用
    if (blocked) throw new AppError('VALIDATION_FAILED', '板块名称或简介包含受限词，请修改后再提交', { reason: 'BOARD_BLOCKED_WORD', word: blocked }); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    const boardAudit = await auditText(deps.env, `${body.name}\n${body.description}`); // 板块名 / 简介接入内容审核；无远程凭证时 provider=none 放行
    if (!boardAudit.ok) throw new AppError('VALIDATION_FAILED', boardAudit.reason ?? '板块名称或简介未通过审核'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    // paid 为对外口径：落库仍用 visibility=public + price_cents>0，付费准入由会员/关注链路判定。
    const visibility = body.visibility === 'paid' ? 'public' : body.visibility; // 保存 visibility：承载本步骤的计算结果供后续使用
    const priceCents = body.visibility === 'paid' ? Math.max(1, body.price_cents) : body.price_cents; // 保存 priceCents：承载本步骤的计算结果供后续使用
    if (body.visibility === 'paid' && body.price_cents <= 0) throw new AppError('VALIDATION_FAILED', '付费板块必须设置价格', { reason: 'PAID_BOARD_PRICE_REQUIRED' }); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    const reviewRequired = boardReviewEnabled(deps.db, deps.env); // 保存 reviewRequired：承载本步骤的计算结果供后续使用
    const status = reviewRequired ? 'pending' : 'active'; // 保存 status：承载本步骤的计算结果供后续使用
    const maxSort = (deps.db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS max FROM community_boards').get() as { max: number }).max; // 保存 maxSort：承载本步骤的计算结果供后续使用
    const ts = now(); // 保存 ts：承载本步骤的计算结果供后续使用
    deps.db // 业务步骤：推进当前流程的下一项处理
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `INSERT INTO community_boards (id, slug, name, description, icon, sort_order, price_cents, visibility, post_min_level, status, created_by, moderator_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ) // 调用结束：参数列表与链式调用收尾
      .run(`board-${randomUUID()}`, body.slug, body.name, body.description, body.icon, maxSort + 1, priceCents, visibility, body.post_min_level, status, userId, userId, ts); // 执行写入：把参数落库并返回影响结果
    res.status(201).json({ ok: true, slug: body.slug, status }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束代码块：本层作用域收尾

  /** 保存板块 Tab 组合：版主 / 创建者可调顺序、显隐与排序口径；全量覆盖持久化配置。 */
  router.put('/community/boards/:slug/tabs', (req, res) => { // 路由 PUT /community/boards/:slug/tabs：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const board = deps.db.prepare('SELECT id, created_by, moderator_id FROM community_boards WHERE slug = ?').get(req.params.slug) as // 保存 board：承载本步骤的计算结果供后续使用
      | { id: string; created_by: string | null; moderator_id: string | null } // 业务步骤：推进当前流程的下一项处理
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!board) throw new AppError('NOT_FOUND', '板块不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (!canModerateBoard(board, userId)) throw new AppError('FORBIDDEN', '只有版主可以调整栏目配置'); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    const body = parse( // 保存 body：承载本步骤的计算结果供后续使用
      z.object({ // 业务步骤：推进当前流程的下一项处理
        tabs: z // 对象字段：声明结构中的一项数据
          .array( // 链式调用：在上一步结果上继续处理
            z.object({ // 业务步骤：推进当前流程的下一项处理
              key: z.string().min(1).max(40), // 对象字段：声明结构中的一项数据
              label: z.string().max(20).optional(), // 对象字段：声明结构中的一项数据
              visible: z.boolean().optional(), // 对象字段：声明结构中的一项数据
              sort_order: z.number().int().min(0).max(999).optional(), // 对象字段：声明结构中的一项数据
              sort_by: z.string().min(1).max(20).optional(), // 对象字段：声明结构中的一项数据
            }), // 结束代码块：本层作用域收尾
          ) // 调用结束：参数列表与链式调用收尾
          .max(20), // 链式调用：在上一步结果上继续处理
      }), // 结束代码块：本层作用域收尾
      req.body, // 读取请求：取得入参、身份或上下文
    ); // 调用结束：参数列表与链式调用收尾
    const knownKeys = new Set(DEFAULT_TABS.map((tab) => tab.key)); // 保存 knownKeys：承载本步骤的计算结果供后续使用
    for (const tab of body.tabs) { // 循环处理：逐项完成批量数据操作
      if (!knownKeys.has(tab.key)) throw new AppError('VALIDATION_FAILED', `未知栏目：${tab.key}`, { reason: 'TAB_KEY_UNKNOWN' }); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
      if (tab.sort_by && !SORT_BY_KEYS.has(tab.sort_by)) throw new AppError('VALIDATION_FAILED', `未知排序口径：${tab.sort_by}`, { reason: 'TAB_SORT_UNKNOWN' }); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    } // 结束代码块：本层作用域收尾
    saveBoardTabs(deps.db, board.id, body.tabs as TabInput[], now()); // 业务步骤：推进当前流程的下一项处理
    res.json({ ok: true, tabs: loadBoardTabs(deps.db, board.id) }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束代码块：本层作用域收尾

  /** 板块配额 / 发帖门槛配置：版主可调频控窗口、每日 / 累计上限与发帖等级。 */
  router.put('/community/boards/:slug/config', (req, res) => { // 路由 PUT /community/boards/:slug/config：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const board = deps.db.prepare('SELECT id, created_by, moderator_id, price_cents, visibility FROM community_boards WHERE slug = ?').get(req.params.slug) as // 保存 board：承载本步骤的计算结果供后续使用
      | { id: string; created_by: string | null; moderator_id: string | null; price_cents: number; visibility: string } // 业务步骤：推进当前流程的下一项处理
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!board) throw new AppError('NOT_FOUND', '板块不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (!canModerateBoard(board, userId)) throw new AppError('FORBIDDEN', '只有版主可以调整板块配置'); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    const body = parse( // 保存 body：承载本步骤的计算结果供后续使用
      z.object({ // 业务步骤：推进当前流程的下一项处理
        rate_window_minutes: z.number().int().min(0).max(1440).optional(), // 对象字段：声明结构中的一项数据
        rate_window_max: z.number().int().min(0).max(1000).optional(), // 对象字段：声明结构中的一项数据
        daily_max: z.number().int().min(0).max(10000).optional(), // 对象字段：声明结构中的一项数据
        total_max: z.number().int().min(0).max(100000).optional(), // 对象字段：声明结构中的一项数据
        post_min_level: z.number().int().min(0).max(10).optional(), // 对象字段：声明结构中的一项数据
      }), // 结束代码块：本层作用域收尾
      req.body, // 读取请求：取得入参、身份或上下文
    ); // 调用结束：参数列表与链式调用收尾
    deps.db // 业务步骤：推进当前流程的下一项处理
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `UPDATE community_boards SET
                rate_window_minutes = COALESCE(?, rate_window_minutes),
                rate_window_max = COALESCE(?, rate_window_max),
                daily_max = COALESCE(?, daily_max),
                total_max = COALESCE(?, total_max),
                post_min_level = COALESCE(?, post_min_level)
         WHERE id = ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .run( // 执行写入：把参数落库并返回影响结果
        body.rate_window_minutes ?? null, // 业务步骤：推进当前流程的下一项处理
        body.rate_window_max ?? null, // 业务步骤：推进当前流程的下一项处理
        body.daily_max ?? null, // 业务步骤：推进当前流程的下一项处理
        body.total_max ?? null, // 业务步骤：推进当前流程的下一项处理
        body.post_min_level ?? null, // 业务步骤：推进当前流程的下一项处理
        board.id, // 业务步骤：推进当前流程的下一项处理
      ); // 调用结束：参数列表与链式调用收尾
    const refreshed = deps.db // 保存 refreshed：承载本步骤的计算结果供后续使用
      .prepare('SELECT rate_window_minutes, rate_window_max, daily_max, total_max FROM community_boards WHERE id = ?') // 预编译 SQL：固定语句结构后绑定参数执行
      .get(board.id) as { rate_window_minutes: number; rate_window_max: number; daily_max: number; total_max: number }; // 查询单行：读取一条记录供判定使用
    res.json({ ok: true, quota: resolveQuota(deps.env, refreshed) }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 问答采纳：仅提问者可采纳本贴的一条回复；重复采纳覆盖旧结果。 */
  router.post('/community/threads/:id/accept', (req, res) => { // 路由 POST /community/threads/:id/accept：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const body = parse(z.object({ post_id: z.string().min(1).max(80) }), req.body); // 保存 body：承载本步骤的计算结果供后续使用
    const thread = deps.db.prepare("SELECT id, author_id, kind FROM community_threads WHERE id = ? AND status = 'published'").get(req.params.id) as // 保存 thread：承载本步骤的计算结果供后续使用
      | { id: string; author_id: string | null; kind: string } // 业务步骤：推进当前流程的下一项处理
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (thread.author_id !== userId) throw new AppError('FORBIDDEN', '只有提问者可以采纳回复'); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    if (thread.kind !== 'qa') throw new AppError('VALIDATION_FAILED', '只有问答帖支持采纳'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    const post = deps.db.prepare('SELECT id, author_id FROM community_posts WHERE id = ? AND thread_id = ? AND deleted_at IS NULL').get(body.post_id, thread.id) as { id: string; author_id: string } | undefined; // 保存 post：承载本步骤的计算结果供后续使用
    if (!post) throw new AppError('NOT_FOUND', '回复不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    deps.db.prepare('UPDATE community_threads SET accepted_post_id = ?, updated_at = ? WHERE id = ?').run(body.post_id, now(), thread.id); // 预编译 SQL：固定语句结构后绑定参数执行
    notify(deps, { userId: post.author_id, kind: 'accept', threadId: thread.id, postId: post.id, actorId: userId, content: '你的回复被采纳为最佳答案' }); // 通知被采纳者
    res.json({ ok: true, accepted_post_id: body.post_id }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 删除帖子：作者、版主或板块创建者可软删（status=hidden），保留数据可审计。 */
  router.delete('/community/threads/:id', (req, res) => { // 路由 DELETE /community/threads/:id：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const row = deps.db // 保存 row：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT t.id, t.author_id, b.created_by, b.moderator_id
         FROM community_threads t JOIN community_boards b ON b.id = t.board_id WHERE t.id = ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .get(req.params.id) as { id: string; author_id: string | null; created_by: string | null; moderator_id: string | null } | undefined; // 查询单行：读取一条记录供判定使用
    if (!row) throw new AppError('NOT_FOUND', '帖子不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (row.author_id !== userId && row.created_by !== userId && row.moderator_id !== userId) throw new AppError('FORBIDDEN', '只有作者或版主可以删除'); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    deps.db.prepare("UPDATE community_threads SET status = 'hidden', updated_at = ? WHERE id = ?").run(now(), row.id); // 预编译 SQL：固定语句结构后绑定参数执行
    res.json({ ok: true }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 编辑帖子：作者本人可改标题 / 摘要 / 正文 / 封面 / 价格；媒体与附件整组替换。 */
  router.patch('/community/threads/:id', async (req, res) => { // 路由 PATCH /community/threads/:id：作者编辑入口
    const userId = req.user!.id; // 当前用户
    const row = deps.db // 取帖子现有内容做「未传字段保持原值」的兜底
      .prepare('SELECT id, author_id, title, summary, body, cover_url, price_cents FROM community_threads WHERE id = ?') // 预编译 SQL：固定语句结构后绑定参数执行
      .get(req.params.id) as { id: string; author_id: string; title: string; summary: string; body: string; cover_url: string | null; price_cents: number } | undefined; // 查询单行：读取一条记录供判定使用
    if (!row) throw new AppError('NOT_FOUND', '帖子不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (row.author_id !== userId) throw new AppError('FORBIDDEN', '只有作者可以编辑'); // 非作者不许改
    const body = parse( // 保存 body：承载本步骤的计算结果供后续使用
      z.object({ // 业务步骤：推进当前流程的下一项处理
        title: z.string().min(4).max(80).optional(), // 标题
        summary: z.string().max(200).optional(), // 摘要
        body: z.string().min(10).max(8000).optional(), // 正文
        cover_url: z.string().max(500).nullable().optional(), // 封面（null 表示清空；对象键走归属校验）
        price_cents: z.number().int().min(0).max(100000).optional(), // 付费定价（0 = 免费）
        media: z.array(mediaInputSchema).max(12).optional(), // 媒体整组替换：与发帖同一套口径（直链 / 对象键 + 元数据）
        attachments: z.array(z.object({ name: z.string().min(1).max(120), object_key: z.string().min(1).max(512), mime: z.string().min(1).max(160).optional(), size_bytes: z.number().int().min(0).max(2_000_000_000).optional() })).max(6).optional(), // 附件整组替换：与发帖同一口径（对象键 + 归属校验）
      }), // 结束代码块：本层作用域收尾
      req.body, // 读取请求：取得入参、身份或上下文
    ); // 调用结束：参数列表与链式调用收尾
    const nextTitle = body.title ?? row.title; // 未传则保持原值
    const nextSummary = body.summary ?? row.summary; // 未传则保持原值
    const nextBody = body.body ?? row.body; // 未传则保持原值
    const blocked = findBlockedWord(deps.env, `${nextTitle}\n${nextSummary}\n${nextBody}`); // 本地敏感词先过一遍
    if (blocked) throw new AppError('VALIDATION_FAILED', `内容包含敏感词：${blocked}`, { reason: 'CONTENT_BLOCKED' }); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    if (body.title || body.summary || body.body) { // 只有文本变更才跑远程审核，避免纯媒体改动被审核阻塞
      const audit = await auditText(deps.env, `${nextTitle}\n${nextSummary}\n${nextBody}`); // 期待异步结果：把后续步骤挂到承诺完成之后
      if (!audit.ok) throw new AppError('VALIDATION_FAILED', audit.reason ?? '内容未通过审核'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    } // 结束条件分支：本层作用域收尾
    const nextMedia = body.media ? await normalizeCommunityMedia(deps, userId, body.media) : null; // 媒体整组替换：与发帖共用规范化（对象键回读实测元数据）
    const nextCover = body.cover_url === undefined ? row.cover_url : await normalizeCoverRef(deps, userId, body.cover_url); // 封面：未传保持原值，null 清空，对象键校验归属
    const nextAttachments = body.attachments ?? []; // 未传表示保持原附件，传空数组表示清空
    if (nextAttachments.length > 0 && !deps.storage) throw new AppError('STORAGE_NOT_CONFIGURED', '对象存储未配置或不可用'); // 与发帖一致：无存储不允许挂附件
    for (const item of nextAttachments) { // 附件入库前校验：键安全 + 归属 + 对象真实存在
      assertSafeObjectKey(item.object_key); // 先挡路径穿越
      if (!item.object_key.startsWith(`${userId}/`)) throw new AppError('FORBIDDEN', '附件不属于当前账号', { object_key: item.object_key }); // 首段必须是本人 user_id
      const head = await deps.storage!.headObject(item.object_key); // 探测对象是否真的上传完成
      if (!head) throw new AppError('VALIDATION_FAILED', '附件尚未上传完成或已失效', { object_key: item.object_key }); // 不存在的对象不允许入库
      item.size_bytes = head.size_bytes; // 大小以存储实测为准，避免客户端虚报
      item.mime = item.mime ?? mimeForObjectKey(item.object_key); // MIME 缺省按对象键后缀推导
    } // 结束循环体：本层作用域收尾
    const ts = now(); // 保存 ts：承载本步骤的计算结果供后续使用
    deps.db.transaction(() => { // 单事务：帖子字段与媒体 / 附件要么一起生效，要么一起回滚
      deps.db // 业务步骤：推进当前流程的下一项处理
        .prepare('UPDATE community_threads SET title = ?, summary = ?, body = ?, cover_url = ?, price_cents = ?, updated_at = ? WHERE id = ?') // 预编译 SQL：固定语句结构后绑定参数执行
        .run(nextTitle, nextSummary, nextBody, nextCover, body.price_cents ?? row.price_cents, ts, row.id); // 执行写入：把参数落库并返回影响结果
      if (nextMedia) { // 整组替换媒体
        deps.db.prepare('DELETE FROM community_thread_media WHERE thread_id = ?').run(row.id); // 先清空
        nextMedia.forEach((item, index) => { // 按入参顺序写回
          deps.db.prepare('INSERT INTO community_thread_media (id, thread_id, kind, url, poster_url, storage_key, poster_key, mime, size_bytes, duration_seconds, width, height, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(`media-${randomUUID()}`, row.id, item.kind, item.url, item.poster_url, item.storage_key, item.poster_key, item.mime, item.size_bytes, item.duration_seconds, item.width, item.height, index, ts); // 全字段落库
        }); // 结束代码块：本层作用域收尾
      } // 结束条件分支：本层作用域收尾
      if (body.attachments) { // 整组替换附件：口径与发帖一致，url 列继续存对象键
        deps.db.prepare('DELETE FROM community_thread_attachments WHERE thread_id = ?').run(row.id); // 先清空
        nextAttachments.forEach((item, index) => { // 按入参顺序写回
          deps.db // 业务步骤：推进当前流程的下一项处理
            .prepare('INSERT INTO community_thread_attachments (id, thread_id, name, url, mime, size_bytes, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)') // 预编译 SQL：固定语句结构后绑定参数执行
            .run(`att-${randomUUID()}`, row.id, item.name, item.object_key, item.mime ?? '', item.size_bytes ?? 0, index, ts); // url 列存对象键，下载时再签短时地址
        }); // 结束代码块：本层作用域收尾
      } // 结束条件分支：本层作用域收尾
    })(); // 立即执行事务
    refreshRecommendScore(deps, row.id); // 标题 / 正文变化会影响推荐分
    res.json({ ok: true, title: nextTitle, summary: nextSummary, price_cents: body.price_cents ?? row.price_cents }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 版主治理：置顶 / 取消置顶 / 隐藏 / 恢复 / 锁定 / 解锁；作者可自行隐藏与锁定。 */
  router.post('/community/threads/:id/moderate', (req, res) => { // 路由 POST /community/threads/:id/moderate：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 当前用户
    const body = parse(z.object({ action: z.enum(['pin', 'unpin', 'hide', 'restore', 'lock', 'unlock']) }), req.body); // 治理动作
    const row = deps.db // 取作者与板块管理者
      .prepare('SELECT t.id, t.author_id, b.created_by, b.moderator_id FROM community_threads t JOIN community_boards b ON b.id = t.board_id WHERE t.id = ?') // 预编译 SQL：固定语句结构后绑定参数执行
      .get(req.params.id) as { id: string; author_id: string | null; created_by: string | null; moderator_id: string | null } | undefined; // 查询单行：读取一条记录供判定使用
    if (!row) throw new AppError('NOT_FOUND', '帖子不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    const isModerator = row.created_by === userId || row.moderator_id === userId; // 版主 / 板块创建者
    const isAuthor = row.author_id === userId; // 作者本人
    const authorAllowed = isAuthor && ['hide', 'lock', 'unlock'].includes(body.action); // 作者只能收自己的帖，不能置顶
    if (!isModerator && !authorAllowed) throw new AppError('FORBIDDEN', '只有版主或作者可以执行该操作'); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    const patch: Record<string, string> = { // 动作 → 列 / 值
      pin: 'pinned = 1', // 置顶
      unpin: 'pinned = 0', // 取消置顶
      hide: "status = 'hidden'", // 隐藏（软删）
      restore: "status = 'published'", // 恢复
      lock: 'locked = 1', // 锁定回复
      unlock: 'locked = 0', // 解除锁定
    }; // 结束代码块：本层作用域收尾
    deps.db.prepare(`UPDATE community_threads SET ${patch[body.action]}, updated_at = ? WHERE id = ?`).run(now(), row.id); // 执行治理动作
    if (body.action === 'restore' || body.action === 'pin') refreshRecommendScore(deps, row.id); // 恢复后重算推荐分
    res.json({ ok: true, action: body.action }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 删除回复：作者本人或版主可软删，回复数同步回退。 */
  router.delete('/community/posts/:id', (req, res) => { // 路由 DELETE /community/posts/:id：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 当前用户
    const row = deps.db // 取回复归属与板块管理者
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT p.id, p.thread_id, p.author_id, p.deleted_at, b.created_by, b.moderator_id
         FROM community_posts p JOIN community_threads t ON t.id = p.thread_id JOIN community_boards b ON b.id = t.board_id
         WHERE p.id = ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .get(req.params.id) as { id: string; thread_id: string; author_id: string; deleted_at: string | null; created_by: string | null; moderator_id: string | null } | undefined; // 查询单行：读取一条记录供判定使用
    if (!row) throw new AppError('NOT_FOUND', '回复不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (row.author_id !== userId && row.created_by !== userId && row.moderator_id !== userId) throw new AppError('FORBIDDEN', '只有作者或版主可以删除回复'); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    if (row.deleted_at) { res.json({ ok: true }); return; } // 已删幂等返回，避免重复扣回复数
    deps.db.prepare('UPDATE community_posts SET deleted_at = ? WHERE id = ?').run(now(), row.id); // 软删：保留审计痕迹
    deps.db.prepare('UPDATE community_threads SET reply_count = MAX(0, reply_count - 1) WHERE id = ?').run(row.thread_id); // 回复数回退
    refreshRecommendScore(deps, row.thread_id); // 业务步骤：推进当前流程的下一项处理
    res.json({ ok: true }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 举报：对帖子或回复提交，同一用户同一对象只保留一条待处理记录。 */
  router.post('/community/reports', (req, res) => { // 路由 POST /community/reports：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 举报人
    const body = parse( // 保存 body：承载本步骤的计算结果供后续使用
      z.object({ // 业务步骤：推进当前流程的下一项处理
        target_type: z.enum(['thread', 'post']), // 举报对象
        target_id: z.string().min(1).max(80), // 对象主键
        reason: z.enum(['spam', 'abuse', 'illegal', 'porn', 'other']), // 原因
        detail: z.string().max(500).optional(), // 补充说明
      }), // 结束代码块：本层作用域收尾
      req.body, // 读取请求：取得入参、身份或上下文
    ); // 调用结束：参数列表与链式调用收尾
    let threadId: string | null = null; // 归属帖子
    if (body.target_type === 'thread') { // 举报帖子
      const thread = deps.db.prepare('SELECT id FROM community_threads WHERE id = ?').get(body.target_id); // 校验存在
      if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
      threadId = body.target_id; // 帖子即归属
    } else { // 举报回复
      const post = deps.db.prepare('SELECT thread_id FROM community_posts WHERE id = ? AND deleted_at IS NULL').get(body.target_id) as { thread_id: string } | undefined; // 校验存在
      if (!post) throw new AppError('NOT_FOUND', '回复不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
      threadId = post.thread_id; // 回复归属到帖子
    } // 结束条件分支：本层作用域收尾
    const thread = deps.db // 取板块以路由给版主
      .prepare('SELECT board_id, title, author_id FROM community_threads WHERE id = ?') // 预编译 SQL：固定语句结构后绑定参数执行
      .get(threadId) as { board_id: string; title: string; author_id: string | null }; // 查询单行：读取一条记录供判定使用
    const duplicate = deps.db // 同一举报人对同一对象的待处理举报不重复入队
      .prepare("SELECT 1 AS ok FROM community_reports WHERE reporter_id = ? AND target_type = ? AND target_id = ? AND status = 'open'") // 预编译 SQL：固定语句结构后绑定参数执行
      .get(userId, body.target_type, body.target_id); // 查询单行：读取一条记录供判定使用
    if (duplicate) { res.json({ ok: true, duplicate: true }); return; } // 幂等返回
    const reportId = `report-${randomUUID()}`; // 举报主键
    deps.db // 业务步骤：推进当前流程的下一项处理
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `INSERT INTO community_reports (id, reporter_id, target_type, target_id, thread_id, board_id, reason, detail, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
      ) // 调用结束：参数列表与链式调用收尾
      .run(reportId, userId, body.target_type, body.target_id, threadId, thread.board_id, body.reason, body.detail ?? '', now()); // 执行写入：把参数落库并返回影响结果
    const board = deps.db.prepare('SELECT moderator_id, created_by FROM community_boards WHERE id = ?').get(thread.board_id) as { moderator_id: string | null; created_by: string | null }; // 取板块管理者
    notify(deps, { userId: board.moderator_id ?? board.created_by, kind: 'report', threadId, actorId: userId, content: `收到举报：${thread.title}` }); // 通知版主
    res.status(201).json({ ok: true, id: reportId }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 举报工作台：版主按板块查看待处理 / 已处理举报。 */
  router.get('/community/boards/:slug/reports', (req, res) => { // 路由 GET /community/boards/:slug/reports：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 当前用户
    const board = deps.db.prepare('SELECT id FROM community_boards WHERE slug = ?').get(req.params.slug) as { id: string } | undefined; // 保存 board：承载本步骤的计算结果供后续使用
    if (!board) throw new AppError('NOT_FOUND', '板块不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    const guard = deps.db.prepare('SELECT created_by, moderator_id FROM community_boards WHERE id = ?').get(board.id) as { created_by: string | null; moderator_id: string | null }; // 保存 guard：承载本步骤的计算结果供后续使用
    if (!canModerateBoard(guard, userId)) throw new AppError('FORBIDDEN', '只有版主可以查看举报'); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    const status = String(req.query.status ?? 'open'); // 默认只看待处理
    if (!['open', 'resolved', 'dismissed'].includes(status)) throw new AppError('VALIDATION_FAILED', '未知的举报状态'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '20'), 10) || 20, 1), 50); // 单页上限 50
    const offset = Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0); // 分页偏移
    const total = (deps.db.prepare('SELECT COUNT(*) AS n FROM community_reports WHERE board_id = ? AND status = ?').get(board.id, status) as { n: number }).n; // 总数
    const items = deps.db // 保存 items：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT r.id, r.reporter_id, r.target_type, r.target_id, r.thread_id, r.reason, r.detail, r.status, r.created_at,
                t.title AS thread_title, u.display_name AS reporter_name
         FROM community_reports r LEFT JOIN community_threads t ON t.id = r.thread_id LEFT JOIN users u ON u.id = r.reporter_id
         WHERE r.board_id = ? AND r.status = ? ORDER BY r.created_at DESC LIMIT ? OFFSET ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(board.id, status, limit, offset); // 查询多行：读取列表供批量处理
    res.json({ items, total, offset, limit, status }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 处理举报：忽略 / 隐藏帖子 / 删除回复，并回执举报人。 */
  router.post('/community/reports/:id/resolve', (req, res) => { // 路由 POST /community/reports/:id/resolve：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 处理人
    const body = parse(z.object({ action: z.enum(['dismiss', 'hide_thread', 'delete_post']) }), req.body); // 处理动作
    const report = deps.db // 保存 report：承载本步骤的计算结果供后续使用
      .prepare('SELECT id, reporter_id, target_type, target_id, thread_id, board_id, status FROM community_reports WHERE id = ?') // 预编译 SQL：固定语句结构后绑定参数执行
      .get(req.params.id) as { id: string; reporter_id: string; target_type: string; target_id: string; thread_id: string | null; board_id: string | null; status: string } | undefined; // 查询单行：读取一条记录供判定使用
    if (!report) throw new AppError('NOT_FOUND', '举报不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (report.status !== 'open') throw new AppError('VALIDATION_FAILED', '该举报已处理'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    const board = deps.db.prepare('SELECT created_by, moderator_id FROM community_boards WHERE id = ?').get(report.board_id) as { created_by: string | null; moderator_id: string | null } | undefined; // 保存 board：承载本步骤的计算结果供后续使用
    if (!board || !canModerateBoard(board, userId)) throw new AppError('FORBIDDEN', '只有版主可以处理举报'); // 业务拒绝 FORBIDDEN：以统一错误码终止当前请求
    if (body.action === 'hide_thread' && report.thread_id) { // 隐藏帖子
      deps.db.prepare("UPDATE community_threads SET status = 'hidden', updated_at = ? WHERE id = ?").run(now(), report.thread_id); // 预编译 SQL：固定语句结构后绑定参数执行
    } // 结束条件分支：本层作用域收尾
    if (body.action === 'delete_post' && report.target_type === 'post') { // 删除被举报回复
      deps.db.prepare('UPDATE community_posts SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(now(), report.target_id); // 预编译 SQL：固定语句结构后绑定参数执行
      if (report.thread_id) { // 回复数回退
        deps.db.prepare('UPDATE community_threads SET reply_count = MAX(0, reply_count - 1) WHERE id = ?').run(report.thread_id); // 预编译 SQL：固定语句结构后绑定参数执行
        refreshRecommendScore(deps, report.thread_id); // 业务步骤：推进当前流程的下一项处理
      } // 结束条件分支：本层作用域收尾
    } // 结束条件分支：本层作用域收尾
    deps.db // 业务步骤：推进当前流程的下一项处理
      .prepare('UPDATE community_reports SET status = ?, resolved_by = ?, resolution = ?, resolved_at = ? WHERE id = ?') // 预编译 SQL：固定语句结构后绑定参数执行
      .run(body.action === 'dismiss' ? 'dismissed' : 'resolved', userId, body.action, now(), report.id); // 执行写入：把参数落库并返回影响结果
    notify(deps, { userId: report.reporter_id, kind: 'report', threadId: report.thread_id, actorId: userId, content: body.action === 'dismiss' ? '你的举报经核实未违规' : '你的举报已处理' }); // 回执举报人
    res.json({ ok: true, action: body.action }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 我的举报（分页）：只读本人提交的社区举报单，不带版主权限，匿名 401。 */
  router.get('/community/reports/mine', requireAuth, (req, res) => { // 路由 GET /community/reports/mine：本人举报记录入口
    const userId = req.user!.id; // 举报归属人：只按 reporter_id 过滤，绝不读取他人单据
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '20'), 10) || 20, 1), 50); // 单页上限 50，与收藏 / 通知同口径
    const offset = Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0); // 分页偏移，默认从第 0 条起
    const total = (deps.db.prepare('SELECT COUNT(*) AS n FROM community_reports WHERE reporter_id = ?').get(userId) as { n: number }).n; // 本人举报总数
    const rows = deps.db // 保存 rows：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT r.id, r.target_type, r.target_id, r.thread_id, r.reason, r.detail,
                r.status, r.resolution, r.created_at, r.resolved_at,
                t.title AS thread_title
         FROM community_reports r LEFT JOIN community_threads t ON t.id = r.thread_id
         WHERE r.reporter_id = ? ORDER BY r.created_at DESC LIMIT ? OFFSET ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(userId, limit, offset) as Array<{ // 查询多行：读取列表供批量处理
        id: string; target_type: 'thread' | 'post'; target_id: string; thread_id: string | null; // 对象定位字段
        reason: string; detail: string; status: 'open' | 'resolved' | 'dismissed'; // 原始状态与理由
        resolution: string | null; created_at: string; resolved_at: string | null; // 处理动作与时间
        thread_title: string | null; // 归属帖子标题（回复举报时便于定位）
      }>;
    const items = rows.map((row) => ({ // 状态归一化：库内 open 对前台展示为 pending（待处理），resolved / dismissed 原样透传
      id: row.id, // 举报主键
      target_type: row.target_type, // 对象类型：thread / post
      target_id: row.target_id, // 对象主键
      thread_id: row.thread_id, // 归属帖子
      thread_title: row.thread_title, // 帖子标题
      reason: row.reason, // 举报原因枚举键
      detail: row.detail, // 补充说明
      status: row.status === 'open' ? 'pending' : row.status, // 归一化状态：pending / resolved / dismissed
      resolution: row.resolution, // 处理动作：dismiss / hide_thread / delete_post
      created_at: row.created_at, // 提交时间
      resolved_at: row.resolved_at, // 处理时间
    })); // 映射结束：每行投影为前台视图
    res.json({ items, total, offset, limit }); // 输出响应：分页结构与收藏 / 通知一致
  }); // 结束函数体：本层作用域收尾

  /** 站内通知：分页列表 + 未读数。 */
  router.get('/community/notifications', (req, res) => { // 路由 GET /community/notifications：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 收件人
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '20'), 10) || 20, 1), 50); // 单页上限 50
    const offset = Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0); // 分页偏移
    const unreadOnly = String(req.query.unread ?? '') === '1'; // 只看未读
    const where = unreadOnly ? 'n.user_id = ? AND n.read_at IS NULL' : 'n.user_id = ?'; // 条件拼接
    const total = (deps.db.prepare(`SELECT COUNT(*) AS n FROM community_notifications n WHERE ${where}`).get(userId) as { n: number }).n; // 总数
    const unread = (deps.db.prepare('SELECT COUNT(*) AS n FROM community_notifications WHERE user_id = ? AND read_at IS NULL').get(userId) as { n: number }).n; // 未读数
    const items = deps.db // 保存 items：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT n.id, n.kind, n.thread_id, n.post_id, n.actor_id, n.content, n.read_at, n.created_at,
                u.display_name AS actor_name, t.title AS thread_title
         FROM community_notifications n LEFT JOIN users u ON u.id = n.actor_id LEFT JOIN community_threads t ON t.id = n.thread_id
         WHERE ${where} ORDER BY n.created_at DESC LIMIT ? OFFSET ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(userId, limit, offset); // 查询多行：读取列表供批量处理
    res.json({ items, total, offset, limit, unread }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 标记通知已读：传 ids 只读指定几条，不传则全部已读。 */
  router.post('/community/notifications/read', (req, res) => { // 路由 POST /community/notifications/read：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 收件人
    const body = parse(z.object({ ids: z.array(z.string().min(1).max(80)).max(100).optional() }), req.body ?? {}); // 指定通知
    const ts = now(); // 保存 ts：承载本步骤的计算结果供后续使用
    if (body.ids && body.ids.length > 0) { // 精确标已读
      const stmt = deps.db.prepare('UPDATE community_notifications SET read_at = ? WHERE user_id = ? AND id = ?'); // 预编译 SQL：固定语句结构后绑定参数执行
      deps.db.transaction(() => { for (const id of body.ids!) stmt.run(ts, userId, id); })(); // 立即执行事务
    } else { // 全部标已读
      deps.db.prepare('UPDATE community_notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(ts, userId); // 预编译 SQL：固定语句结构后绑定参数执行
    } // 结束条件分支：本层作用域收尾
    const unread = (deps.db.prepare('SELECT COUNT(*) AS n FROM community_notifications WHERE user_id = ? AND read_at IS NULL').get(userId) as { n: number }).n; // 回传剩余未读
    res.json({ ok: true, unread }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 热门标签：按关联已发布帖子数倒序分页；匿名可读，不返回作者与治理信息。 */
  /**
   * 作者公开卡：昵称 / Mim ID / 等级 / 徽章数与徽章名 / 发帖数 / 累计获赞 / 加入时间。
   * 只回公开身份与创作统计；收藏、关注等个人关系一律不下发。用户不存在或已注销返回 404。
   */
  router.get('/community/authors/:id', (req, res) => { // 路由 GET /community/authors/:id：作者主页公开数据
    const identifier = String(req.params.id ?? '').trim(); // 兼容内部主键与对外 Mim ID 两种入口
    if (!identifier) throw new AppError('NOT_FOUND', '作者不存在'); // 空标识直接 404
    const author = deps.db // 预编译 SQL：用户档案连成长档案，聚合发帖数与累计获赞
      .prepare(
        `SELECT u.id, u.display_name, u.member_no, u.status, u.created_at,
                COALESCE(g.level, 1) AS level,
                (SELECT COUNT(*) FROM community_threads t WHERE t.author_id = u.id AND t.status = 'published') AS post_count,
                COALESCE((SELECT SUM(t.likes) FROM community_threads t WHERE t.author_id = u.id AND t.status = 'published'), 0) AS total_likes
           FROM users u
           LEFT JOIN user_growth g ON g.user_id = u.id
          WHERE u.id = ? OR u.member_no = ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .get(identifier, identifier) as // 查询单行：读取一条记录供判定使用
      | (Record<string, unknown> & { id: string; display_name: string; member_no: string | null; status: string; created_at: string; level: number; post_count: number; total_likes: number })
      | undefined; // 未命中落 undefined
    if (!author || author.status !== 'active') throw new AppError('NOT_FOUND', '作者不存在'); // 不存在 / 已注销：404，不暴露是否被删
    const badges = deps.db // 预编译 SQL：已授予徽章名清单（公开身份徽标，对齐少数派作者署名口径）
      .prepare(
        `SELECT b.code, b.name, b.icon
           FROM user_badges ub
           JOIN growth_badges b ON b.code = ub.badge_code
          WHERE ub.user_id = ?
          ORDER BY ub.awarded_at ASC`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(author.id) as Array<{ code: string; name: string; icon: string }>; // 查询多行：读取徽章
    res.json({ // 输出响应：只含公开字段
      author: { // 作者卡主体
        id: author.id, // 内部主键（深链接用）
        display_name: author.display_name, // 昵称
        member_no: author.member_no, // 对外 Mim ID（纯数字）
        level: author.level, // 当前等级（成长档案）
        post_count: author.post_count, // 已发布主题数
        total_likes: author.total_likes, // 累计获赞（主题 likes 求和）
        badge_count: badges.length, // 已获徽章数
        joined_at: author.created_at, // 加入时间
      }, // 作者卡结束
      badges, // 徽章名列表：供身份徽标渲染
    }); // 响应结束
  }); // 结束函数体：本层作用域收尾

  /**
   * 社区搜索：默认按自研 BM25 相关性 + 时效衰减排序（字段权重与 BM25 参数可后台配置）。
   * sort=latest 回到「按最后活跃时间」的旧口径；diversify=1 追加 MMR 多样性重排，压制同板块刷屏。
   * 相关性排序在候选窗口内进行（默认 5000、可配置），窗口内支持任意深度的 offset/limit；total 仍是全量命中数。
   */
  router.get('/community/search', (req, res) => { // 路由 GET /community/search：注册入口并绑定鉴权与处理逻辑
    const q = String(req.query.q ?? '').trim(); // 关键词
    if (!q) throw new AppError('VALIDATION_FAILED', '请输入搜索关键词'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    const board = String(req.query.board ?? '').trim(); // 板块过滤
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '20'), 10) || 20, 1), 50); // 单页上限 50
    const offset = Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0); // 分页偏移
    const sort = String(req.query.sort ?? '') === 'latest' ? 'latest' : 'relevance'; // 默认相关性，保留旧口径逃生口
    const diversify = String(req.query.diversify ?? '') === '1'; // 多样性开关：默认关闭，避免改变既有排序预期
    const loaded = loadAlgorithmWeights(deps.env, deps.db); // 读取生效算法参数与来源
    const cfg = loaded.weights; // 简写
    const CANDIDATE_LIMIT = cfg.window.search; // 候选窗口：后台可调，默认 5000 条
    const where = ["t.status = 'published'", '(t.title LIKE ? OR t.summary LIKE ? OR t.body LIKE ?)']; // 基础条件：三处任一命中
    const args: Array<string> = [`%${q}%`, `%${q}%`, `%${q}%`]; // 参数与占位符一一对应
    if (board) { where.push('b.slug = ?'); args.push(board); } // 板块过滤
    const total = (deps.db // 保存 total：承载本步骤的计算结果供后续使用
      .prepare(`SELECT COUNT(*) AS n FROM community_threads t JOIN community_boards b ON b.id = t.board_id WHERE ${where.join(' AND ')}`) // 预编译 SQL：固定语句结构后绑定参数执行
      .get(...args) as { n: number }).n; // 查询单行：读取一条记录供判定使用
    const selectSql = // 搜索列表字段：与排序分支共用同一投影，避免两套字段漂移
      `SELECT t.id, t.title, t.summary, t.body, t.kind, t.cover_url, t.price_cents, t.views, t.likes, t.reply_count, t.created_at,
              b.slug AS board_slug, b.name AS board_name
       FROM community_threads t JOIN community_boards b ON b.id = t.board_id
       WHERE ${where.join(' AND ')}`; // 公共查询主体
    type SearchRow = { id: string; title: string; summary: string; body: string; kind: string; cover_url: string | null; price_cents: number; views: number; likes: number; reply_count: number; created_at: string; board_slug: string; board_name: string }; // 行类型：供两个分支复用
    let pageRows: SearchRow[] = []; // 当前页最终命中的行
    let relevanceOf = new Map<string, number>(); // 相关性得分表，供响应回显
    if (sort === 'latest') { // 旧口径分支：严格按时间分页，保证深翻页结果与历史一致
      pageRows = deps.db // 保存 pageRows：承载本步骤的计算结果供后续使用
        .prepare(`${selectSql} ORDER BY t.last_activity_at DESC LIMIT ? OFFSET ?`) // 预编译 SQL：固定语句结构后绑定参数执行
        .all(...args, limit, offset) as SearchRow[]; // 查询多行：读取列表供批量处理
    } else { // 相关性分支：先取候选窗口，再在内存里按算法排序后切页
      const candidates = deps.db // 保存 candidates：承载本步骤的计算结果供后续使用
        .prepare(`${selectSql} ORDER BY t.last_activity_at DESC LIMIT ?`) // 预编译 SQL：固定语句结构后绑定参数执行
        .all(...args, CANDIDATE_LIMIT) as SearchRow[]; // 查询多行：读取列表供批量处理
      const hits = bm25Rank(q, candidates.map((row) => ({ id: row.id, fields: [{ text: row.title, weight: cfg.bm25.title }, { text: row.summary ?? '', weight: cfg.bm25.summary }, { text: row.body ?? '', weight: cfg.bm25.body }] })), { k1: cfg.bm25.k1, b: cfg.bm25.b }); // 自研 BM25：字段权重与参数取自配置
      relevanceOf = new Map(hits.map((hit) => [hit.id, hit.score])); // 主键 → 相关性分
      const nowMs = Date.now(); // 统一时间基准，避免逐行取 now 抖动
      const scored = candidates.map((row) => { // 逐行合成综合分
        const relevance = relevanceOf.get(row.id) ?? 0; // 取相关性分
        const created = Date.parse(row.created_at); // 解析发布时间
        const ageDays = Number.isFinite(created) ? Math.max(0, (nowMs - created) / 86_400_000) : 0; // 距今天数
        return { row, relevance, score: blendScore({ relevance, ageDays, likes: row.likes, replies: row.reply_count }, { halfLifeDays: cfg.rank.halfLifeDays, engagementWeight: cfg.rank.engagementWeight }) }; // 相关性 + 时效 + 互动微调（参数可配置）
      }); // 合成结束
      scored.sort((left, right) => right.score - left.score || right.row.created_at.localeCompare(left.row.created_at)); // 综合分降序，同分新帖优先
      const ordered = diversify // 多样性分支
        ? mmrRerank(scored, { relevance: (item) => item.score, similarity: (left, right) => (left.row.board_slug === right.row.board_slug ? 0.9 : jaccard(tokenSet(left.row.title), tokenSet(right.row.title))), lambda: 0.7 }) // 同板块视为高度相似
        : scored; // 未开启多样性则用综合分序
      pageRows = ordered.slice(offset, offset + limit).map((item) => item.row); // 内存切页
    } // 分支结束
    const items = pageRows.map((row) => ({ // 逐条生成摘要
      id: row.id, // 主键
      title: row.title, // 标题
      kind: row.kind, // 类型
      cover_url: row.cover_url, // 封面
      price_cents: row.price_cents, // 定价（用于列表锁标）
      views: row.views, // 浏览数
      likes: row.likes, // 点赞数
      reply_count: row.reply_count, // 回复数
      board_slug: row.board_slug, // 板块
      board_name: row.board_name, // 板块名
      snippet: buildSnippet(row.body || row.summary || row.title, q), // 命中片段：正文优先
      locked: row.price_cents > 0, // 付费帖在搜索结果里也标锁
      relevance: relevanceOf.get(row.id) ?? 0, // 相关性分回显：0 表示 latest 分支或该行仅靠 LIKE 命中
    })); // 结束代码块：本层作用域收尾
    // 板块分组：名称 / 描述命中，类目入口对齐学科树 / 豆瓣小组双轨口径；只取上架板块
    const boardHits = deps.db // 预编译 SQL：板块连帖子计数，命中类目随入口给出热度
      .prepare(
        `SELECT b.slug, b.name, b.description, b.icon,
                (SELECT COUNT(*) FROM community_threads t WHERE t.board_id = b.id AND t.status = 'published') AS thread_count
           FROM community_boards b
          WHERE b.status = 'active' AND (b.name LIKE ? OR b.description LIKE ?)
          ORDER BY b.sort_order ASC LIMIT ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(`%${q}%`, `%${q}%`, Math.min(limit, 20)) as Array<{ slug: string; name: string; description: string; icon: string; thread_count: number }>; // 查询多行：命中板块
    // 标签分组：名称命中并带关联帖数，话题聚类对齐 GitHub explore 话题口径
    const tagHits = deps.db // 预编译 SQL：标签左连关系表计数，按热度倒序
      .prepare(
        `SELECT tg.slug, tg.name, COUNT(tt.thread_id) AS thread_count
           FROM community_tags tg
           LEFT JOIN community_thread_tags tt ON tt.tag_id = tg.id
          WHERE tg.status = 'active' AND tg.name LIKE ?
          GROUP BY tg.id
          ORDER BY thread_count DESC, tg.name ASC
          LIMIT ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(`%${q}%`, Math.min(limit, 20)) as Array<{ slug: string; name: string; thread_count: number }>; // 查询多行：命中标签
    res.json({ // 输出响应：帖子分页 + 板块 / 标签分组与各组总数
      items, // 帖子命中（沿用既有 BM25 / 时效排序与片段高亮）
      total, // 帖子命中总数
      offset, // 分页偏移
      limit, // 页长
      q, // 生效关键词
      sort, // 排序口径
      diversify, // 多样性开关回显
      candidate_limit: CANDIDATE_LIMIT, // 候选窗口：算法对账用
      weights_source: loaded.source, // 参数来源：env / settings / default
      boards: boardHits, // 板块分组结果
      tags: tagHits, // 标签分组结果
      counts: { threads: total, boards: boardHits.length, tags: tagHits.length }, // 分组总数：前端据此渲染「N 个板块 / M 个标签」
    }); // 响应结束
  }); // 结束函数体：本层作用域收尾

  /** 社区热榜：自研热度算法（互动加权 / 年龄重力衰减），窗口与权重均可后台配置。 */
  router.get('/community/trending', (req, res) => { // 路由 GET /community/trending：只读公开端点
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '10'), 10) || 10, 1), 50); // 单次上限 50
    const board = String(req.query.board ?? '').trim(); // 可选板块过滤
    const loaded = loadAlgorithmWeights(deps.env, deps.db); // 读取生效算法参数与来源
    const cfg = loaded.weights; // 简写
    const windowSize = cfg.window.trending; // 热榜候选窗口：后台可调，默认 500 条
    const where = ["t.status = 'published'"]; // 只看已发布
    const args: Array<string> = []; // 占位参数
    if (board) { where.push('b.slug = ?'); args.push(board); } // 板块过滤
    const trendingUserId = req.user?.id ?? ''; // 匿名可读：无会话时个人化过滤回落为空用户
    const trendingLevel = vipLevel(deps, trendingUserId); // 与列表 / 详情同源的 VIP 等级，用于付费墙判定
    const rows = deps.db // 保存 rows：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT t.id, t.title, t.summary, t.kind, t.cover_url, t.price_cents, t.views, t.likes, t.reply_count, t.created_at, t.author_id,
                b.slug AS board_slug, b.name AS board_name, b.price_cents AS board_price_cents, b.visibility AS board_visibility,
                (SELECT COUNT(*) FROM community_purchases p WHERE p.thread_id = t.id AND p.user_id = ?) AS purchased,
                (SELECT COUNT(*) FROM community_board_memberships m WHERE m.board_id = b.id AND m.user_id = ?) AS board_joined,
                (SELECT COUNT(*) FROM community_board_follows cf WHERE cf.board_id = b.id AND cf.user_id = ?) AS board_followed,
                (SELECT COUNT(*) FROM community_favorites f WHERE f.thread_id = t.id) AS favorite_count
         FROM community_threads t JOIN community_boards b ON b.id = t.board_id
         WHERE ${where.join(' AND ')}
         ORDER BY t.last_activity_at DESC LIMIT ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(trendingUserId, trendingUserId, trendingUserId, ...args, windowSize) as Array<{ id: string; title: string; summary: string; kind: string; cover_url: string | null; price_cents: number; views: number; likes: number; reply_count: number; created_at: string; author_id: string | null; board_slug: string; board_name: string; board_price_cents: number; board_visibility: string; purchased: number; board_joined: number; board_followed: number; favorite_count: number }>; // 查询多行：读取候选窗口
    const heats = rankByHeat(rows.map((row) => ({ id: row.id, likes: row.likes, replies: row.reply_count, views: row.views, favorites: row.favorite_count, createdAt: row.created_at })), undefined, { likes: cfg.heat.likes, replies: cfg.heat.replies, views: cfg.heat.views, favorites: cfg.heat.favorites, gravity: cfg.heat.gravity }); // 自研热度排序（权重取自配置）
    const byId = new Map(rows.map((row) => [row.id, row])); // 主键 → 行，便于回查
    const items = heats.slice(0, limit).map((hit) => { // 取前 N 条并组装响应
      const row = byId.get(hit.id)!; // 回查业务行
      const boardOpen = // 与列表 / 详情 hasBoardAccess 同口径：付费板块需已加入或 VIP；followers 板块需已关注
        !(row.board_price_cents > 0 && row.board_joined === 0 && trendingLevel === 0) && // 付费板块门槛
        !(row.board_visibility === 'followers' && row.board_followed === 0); // 关注可见板块门槛
      const threadOpen = row.price_cents > 0 && (row.purchased > 0 || trendingLevel > 0 || row.author_id === trendingUserId); // 单帖已购 / VIP / 作者本人
      const locked = !boardOpen && !threadOpen; // 与列表 locked、详情 unlocked 严格同源
      return { // 响应条目
        id: row.id, // 主键
        title: row.title, // 标题
        summary: row.summary ?? '', // 摘要
        kind: row.kind, // 类型
        cover_url: locked ? '' : row.cover_url, // 锁帖不回封面，避免对象键封面绕过付费墙（与列表 / 详情同一脱敏口径）
        price_cents: row.price_cents, // 定价
        views: row.views, // 浏览数
        likes: row.likes, // 点赞数
        reply_count: row.reply_count, // 回复数
        board_slug: row.board_slug, // 板块
        board_name: row.board_name, // 板块名
        locked, // 是否锁定：前端据此隐藏封面与正文入口
        heat: hit.heat, // 热度分：可直接用于前端展示或对账
      }; // 条目结束
    }); // 组装结束
    res.json({ items, limit, algorithm: 'heat-v1', window: windowSize, weights_source: loaded.source }); // 输出响应：标注算法版本、候选窗口与参数来源
  }); // 结束函数体：本层作用域收尾

  /** 积分转账：按 Mim ID 转给其他用户，双方各记一条流水。 */
  router.post('/wallet/points/transfer', (req, res) => { // 路由 POST /wallet/points/transfer：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const body = parse( // 保存 body：承载本步骤的计算结果供后续使用
      z.object({ // 业务步骤：推进当前流程的下一项处理
        to_member_no: z.string().min(1).max(20), // 对象字段：声明结构中的一项数据
        points: z.number().int().min(1).max(100000), // 对象字段：声明结构中的一项数据
        note: z.string().max(80).optional(), // 对象字段：声明结构中的一项数据
      }), // 结束代码块：本层作用域收尾
      req.body, // 读取请求：取得入参、身份或上下文
    ); // 调用结束：参数列表与链式调用收尾
    ensureWallet(deps, userId); // 业务步骤：推进当前流程的下一项处理
    const recipient = deps.db.prepare('SELECT id, member_no, display_name FROM users WHERE member_no = ?').get(body.to_member_no.toUpperCase()) as // 保存 recipient：承载本步骤的计算结果供后续使用
      | { id: string; member_no: string; display_name: string | null } // 业务步骤：推进当前流程的下一项处理
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!recipient) throw new AppError('NOT_FOUND', '接收方 Mim ID 不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (recipient.id === userId) throw new AppError('VALIDATION_FAILED', '不能转给自己'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    const wallet = deps.db.prepare('SELECT points FROM wallets WHERE user_id = ?').get(userId) as { points: number }; // 保存 wallet：承载本步骤的计算结果供后续使用
    if (wallet.points < body.points) throw new AppError('VALIDATION_FAILED', '积分不足'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    const ts = now(); // 保存 ts：承载本步骤的计算结果供后续使用
    const tx = deps.db.transaction(() => { // 保存 tx：承载本步骤的计算结果供后续使用
      deps.db.prepare('UPDATE wallets SET points = points - ?, updated_at = ? WHERE user_id = ?').run(body.points, ts, userId); // 预编译 SQL：固定语句结构后绑定参数执行
      deps.db // 业务步骤：推进当前流程的下一项处理
        .prepare(`INSERT INTO wallet_transactions (id, user_id, kind, points, note, created_at) VALUES (?, ?, 'points', ?, ?, ?)`) // 预编译 SQL：固定语句结构后绑定参数执行
        .run(`wt-${randomUUID()}`, userId, -body.points, `转给 ${recipient.member_no}${body.note ? `：${body.note}` : ''}`, ts); // 执行写入：把参数落库并返回影响结果
      ensureWallet(deps, recipient.id); // 业务步骤：推进当前流程的下一项处理
      deps.db.prepare('UPDATE wallets SET points = points + ?, updated_at = ? WHERE user_id = ?').run(body.points, ts, recipient.id); // 预编译 SQL：固定语句结构后绑定参数执行
      deps.db // 业务步骤：推进当前流程的下一项处理
        .prepare(`INSERT INTO wallet_transactions (id, user_id, kind, points, note, created_at) VALUES (?, ?, 'points', ?, ?, ?)`) // 预编译 SQL：固定语句结构后绑定参数执行
        .run(`wt-${randomUUID()}`, recipient.id, body.points, `来自 ${walletOfMember(deps, userId)}${body.note ? `：${body.note}` : ''}`, ts); // 执行写入：把参数落库并返回影响结果
    }); // 结束代码块：本层作用域收尾
    tx(); // 业务步骤：推进当前流程的下一项处理
    res.json({ ok: true, points: body.points, to: recipient.member_no }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束代码块：本层作用域收尾
  /** VIP 套餐。 */
  router.get('/vip/plans', (_req, res) => { // 路由 GET /vip/plans：注册入口并绑定鉴权与处理逻辑
    const plans = deps.db // 保存 plans：承载本步骤的计算结果供后续使用
      .prepare('SELECT code, name, level, price_cents, duration_days, perks FROM vip_plans WHERE active = 1 ORDER BY sort_order') // 预编译 SQL：固定语句结构后绑定参数执行
      .all() as Array<{ code: string; name: string; level: number; price_cents: number; duration_days: number; perks: string }>; // 查询多行：读取列表供批量处理
    res.json({ plans: plans.map((plan) => ({ ...plan, perks: JSON.parse(plan.perks) as string[] })) }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束代码块：本层作用域收尾

  /** 开通 / 续费 VIP：余额扣款，有效期顺延。 */
  router.post('/vip/subscribe', (req, res) => { // 路由 POST /vip/subscribe：注册入口并绑定鉴权与处理逻辑
    if (!optionFlag(deps, 'vip_purchase_switch')) throw new AppError('FEATURE_NOT_AVAILABLE', '会员购买已在后台关闭', { channel: 'vip' }); // 后台总开关关闭时不再受理新订单
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const body = parse(z.object({ code: z.string().min(1).max(40) }), req.body); // 保存 body：承载本步骤的计算结果供后续使用
    const plan = deps.db.prepare('SELECT * FROM vip_plans WHERE code = ? AND active = 1').get(body.code) as // 保存 plan：承载本步骤的计算结果供后续使用
      | { id: string; code: string; name: string; level: number; price_cents: number; duration_days: number } // 业务步骤：推进当前流程的下一项处理
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!plan) throw new AppError('NOT_FOUND', '套餐不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    requireBalance(deps, userId, plan.price_cents); // 业务步骤：推进当前流程的下一项处理
    const current = deps.db // 保存 current：承载本步骤的计算结果供后续使用
      .prepare('SELECT expires_at FROM vip_memberships WHERE user_id = ? AND status = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1') // 预编译 SQL：固定语句结构后绑定参数执行
      .get(userId, 'active', now()) as { expires_at: string } | undefined; // 查询单行：读取一条记录供判定使用
    const start = current && new Date(current.expires_at) > new Date() ? new Date(current.expires_at) : new Date(); // 保存 start：承载本步骤的计算结果供后续使用
    const expires = new Date(start.getTime() + plan.duration_days * 86400000).toISOString(); // 保存 expires：承载本步骤的计算结果供后续使用
    const tx = deps.db.transaction(() => { // 保存 tx：承载本步骤的计算结果供后续使用
      debit(deps, userId, plan.price_cents, 'vip_plan', plan.id, `开通 ${plan.name}`); // 业务步骤：推进当前流程的下一项处理
      deps.db // 业务步骤：推进当前流程的下一项处理
        .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
          `INSERT INTO vip_memberships (id, user_id, plan_id, level, starts_at, expires_at, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`, // 业务步骤：推进当前流程的下一项处理
        ) // 调用结束：参数列表与链式调用收尾
        .run(`vip-${randomUUID()}`, userId, plan.id, plan.level, now(), expires, now()); // 执行写入：把参数落库并返回影响结果
      deps.db.prepare('UPDATE wallets SET points = points + 50, updated_at = ? WHERE user_id = ?').run(now(), userId); // 预编译 SQL：固定语句结构后绑定参数执行
    }); // 结束函数体：本层作用域收尾
    tx(); // 业务步骤：推进当前流程的下一项处理
    res.status(201).json({ ok: true, level: plan.level, expires_at: expires }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 钱包：余额、积分、签到状态、最近流水。 */
  router.get('/wallet', (req, res) => { // 路由 GET /wallet：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const wallet = ensureWallet(deps, userId); // 保存 wallet：承载本步骤的计算结果供后续使用
    const day = new Date().toISOString().slice(0, 10); // 保存 day：承载本步骤的计算结果供后续使用
    const checked = !!deps.db.prepare('SELECT 1 AS ok FROM checkins WHERE user_id = ? AND day = ?').get(userId, day); // 保存 checked：承载本步骤的计算结果供后续使用
    const tx = deps.db // 保存 tx：承载本步骤的计算结果供后续使用
      .prepare('SELECT id, kind, amount_cents, points, note, created_at FROM wallet_transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 30') // 预编译 SQL：固定语句结构后绑定参数执行
      .all(userId); // 查询多行：读取列表供批量处理
    res.json({ wallet, checked_in_today: checked, transactions: tx, vip_level: vipLevel(deps, userId) }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 签到：统一委托激励链服务，签到记录、积分发放、等级与徽章在同一事务内完成。 */
  router.post('/wallet/checkin', (req, res) => { // 路由 POST /wallet/checkin：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const result = performCheckin(deps.db, userId, now()); // 签到链路：重复签到不会重复发分
    if (result.already_checked_in) throw new AppError('CONFLICT', '今天已经签到过了'); // 保持旧接口「重复签到 409」的既有契约
    res.json({ ok: true, points: result.points_awarded, streak: result.streak, checkin: result }); // 保留 points 字段，附加连续天数与完整链路结果
  }); // 结束函数体：本层作用域收尾

  /** 充值卡兑换。 */
  router.post('/wallet/redeem', (req, res) => { // 路由 POST /wallet/redeem：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const body = parse(z.object({ code: z.string().min(6).max(60) }), req.body); // 保存 body：承载本步骤的计算结果供后续使用
    const card = deps.db.prepare('SELECT * FROM wallet_cards WHERE code = ?').get(body.code.toUpperCase()) as // 保存 card：承载本步骤的计算结果供后续使用
      | { id: string; amount_cents: number; status: string } // 业务步骤：推进当前流程的下一项处理
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!card) throw new AppError('NOT_FOUND', '卡密不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (card.status !== 'unused') throw new AppError('CONFLICT', '卡密已被使用'); // 业务拒绝 CONFLICT：以统一错误码终止当前请求
    const tx = deps.db.transaction(() => { // 保存 tx：承载本步骤的计算结果供后续使用
      deps.db.prepare('UPDATE wallet_cards SET status = ?, used_by = ?, used_at = ? WHERE id = ?').run('used', userId, now(), card.id); // 预编译 SQL：固定语句结构后绑定参数执行
      credit(deps, userId, card.amount_cents, 'recharge', '充值卡兑换'); // 业务步骤：推进当前流程的下一项处理
    }); // 结束函数体：本层作用域收尾
    tx(); // 业务步骤：推进当前流程的下一项处理
    res.json({ ok: true, amount_cents: card.amount_cents }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 独立商城商品列表：自动发货商品按剩余卡密算可售库存。 */
  router.get('/shop/products', (_req, res) => { // 路由 GET /shop/products：注册入口并绑定鉴权与处理逻辑
    const rows = deps.db // 保存 rows：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT p.code, p.name, p.summary, p.kind, p.price_cents, p.cover_url, p.stock, p.delivery_note,
                CASE WHEN p.kind = 'virtual_auto'
                  THEN (SELECT COUNT(*) FROM shop_card_keys k WHERE k.product_id = p.id AND k.status = 'unused')
                  ELSE p.stock END AS available
         FROM shop_products p WHERE p.status = 'active' ORDER BY p.sort_order`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(); // 查询多行：读取列表供批量处理
    res.json({ products: rows }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 下单：余额扣款 + 优惠码 + 自动发卡 / 实物地址 / 人工发货。 */
  router.post('/shop/orders', (req, res) => { // 路由 POST /shop/orders：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const body = parse( // 保存 body：承载本步骤的计算结果供后续使用
      z.object({ // 业务步骤：推进当前流程的下一项处理
        product_code: z.string().min(1).max(60), // 对象字段：声明结构中的一项数据
        quantity: z.number().int().min(1).max(10).optional(), // 对象字段：声明结构中的一项数据
        coupon_code: z.string().max(40).optional(), // 对象字段：声明结构中的一项数据
        use_points: z.boolean().optional(), // 是否使用积分抵扣；指定 points_to_use 视为开启
        points_to_use: z.number().int().min(1).optional(), // 指定消耗积分；缺省按可抵扣上限最大化
        shipping: z // 对象字段：声明结构中的一项数据
          .object({ name: z.string().min(1).max(40), phone: z.string().min(5).max(30), address: z.string().min(5).max(200) }) // 链式调用：在上一步结果上继续处理
          .optional(), // 链式调用：在上一步结果上继续处理
      }), // 结束代码块：本层作用域收尾
      req.body, // 读取请求：取得入参、身份或上下文
    ); // 调用结束：参数列表与链式调用收尾
    const product = deps.db.prepare('SELECT * FROM shop_products WHERE code = ? AND status = ?').get(body.product_code, 'active') as // 保存 product：承载本步骤的计算结果供后续使用
      | { id: string; code: string; name: string; kind: 'physical' | 'virtual_auto' | 'virtual_manual'; price_cents: number; stock: number } // 业务步骤：推进当前流程的下一项处理
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!product) throw new AppError('NOT_FOUND', '商品不存在或已下架'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    const quantity = body.quantity ?? 1; // 保存 quantity：承载本步骤的计算结果供后续使用
    if (product.kind === 'physical' && !body.shipping) throw new AppError('VALIDATION_FAILED', '实物商品需要填写收货信息'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    if (product.kind === 'physical' && product.stock < quantity) throw new AppError('VALIDATION_FAILED', '库存不足'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    const amount = product.price_cents * quantity; // 保存 amount：承载本步骤的计算结果供后续使用
    const coupon = couponDiscount(deps, body.coupon_code, amount); // 保存 coupon：承载本步骤的计算结果供后续使用
    const afterCoupon = Math.max(0, amount - coupon.discount); // 优惠码之后的应付（积分段入参）
    const pointsConfig = readPointsConfig(deps.env); // 积分兑换比例与单笔上限
    // 后台总开关与后端配置同为闸门：任一关闭都不再计算抵扣，避免只隐藏前端面板
    const pointsAllowed = pointsConfig.enabled && optionFlag(deps, 'points_deduction_switch');
    const usePoints = pointsAllowed && (body.use_points === true || body.points_to_use !== undefined); // 显式开启或指定积分量
    const deduction = usePoints // 常量 deduction：保存固定配置或一次性派生值
      ? computeDeduction({ amountCents: afterCoupon, pointsBalance: getPointsBalance(deps.db, userId), config: pointsConfig, pointsToUse: body.points_to_use }) // 执行当前业务步骤
      : { deduct_cents: 0, points_spent: 0, payable_cents: afterCoupon, capped_by: 'none' as const }; // 未开启抵扣：全额应付
    const payable = Math.max(0, deduction.payable_cents); // 抵扣后应付（分）；全额抵扣为 0 即即时完成
    if (payable > 0) requireBalance(deps, userId, payable); // 业务步骤：推进当前流程的下一项处理
    const orderId = `order-${randomUUID()}`; // 保存 orderId：承载本步骤的计算结果供后续使用
    const tx = deps.db.transaction(() => { // 保存 tx：承载本步骤的计算结果供后续使用
      if (deduction.points_spent > 0) { // 有抵扣才扣积分并写流水，与订单 / 余额扣款同事务
        deductPoints(deps.db, { userId, points: deduction.points_spent, deductCents: deduction.deduct_cents, refType: 'shop_order', refId: orderId, note: `积分抵扣 ${product.name}`, now: now() }); // 调用 deductPoints 并处理其返回结果
      } // 代码块结束
      if (payable > 0) debit(deps, userId, payable, 'shop_order', orderId, `购买 ${product.name}`); // 业务步骤：推进当前流程的下一项处理
      let status: 'paid' | 'delivered' = 'paid'; // 保存 status：承载本步骤的计算结果供后续使用
      let deliveredAt: string | null = null; // 保存 deliveredAt：承载本步骤的计算结果供后续使用
      let deliveredContent: string | null = null; // 保存 deliveredContent：承载本步骤的计算结果供后续使用
      let deliveryKind = product.kind; // 保存 deliveryKind：承载本步骤的计算结果供后续使用
      if (product.kind === 'virtual_auto') { // 条件分支：仅在满足业务前置条件时继续
        const key = deps.db.prepare("SELECT id, code FROM shop_card_keys WHERE product_id = ? AND status = 'unused' LIMIT 1").get(product.id) as // 保存 key：承载本步骤的计算结果供后续使用
          | { id: string; code: string } // 业务步骤：推进当前流程的下一项处理
          | undefined; // 业务步骤：推进当前流程的下一项处理
        if (!key) throw new AppError('VALIDATION_FAILED', '该商品暂时缺货'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
        deps.db.prepare("UPDATE shop_card_keys SET status = 'used', used_by = ?, used_at = ? WHERE id = ?").run(userId, now(), key.id); // 预编译 SQL：固定语句结构后绑定参数执行
        status = 'delivered'; // 赋值：更新当前作用域中的状态
        deliveredAt = now(); // 赋值：更新当前作用域中的状态
        deliveredContent = key.code; // 赋值：更新当前作用域中的状态
      } else if (product.kind === 'virtual_manual') { // 其他分支：处理不满足前置条件的路径
        deliveredContent = '下单成功，客服将在 24 小时内联系你安排远程时间。'; // 赋值：更新当前作用域中的状态
      } // 结束条件分支：本层作用域收尾
      if (product.kind !== 'virtual_auto') { // 条件分支：仅在满足业务前置条件时继续
        deps.db.prepare('UPDATE shop_products SET stock = MAX(0, stock - ?) WHERE id = ?').run(quantity, product.id); // 预编译 SQL：固定语句结构后绑定参数执行
      } // 结束条件分支：本层作用域收尾
      deps.db // 业务步骤：推进当前流程的下一项处理
        .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
          `INSERT INTO shop_orders (id, user_id, product_id, quantity, amount_cents, discount_cents, payable_cents, coupon_code, points_spent, points_deduct_cents, status, delivery_kind, delivered_content, shipping_json, created_at, paid_at, delivered_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ) // 调用结束：参数列表与链式调用收尾
        .run( // 执行写入：把参数落库并返回影响结果
          orderId, // 业务步骤：推进当前流程的下一项处理
          userId, // 业务步骤：推进当前流程的下一项处理
          product.id, // 业务步骤：推进当前流程的下一项处理
          quantity, // 业务步骤：推进当前流程的下一项处理
          amount, // 业务步骤：推进当前流程的下一项处理
          coupon.discount, // 业务步骤：推进当前流程的下一项处理
          payable, // 业务步骤：推进当前流程的下一项处理
          body.coupon_code?.toUpperCase() ?? null, // 业务步骤：推进当前流程的下一项处理
          deduction.points_spent, // 积分消耗留痕
          deduction.deduct_cents, // 折抵金额留痕（分）
          status, // 业务步骤：推进当前流程的下一项处理
          deliveryKind, // 业务步骤：推进当前流程的下一项处理
          deliveredContent, // 业务步骤：推进当前流程的下一项处理
          body.shipping ? JSON.stringify(body.shipping) : null, // 业务步骤：推进当前流程的下一项处理
          now(), // 业务步骤：推进当前流程的下一项处理
          now(), // 业务步骤：推进当前流程的下一项处理
          deliveredAt, // 业务步骤：推进当前流程的下一项处理
        ); // 调用结束：参数列表与链式调用收尾
      if (coupon.couponId) { // 条件分支：仅在满足业务前置条件时继续
        deps.db.prepare('UPDATE coupons SET used_count = used_count + 1 WHERE id = ?').run(coupon.couponId); // 预编译 SQL：固定语句结构后绑定参数执行
        deps.db // 业务步骤：推进当前流程的下一项处理
          .prepare('INSERT INTO coupon_redemptions (id, coupon_id, user_id, order_id, discount_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)') // 预编译 SQL：固定语句结构后绑定参数执行
          .run(`cr-${randomUUID()}`, coupon.couponId, userId, orderId, coupon.discount, now()); // 执行写入：把参数落库并返回影响结果
      } // 结束条件分支：本层作用域收尾
      // 推广分成：被邀请人首单，邀请人拿 5%（仅一次，标记 settled）
      const referral = deps.db.prepare("SELECT id, inviter_id FROM referrals WHERE invitee_id = ? AND status = 'bound'").get(userId) as // 保存 referral：承载本步骤的计算结果供后续使用
        | { id: string; inviter_id: string } // 业务步骤：推进当前流程的下一项处理
        | undefined; // 业务步骤：推进当前流程的下一项处理
      if (referral) { // 条件分支：仅在满足业务前置条件时继续
        const commission = Math.round(payable * 0.05); // 保存 commission：承载本步骤的计算结果供后续使用
        deps.db.prepare("UPDATE referrals SET commission_cents = ?, status = 'settled' WHERE id = ?").run(commission, referral.id); // 预编译 SQL：固定语句结构后绑定参数执行
        credit(deps, referral.inviter_id, commission, 'commission', `推广首单分成（订单 ${orderId}）`); // 业务步骤：推进当前流程的下一项处理
      } // 结束条件分支：本层作用域收尾
    }); // 结束函数体：本层作用域收尾
    tx(); // 业务步骤：推进当前流程的下一项处理
    res.status(201).json({ order_id: orderId, payable_cents: payable, discount_cents: coupon.discount, delivery_kind: product.kind, points_spent: deduction.points_spent, points_deduct_cents: deduction.deduct_cents }); // 输出响应：既有字段不变，仅追加积分抵扣明细
  }); // 结束函数体：本层作用域收尾

  /** 我的订单：状态可筛，分页返回；total 为当前用户同状态口径真实 COUNT(*)。 */
  router.get('/shop/orders', (req, res) => { // 路由 GET /shop/orders：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim() : ''; // 状态过滤原始值
    if (rawStatus && !SHOP_ORDER_STATUSES.includes(rawStatus as (typeof SHOP_ORDER_STATUSES)[number])) { // 条件判断：成立时进入该分支
      throw new AppError('VALIDATION_FAILED', '订单状态非法', { param: 'status', allowed: [...SHOP_ORDER_STATUSES] }); // 非法枚举 400，不落到 SQL 模糊匹配
    } // 条件分支：枚举校验收尾
    const status = rawStatus || undefined; // 合法状态或 undefined（不过滤）
    const limit = parseLimit(req.query.limit, 50, 100); // 分页条数：沿用既有默认 50，上限 100
    const offset = parseOffset(req.query.offset); // 分页偏移：0 起算
    const where = ['o.user_id = ?']; // 保存 where：承载本步骤的计算结果供后续使用
    const args: unknown[] = [userId]; // 保存 args：承载本步骤的计算结果供后续使用
    if (status) { where.push('o.status = ?'); args.push(status); } // 条件分支：按判断结果选择后续处理路径
    const whereSql = where.join(' AND '); // 列表与计数共用同一 WHERE，保证 total 口径一致
    const total = (deps.db.prepare(`SELECT COUNT(*) AS total FROM shop_orders o WHERE ${whereSql}`).get(...args) as { total: number }).total; // 当前用户真实订单数
    const items = deps.db // 保存 items：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT o.id, o.quantity, o.amount_cents, o.discount_cents, o.payable_cents, o.coupon_code, o.points_spent, o.points_deduct_cents, o.status, o.delivery_kind,
                o.delivered_content, o.created_at, o.delivered_at, p.code AS product_code, p.name AS product_name, p.cover_url
         FROM shop_orders o JOIN shop_products p ON p.id = o.product_id
         WHERE ${whereSql} ORDER BY o.created_at DESC LIMIT ? OFFSET ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(...args, limit, offset); // 查询多行：读取列表供批量处理
    res.json({ items, total, offset, limit }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 确认收货 / 完成人工发货。 */
  router.post('/shop/orders/:id/confirm', (req, res) => { // 路由 POST /shop/orders/:id/confirm：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const order = deps.db.prepare('SELECT status FROM shop_orders WHERE id = ? AND user_id = ?').get(req.params.id, userId) as // 保存 order：承载本步骤的计算结果供后续使用
      | { status: string } // 业务步骤：推进当前流程的下一项处理
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!order) throw new AppError('NOT_FOUND', '订单不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (order.status !== 'paid') throw new AppError('CONFLICT', '当前订单状态不可确认'); // 业务拒绝 CONFLICT：以统一错误码终止当前请求
    deps.db.prepare("UPDATE shop_orders SET status = 'delivered', delivered_at = ? WHERE id = ?").run(now(), req.params.id); // 预编译 SQL：固定语句结构后绑定参数执行
    res.json({ ok: true }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 退款：原路退回余额；实物已发货也可退，由运营后续处理物流。 */
  router.post('/shop/orders/:id/refund', (req, res) => { // 路由 POST /shop/orders/:id/refund：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const order = deps.db.prepare('SELECT status, payable_cents FROM shop_orders WHERE id = ? AND user_id = ?').get(req.params.id, userId) as // 保存 order：承载本步骤的计算结果供后续使用
      | { status: string; payable_cents: number } // 业务步骤：推进当前流程的下一项处理
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!order) throw new AppError('NOT_FOUND', '订单不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (order.status === 'refunded' || order.status === 'cancelled') throw new AppError('CONFLICT', '订单已退款或已取消'); // 业务拒绝 CONFLICT：以统一错误码终止当前请求
    const tx = deps.db.transaction(() => { // 保存 tx：承载本步骤的计算结果供后续使用
      deps.db.prepare("UPDATE shop_orders SET status = 'refunded' WHERE id = ?").run(req.params.id); // 预编译 SQL：固定语句结构后绑定参数执行
      credit(deps, userId, order.payable_cents, 'refund', `订单退款 ${req.params.id}`); // 业务步骤：推进当前流程的下一项处理
    }); // 结束函数体：本层作用域收尾
    tx(); // 业务步骤：推进当前流程的下一项处理
    res.json({ ok: true, refunded_cents: order.payable_cents }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 售后申请：仅订单本人、仅已支付 / 已发货订单，同订单同类型未结案不可重复提交。 */
  router.post('/shop/orders/:id/after-sales', (req, res) => { // 路由 POST /shop/orders/:id/after-sales：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const body = parse( // 保存 body：承载本步骤的计算结果供后续使用
      z.object({ // 业务步骤：推进当前流程的下一项处理
        kind: z.enum(['refund_only', 'return_refund', 'repair']), // 售后类型：仅退款 / 退货退款 / 维修
        reason: z.string().trim().min(1).max(120), // 申请原因：前端下拉选项
        detail: z.string().trim().max(300).optional(), // 问题说明
        evidence: z.string().trim().max(300).optional(), // 凭证说明文字（不传文件，只留文字描述）
      }), // 结束代码块：本层作用域收尾
      req.body, // 读取请求：取得入参、身份或上下文
    ); // 调用结束：参数列表与链式调用收尾
    const order = deps.db.prepare('SELECT status FROM shop_orders WHERE id = ? AND user_id = ?').get(req.params.id, userId) as // 保存 order：承载本步骤的计算结果供后续使用
      | { status: string } // 业务步骤：推进当前流程的下一项处理
      | undefined; // 业务步骤：推进当前流程的下一项处理
    if (!order) throw new AppError('NOT_FOUND', '订单不存在'); // 非本人订单按不存在处理，不泄露他人订单
    if (order.status !== 'paid' && order.status !== 'delivered') throw new AppError('CONFLICT', '仅已支付订单可申请售后', { status: order.status }); // 待支付 / 已退款 / 已取消一律拒绝
    const duplicated = deps.db // 保存 duplicated：承载本步骤的计算结果供后续使用
      .prepare("SELECT id FROM after_sales_requests WHERE order_id = ? AND kind = ? AND status IN ('pending', 'approved')") // 同订单同类型只允许存在一条未结案申请
      .get(req.params.id, body.kind) as { id: string } | undefined; // 查询单行：命中即重复申请
    if (duplicated) throw new AppError('CONFLICT', '同一订单该类型售后已提交，请勿重复申请', { id: duplicated.id }); // 业务拒绝 CONFLICT：以统一错误码终止当前请求
    const reason = [body.reason, body.detail ? `说明：${body.detail}` : '', body.evidence ? `凭证说明：${body.evidence}` : ''] // 既有表只有 reason 一列，说明与凭证文字合并落库
      .filter(Boolean) // 去掉空段
      .join(' · '); // 用分隔符拼接，后台列表可直接阅读
    const id = `as-${randomUUID()}`; // 售后申请主键
    const ts = now(); // 统一时间戳
    deps.db // 业务步骤：推进当前流程的下一项处理
      .prepare('INSERT INTO after_sales_requests (id, order_id, user_id, kind, reason, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, \'pending\', ?, ?)') // 预编译 SQL：初始状态与后台审批状态机对齐
      .run(id, req.params.id, userId, body.kind, reason, ts, ts); // 执行写入：把参数落库并返回影响结果
    res.status(201).json({ id, status: 'pending' }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 我的售后：按用户分页返回，状态可筛；联表带出商品名与订单实付；total 为当前用户同状态口径真实 COUNT(*)。 */
  router.get('/after-sales', (req, res) => { // 路由 GET /after-sales：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 只读当前登录用户自己的申请
    const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim() : ''; // 状态过滤原始值
    if (rawStatus && !AFTER_SALES_STATUSES.includes(rawStatus as (typeof AFTER_SALES_STATUSES)[number])) { // 条件判断：成立时进入该分支
      throw new AppError('VALIDATION_FAILED', '售后状态非法', { param: 'status', allowed: [...AFTER_SALES_STATUSES] }); // 非法枚举 400，不落到 SQL 模糊匹配
    } // 条件分支：枚举校验收尾
    const status = rawStatus || undefined; // 合法状态或 undefined（不过滤）
    const limit = parseLimit(req.query.limit, 50, 100); // 分页条数：沿用既有默认 50，上限 100
    const offset = parseOffset(req.query.offset); // 分页偏移：0 起算
    const where = ['a.user_id = ?']; // 保存 where：承载本步骤的计算结果供后续使用
    const args: unknown[] = [userId]; // 保存 args：承载本步骤的计算结果供后续使用
    if (status) { where.push('a.status = ?'); args.push(status); } // 条件分支：按判断结果选择后续处理路径
    const whereSql = where.join(' AND '); // 列表与计数共用同一 WHERE，保证 total 口径一致
    const total = (deps.db.prepare(`SELECT COUNT(*) AS total FROM after_sales_requests a WHERE ${whereSql}`).get(...args) as { total: number }).total; // 当前用户真实售后条数
    const items = deps.db // 保存 items：承载本步骤的计算结果供后续使用
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT a.id, a.order_id, a.kind, a.reason, a.status, a.admin_note, a.handled_at, a.created_at,
                p.name AS product_name, o.payable_cents
           FROM after_sales_requests a
           JOIN shop_orders o ON o.id = a.order_id
           LEFT JOIN shop_products p ON p.id = o.product_id
          WHERE ${whereSql} ORDER BY a.created_at DESC LIMIT ? OFFSET ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(...args, limit, offset); // 查询多行：读取列表供批量处理
    res.json({ items, total, offset, limit }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 优惠码预校验（不消耗次数）。 */
  router.post('/coupons/validate', (req, res) => { // 路由 POST /coupons/validate：注册入口并绑定鉴权与处理逻辑
    const body = parse(z.object({ code: z.string().min(1).max(40), amount_cents: z.number().int().min(0) }), req.body); // 保存 body：承载本步骤的计算结果供后续使用
    const result = couponDiscount(deps, body.code, body.amount_cents); // 保存 result：承载本步骤的计算结果供后续使用
    res.json({ valid: true, discount_cents: result.discount }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 推广中心：邀请码、已邀请人数与累计佣金。 */
  router.get('/referral', (req, res) => { // 路由 GET /referral：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    let code = deps.db.prepare('SELECT code FROM referral_codes WHERE user_id = ?').get(userId) as { code: string } | undefined; // 保存 code：承载本步骤的计算结果供后续使用
    if (!code) { // 条件分支：仅在满足业务前置条件时继续
      const generated = `MIM${userId.replace(/[^a-zA-Z0-9]/g, '').slice(-6).toUpperCase()}`; // 保存 generated：承载本步骤的计算结果供后续使用
      deps.db.prepare('INSERT OR IGNORE INTO referral_codes (user_id, code, created_at) VALUES (?, ?, ?)').run(userId, generated, now()); // 预编译 SQL：固定语句结构后绑定参数执行
      code = { code: generated }; // 赋值：更新当前作用域中的状态
    } // 结束条件分支：本层作用域收尾
    const invited = deps.db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(commission_cents), 0) AS commission FROM referrals WHERE inviter_id = ?').get(userId); // 保存 invited：承载本步骤的计算结果供后续使用
    res.json({ code: code.code, invited, commission_cents: (invited as { commission: number }).commission }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束代码块：本层作用域收尾

  /** 绑定邀请码：仅新用户、仅一次、不能绑自己。 */
  router.post('/referral/bind', (req, res) => { // 路由 POST /referral/bind：注册入口并绑定鉴权与处理逻辑
    const userId = req.user!.id; // 保存 userId：承载本步骤的计算结果供后续使用
    const body = parse(z.object({ code: z.string().min(4).max(40) }), req.body); // 保存 body：承载本步骤的计算结果供后续使用
    if (deps.db.prepare('SELECT 1 AS ok FROM referrals WHERE invitee_id = ?').get(userId)) throw new AppError('CONFLICT', '已绑定过邀请码'); // 业务拒绝 CONFLICT：以统一错误码终止当前请求
    const inviter = deps.db.prepare('SELECT user_id FROM referral_codes WHERE code = ?').get(body.code.toUpperCase()) as { user_id: string } | undefined; // 保存 inviter：承载本步骤的计算结果供后续使用
    if (!inviter) throw new AppError('NOT_FOUND', '邀请码不存在'); // 业务拒绝 NOT_FOUND：以统一错误码终止当前请求
    if (inviter.user_id === userId) throw new AppError('VALIDATION_FAILED', '不能绑定自己的邀请码'); // 业务拒绝 VALIDATION_FAILED：以统一错误码终止当前请求
    deps.db // 业务步骤：推进当前流程的下一项处理
      .prepare("INSERT INTO referrals (id, inviter_id, invitee_id, code, status, created_at) VALUES (?, ?, ?, ?, 'bound', ?)") // 预编译 SQL：固定语句结构后绑定参数执行
      .run(`ref-${randomUUID()}`, inviter.user_id, userId, body.code.toUpperCase(), now()); // 执行写入：把参数落库并返回影响结果
    res.json({ ok: true }); // 输出响应：把处理结果写回 HTTP 客户端
  }); // 结束函数体：本层作用域收尾

  /** 图库 / 视频列表：复用帖子媒体表按用户视角聚合；锁定项保留标题与元数据，但不下发任何地址。 */
  router.get('/community/gallery/items', async (req, res) => { // 路由 GET /community/gallery/items
    const userId = req.user?.id ?? ''; // 匿名可读：无会话时个人化字段回落
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : ''; // 关键词：标题 / 摘要 / 正文 / 作者
    const kindRaw = typeof req.query.kind === 'string' ? req.query.kind : ''; // 媒体类型
    const kind = kindRaw === 'image' || kindRaw === 'video' ? kindRaw : ''; // 非法值按全部处理
    const authorId = typeof req.query.author_id === 'string' ? req.query.author_id : ''; // 按作者聚合筛选
    const threadId = typeof req.query.thread_id === 'string' ? req.query.thread_id : ''; // 按帖聚合筛选
    const boardSlug = typeof req.query.board_slug === 'string' ? req.query.board_slug.trim() : ''; // 按板块筛选
    const dateFrom = galleryDateBound(req.query.from, 'start'); // 上传时间下界
    const dateTo = galleryDateBound(req.query.to, 'end'); // 上传时间上界
    const favoritedOnly = ['1', 'true', 'yes'].includes(String(req.query.favorited ?? '')); // 只看我的收藏
    const sort = ['latest', 'oldest', 'favorites'].includes(String(req.query.sort)) ? String(req.query.sort) : 'latest'; // 排序
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '24'), 10) || 24, 1), 60); // 单页上限 60
    const offset = Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0); // 偏移
    const level = vipLevel(deps, userId); // 当前 VIP 等级：与帖子解锁同源
    const where: string[] = ["t.status = 'published'", "b.status = 'active'"]; // 只暴露已发布帖子与正常板块
    const args: unknown[] = []; // 与 where 同步的参数
    if (kind) { where.push('m.kind = ?'); args.push(kind); } // 类型筛选
    if (authorId) { where.push('t.author_id = ?'); args.push(authorId); } // 作者筛选
    if (threadId) { where.push('m.thread_id = ?'); args.push(threadId); } // 帖子筛选
    if (boardSlug) { where.push('b.slug = ?'); args.push(boardSlug); } // 板块筛选
    if (dateFrom) { where.push('m.created_at >= ?'); args.push(dateFrom); } // 时间下界
    if (dateTo) { where.push('m.created_at <= ?'); args.push(dateTo); } // 时间上界
    if (q) { where.push('(t.title LIKE ? OR t.summary LIKE ? OR t.body LIKE ? OR u.display_name LIKE ?)'); args.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); } // 关键词：正文与作者都参与命中
    if (favoritedOnly) { where.push('EXISTS (SELECT 1 FROM gallery_favorites gf WHERE gf.media_id = m.id AND gf.user_id = ?)'); args.push(userId); } // 我的收藏
    const order = // 排序：默认最新
      sort === 'oldest' // 升序
        ? 'm.created_at ASC' // 最早优先
        : sort === 'favorites' // 收藏最多
          ? '(SELECT COUNT(*) FROM gallery_favorites gf2 WHERE gf2.media_id = m.id) DESC, m.created_at DESC' // 收藏数优先
          : 'm.created_at DESC'; // 最新优先
    const from = // 复用同一张媒体表，不新建图库表
      `FROM community_thread_media m
       JOIN community_threads t ON t.id = m.thread_id
       JOIN community_boards b ON b.id = t.board_id
       LEFT JOIN users u ON u.id = t.author_id`;
    const total = (deps.db.prepare(`SELECT COUNT(*) AS n ${from} WHERE ${where.join(' AND ')}`).get(...args) as { n: number }).n; // 真分页总数
    const rows = deps.db // 媒体 + 帖子 + 板块 + 个人准入事实一次取回
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT m.id, m.thread_id, m.kind, m.url, m.poster_url, m.storage_key, m.poster_key,
                m.mime, m.size_bytes, m.duration_seconds, m.width, m.height, m.sort_order, m.created_at,
                t.title AS thread_title, t.summary AS thread_summary, t.price_cents, t.author_id,
                b.slug AS board_slug, b.name AS board_name, b.price_cents AS board_price_cents, b.visibility AS board_visibility,
                u.display_name AS author_name,
                (SELECT COUNT(*) FROM community_purchases p WHERE p.thread_id = t.id AND p.user_id = ?) AS purchased,
                (SELECT COUNT(*) FROM community_board_memberships bm WHERE bm.board_id = b.id AND bm.user_id = ?) AS board_joined,
                (SELECT COUNT(*) FROM community_board_follows bf WHERE bf.board_id = b.id AND bf.user_id = ?) AS board_followed,
                (SELECT COUNT(*) FROM gallery_favorites gf WHERE gf.media_id = m.id AND gf.user_id = ?) AS favorited,
                (SELECT COUNT(*) FROM gallery_favorites gf WHERE gf.media_id = m.id) AS favorite_count
         ${from}
         WHERE ${where.join(' AND ')}
         ORDER BY ${order}
         LIMIT ? OFFSET ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(userId, userId, userId, userId, ...args, limit, offset) as Array<GalleryMediaRow>; // 查询多行：读取列表供批量处理
    const items = await Promise.all(rows.map(async (row) => { // 逐个签名：锁帖隐藏地址
      const visible = mediaAccess(row, userId, level); // 与详情 / 附件同口径
      return { // 输出结构：前端无需感知对象键
        id: row.id, // 媒体主键
        thread_id: row.thread_id, // 原帖：用于跳转
        kind: row.kind, // 图片 / 视频
        mime: row.mime, // MIME
        size_bytes: row.size_bytes, // 体积
        duration_seconds: row.duration_seconds, // 视频时长
        width: row.width, // 宽度
        height: row.height, // 高度
        created_at: row.created_at, // 上传时间
        thread_title: row.thread_title, // 原帖标题
        thread_summary: row.thread_summary, // 原帖摘要
        author_id: row.author_id, // 作者
        author_name: row.author_name ?? '', // 作者名
        board_slug: row.board_slug, // 板块 slug
        board_name: row.board_name, // 板块名
        locked: !visible, // 是否被付费墙拦住
        url: visible ? (row.storage_key ? await signObjectRef(deps, req, row.storage_key) : row.url) : '', // 可见才签发
        poster_url: visible ? (row.poster_key ? await signObjectRef(deps, req, row.poster_key) : (row.poster_url ?? '')) : '', // 封面同理
        favorited: row.favorited > 0, // 我是否已收藏
        favorite_count: row.favorite_count, // 收藏总数
      }; // 结构结束
    })); // 结束映射
    res.json({ items, total, offset, limit, sort, vip_level: level }); // 输出响应
  }); // 结束图库列表

  /** 图库聚合：按帖 / 按作者分组，只聚合当前用户可见的媒体。 */
  router.get('/community/gallery/collections', async (req, res) => { // 路由 GET /community/gallery/collections
    const userId = req.user?.id ?? ''; // 匿名可读
    const group = req.query.group === 'author' ? 'author' : 'thread'; // 分组维度
    const kindRaw = typeof req.query.kind === 'string' ? req.query.kind : ''; // 媒体类型
    const kind = kindRaw === 'image' || kindRaw === 'video' ? kindRaw : ''; // 非法值按全部处理
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : ''; // 关键词
    const authorId = typeof req.query.author_id === 'string' ? req.query.author_id : ''; // 作者聚合入口：只取该作者的内容
    const boardSlug = typeof req.query.board_slug === 'string' ? req.query.board_slug.trim() : ''; // 按板块筛选
    const dateFrom = galleryDateBound(req.query.from, 'start'); // 上传时间下界
    const dateTo = galleryDateBound(req.query.to, 'end'); // 上传时间上界
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '24'), 10) || 24, 1), 60); // 单页上限 60
    const offset = Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0); // 偏移
    const level = vipLevel(deps, userId); // VIP 等级
    const where: string[] = ["t.status = 'published'", "b.status = 'active'"]; // 只聚合公开内容
    const args: unknown[] = []; // 与 where 同步的参数
    if (kind) { where.push('m.kind = ?'); args.push(kind); } // 类型筛选
    if (authorId) { where.push('t.author_id = ?'); args.push(authorId); } // 作者筛选
    if (boardSlug) { where.push('b.slug = ?'); args.push(boardSlug); } // 板块筛选
    if (dateFrom) { where.push('m.created_at >= ?'); args.push(dateFrom); } // 时间下界
    if (dateTo) { where.push('m.created_at <= ?'); args.push(dateTo); } // 时间上界
    if (q) { where.push('(t.title LIKE ? OR t.summary LIKE ? OR u.display_name LIKE ?)'); args.push(`%${q}%`, `%${q}%`, `%${q}%`); } // 关键词
    const rows = deps.db // 聚合前先取回准入事实：分组按用户可见性过滤
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT m.id, m.thread_id, m.kind, m.url, m.poster_url, m.storage_key, m.poster_key, m.created_at,
                t.title AS thread_title, t.price_cents, t.author_id,
                b.price_cents AS board_price_cents, b.visibility AS board_visibility,
                u.display_name AS author_name,
                (SELECT COUNT(*) FROM community_purchases p WHERE p.thread_id = t.id AND p.user_id = ?) AS purchased,
                (SELECT COUNT(*) FROM community_board_memberships bm WHERE bm.board_id = b.id AND bm.user_id = ?) AS board_joined,
                (SELECT COUNT(*) FROM community_board_follows bf WHERE bf.board_id = b.id AND bf.user_id = ?) AS board_followed
         FROM community_thread_media m
         JOIN community_threads t ON t.id = m.thread_id
         JOIN community_boards b ON b.id = t.board_id
         LEFT JOIN users u ON u.id = t.author_id
         WHERE ${where.join(' AND ')}
         ORDER BY m.created_at DESC
         LIMIT 2000`,
      ) // 调用结束：参数列表与链式调用收尾
      .all(userId, userId, userId, ...args) as Array<GalleryCollectionRow>; // 聚合上限 2000 条原始媒体
    const groups = new Map<string, { key: string; label: string; thread_id: string; author_id: string | null; author_name: string; count: number; cover: GalleryCollectionRow; created_at: string }>(); // 分组累加器
    for (const row of rows) { // 逐条累加
      if (!mediaAccess({ ...row, purchased: row.purchased, board_joined: row.board_joined, board_followed: row.board_followed }, userId, level)) continue; // 不可见媒体不参与聚合
      const key = group === 'author' ? (row.author_id ?? '') : row.thread_id; // 分组键
      const existing = groups.get(key); // 已有分组
      if (existing) { existing.count += 1; continue; } // 计数累加
      groups.set(key, { // 首次出现：以最新媒体作为封面
        key, // 分组键
        label: group === 'author' ? (row.author_name ?? '未知作者') : row.thread_title, // 展示名
        thread_id: row.thread_id, // 原帖
        author_id: row.author_id, // 作者
        author_name: row.author_name ?? '', // 作者名
        count: 1, // 媒体数
        cover: row, // 封面媒体
        created_at: row.created_at, // 最新时间
      }); // 写入分组
    } // 结束循环
    const all = [...groups.values()]; // 全部分组
    const page = all.slice(offset, offset + limit); // 内存分页：分组后再切页
    const collections = await Promise.all(page.map(async (item) => ({ // 逐个签发封面
      key: item.key, // 分组键
      label: item.label, // 展示名
      thread_id: item.thread_id, // 原帖
      author_id: item.author_id, // 作者
      author_name: item.author_name, // 作者名
      count: item.count, // 媒体数
      created_at: item.created_at, // 最新时间
      cover_url: item.cover.poster_key // 封面对象键
        ? await signObjectRef(deps, req, item.cover.poster_key) // 优先封面
        : item.cover.storage_key // 媒体对象键
          ? await signObjectRef(deps, req, item.cover.storage_key) // 其次媒体本体
          : (item.cover.poster_url || item.cover.url), // 直链原样返回
    }))); // 结束映射
    res.json({ collections, total: all.length, offset, limit, group }); // 输出响应
  }); // 结束图库聚合

  /** 收藏媒体：锁定的付费媒体不可收藏，避免把付费墙内容加进个人图库。 */
  router.post('/community/gallery/items/:mediaId/favorite', (req, res) => { // 路由 POST /community/gallery/items/:mediaId/favorite
    const userId = req.user!.id; // 收藏人
    const row = deps.db // 取媒体与帖子准入事实
      .prepare( // 预编译 SQL：固定语句结构后绑定参数执行
        `SELECT m.id, t.price_cents, t.author_id, t.status,
                b.id AS board_id, b.price_cents AS board_price_cents, b.visibility AS board_visibility, b.status AS board_status,
                (SELECT COUNT(*) FROM community_purchases p WHERE p.thread_id = t.id AND p.user_id = ?) AS purchased,
                (SELECT COUNT(*) FROM community_board_memberships bm WHERE bm.board_id = b.id AND bm.user_id = ?) AS board_joined,
                (SELECT COUNT(*) FROM community_board_follows bf WHERE bf.board_id = b.id AND bf.user_id = ?) AS board_followed
           FROM community_thread_media m
           JOIN community_threads t ON t.id = m.thread_id
           JOIN community_boards b ON b.id = t.board_id
          WHERE m.id = ?`,
      ) // 调用结束：参数列表与链式调用收尾
      .get(userId, userId, userId, req.params.mediaId) as
      | (GalleryFavoriteRow & { status: string; board_status: string }) // 命中行
      | undefined; // 未命中
    if (!row || row.status !== 'published' || row.board_status !== 'active') throw new AppError('NOT_FOUND', '媒体不存在'); // 已删 / 待审内容不可收藏
    if (!mediaAccess(row, userId, vipLevel(deps, userId))) throw new AppError('FORBIDDEN', '未解锁的媒体不能收藏'); // 与阅读同一道付费墙
    deps.db.prepare('INSERT OR IGNORE INTO gallery_favorites (user_id, media_id, created_at) VALUES (?, ?, ?)').run(userId, row.id, now()); // 幂等收藏
    res.json({ ok: true, favorited: true }); // 输出响应
  }); // 结束收藏

  /** 取消收藏：只删自己的记录，天然幂等。 */
  router.delete('/community/gallery/items/:mediaId/favorite', (req, res) => { // 路由 DELETE /community/gallery/items/:mediaId/favorite
    const userId = req.user!.id; // 当前用户
    deps.db.prepare('DELETE FROM gallery_favorites WHERE user_id = ? AND media_id = ?').run(userId, req.params.mediaId); // 只删本人收藏
    res.json({ ok: true, favorited: false }); // 输出响应
  }); // 结束取消收藏

  return router; // 返回结果：把本步骤产物交给调用方
} // 结束代码块：本层作用域收尾
