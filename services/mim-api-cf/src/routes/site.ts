/**
 * 站点域公开只读（Cloudflare 版）。
 *
 * 由 Node 版 `routes/appearance.ts`、`routes/site-options.ts`、`routes/security.ts` 中的匿名 GET 接口移植：
 *   - GET /site/config      站点公开元数据（首页指向 / 主题 / 站点信息 / 语言 / 积分抵扣口径）
 *   - GET /site/options     站点选项公开字段（注册表白名单裁剪，smtp_* 等邮件分组不外泄）
 *   - GET /appearance       外观总览：已落库设置 + 各页启用区块计数
 *   - GET /pages/:page       页面启用区块列表（未知页返回空区块，语义与 Node 版一致）
 *   - GET /security/status 验证码 / 审核接入状态披露，登录页据此决定是否渲染验证码
 *
 * 本阶段只做匿名只读；写接口（/appearance/settings、/pages/* blocks、/admin/site-options/*）属后续阶段，未实现。
 */

import { Hono } from 'hono'; // 轻量路由
import type { Context } from 'hono'; // 上下文类型
import { AppError } from '@mim/core-domain'; // 业务异常
import { many, one, type Db } from '../db.js'; // D1 异步数据访问助手
import { mergeOptionValues, pickPublicOptions, type OptionValues } from '../options/registry.js'; // 站点选项注册表与公开裁剪
import {
  auditConfigured, // 审核凭证是否接入
  auditFallback, // 审核降级策略
  captchaMode, // 验证码全局模式
  captchaProvidersConfigured, // 第三方验证码凭证齐备度
  REPORT_SCENES, // 状态披露用全场景清单
  sceneCaptchaRequired, // 场景是否强制验证码
} from '../security.js'; // 安全配置纯函数
import type { AppEnv } from '../types.js'; // 上下文类型

export const siteRouter = new Hono<AppEnv>();

/** 存储键：全站选项在 site_settings 表里的唯一行键 */
const OPTION_KEY = 'options';

/** 把 Worker Bindings 归一化成纯字符串环境记录，供安全 / 积分配置纯函数读取 */
function envRecord(c: Context<AppEnv>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}; // 结果容器
  for (const [key, value] of Object.entries(c.env)) out[key] = value === undefined ? undefined : String(value); // 非字符串归一为字符串
  return out; // 返回环境记录
}

/** 解析区块配置；脏 JSON 回落空对象，避免单行坏数据把公开读取打成 500。 */
function parseConfig(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw); // 解析区块配置 JSON
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}; // 仅接受对象形态
  } catch {
    return {}; // 解析失败按空配置处理
  }
}

/** 读单个 JSON 设置；缺失或脏数据时返回兜底空对象，供公开启动接口使用。 */
async function readSetting(db: Db, key: string): Promise<Record<string, unknown>> {
  const row = await one<{ value: string }>(db, 'SELECT value FROM site_settings WHERE key = ?', [key]); // 取单行
  if (!row) return {}; // 未配置返回空对象
  try {
    const parsed: unknown = JSON.parse(row.value); // 解析 JSON
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}; // 仅接受对象
  } catch {
    return {}; // 脏数据回落空对象，避免配置坏掉时公开接口 500
  }
}

/** 读取已存储的选项原始对象；缺失或脏数据按空对象处理，后续由注册表补默认 */
async function readStored(db: Db): Promise<Record<string, unknown>> {
  const row = await one<{ value: string }>(db, 'SELECT value FROM site_settings WHERE key = ?', [OPTION_KEY]); // 取选项行
  if (!row) return {}; // 未配置：返回空对象
  try {
    const parsed: unknown = JSON.parse(row.value); // 解析 JSON
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}; // 仅接受对象
  } catch {
    return {}; // 脏数据回落空对象，避免公开接口 500
  }
}

/** 读取整数环境变量：非法 / 越界回落默认值，口径与 Node 版 commerce/config.ts 一致 */
function readInt(env: Record<string, string | undefined>, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key]?.trim(); // 去空白，容忍复制粘贴带入的空格
  if (!raw) return fallback; // 未配置回落默认
  const parsed = Number.parseInt(raw, 10); // 十进制整数解析
  if (Number.isNaN(parsed)) return fallback; // 非法形态回落默认，不抛错阻断启动
  return Math.min(max, Math.max(min, parsed)); // 夹到合法区间
}

/** 积分抵扣配置：默认开启；100 积分 = 1 元；单笔最多抵扣应付金额的 30%（口径同 Node 版 readPointsConfig） */
function readPointsConfig(env: Record<string, string | undefined>): { enabled: boolean; pointsPerYuan: number; maxRatioPercent: number } {
  const enabled = String(env.MIM_POINTS_DEDUCTION_ENABLED ?? '1').trim() !== '0'; // 显式 0 才关闭，其余取值视为开启
  const pointsPerYuan = readInt(env, 'MIM_POINTS_PER_YUAN', 100, 1, 1_000_000); // 兑换比例必须为正整数
  const maxRatioPercent = readInt(env, 'MIM_POINTS_MAX_RATIO_PERCENT', 30, 0, 100); // 抵扣比例 0–100，0 表示不可用积分
  return { enabled, pointsPerYuan, maxRatioPercent }; // 返回积分抵扣配置
}

/** 单个布尔开关：注册表默认值为 true 的开关在未配置时视为开启（口径同 Node 版 optionFlag） */
function optionFlag(values: OptionValues, key: string): boolean {
  const value = values[key]; // 取合并默认后的值
  return typeof value === 'boolean' ? value : true; // 缺省按开启处理，避免误伤现网
}

/** 公开站点启动配置：免登录即可读首页指向、主题、语言与积分抵扣口径，供前端根路径重定向与公共页面渲染。 */
siteRouter.get('/site/config', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const env = envRecord(c); // 归一化环境记录
  const home = await readSetting(db, 'home'); // 首页指向配置
  const view = typeof home.view === 'string' && ['store', 'community'].includes(home.view) ? home.view : 'community'; // 非法取值回落 community
  const points = readPointsConfig(env); // 积分抵扣总开关 / 兑换比例 / 单笔上限
  const optionValues = mergeOptionValues(await readStored(db)); // 完整选项取值
  const pointsEnabled = points.enabled && optionFlag(optionValues, 'points_deduction_switch'); // 后台总开关与后端配置同时为真才展示与计算
  return c.json({
    home_view: view, // 首页视图
    theme: await readSetting(db, 'theme'), // 主题设置
    site: await readSetting(db, 'site'), // 站点信息
    locales: await readSetting(db, 'locales'), // 语言设置
    points_deduction: { enabled: pointsEnabled, points_per_yuan: points.pointsPerYuan, max_ratio_percent: points.maxRatioPercent }, // 积分抵扣口径
  });
});

/** 公开只读：免登录返回公开字段，前端用于设置标题、图标、布局与悬浮层；邮件分组 smtp_* 不进白名单 */
siteRouter.get('/site/options', async (c) => {
  const values = mergeOptionValues(await readStored(c.env.MIM_DB)); // 完整取值（存储值 + 默认值）
  return c.json({ values: pickPublicOptions(values) }); // 只回公开字段
});

/** 外观总览：已落库的站点设置与各页启用区块计数。公开只读，形状与 Node 版 GET /appearance 一致。 */
siteRouter.get('/appearance', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const rows = await many<{ key: string; value: string; updated_at: string }>(db, 'SELECT key, value, updated_at FROM site_settings'); // 全量设置行
  const settings: Record<string, unknown> = {}; // 解析后的设置容器
  for (const row of rows) {
    try {
      settings[row.key] = JSON.parse(row.value) as unknown; // 解析 JSON
    } catch {
      settings[row.key] = row.value; // 历史脏数据按字符串返回，避免整页 500
    }
  }
  const pages = await many<{ page: string; blocks: number }>(
    db,
    'SELECT page, COUNT(*) AS blocks FROM page_blocks WHERE enabled = 1 GROUP BY page ORDER BY page', // 各页启用区块计数
  );
  return c.json({ settings, pages }); // 设置 + 页面区块计数
});

/** 页面区块：按 page 返回启用区块，公开只读，供前台渲染器匿名消费；未知 page 同样返回空区块列表。 */
siteRouter.get('/pages/:page', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const page = c.req.param('page'); // 页面标识
  const blocks = await many<Record<string, unknown> & { config_json: string }>(
    db,
    'SELECT id, page, kind, sort_order, config_json, updated_at FROM page_blocks WHERE page = ? AND enabled = 1 ORDER BY sort_order ASC', // 只取启用区块，按序排列
    [page],
  );
  return c.json({
    page, // 回显页面标识
    blocks: blocks.map((block) => ({ ...block, config: parseConfig(block.config_json) })), // 配置解析失败回落空对象
  });
});

/** 公开能力状态：前端据此决定是否展示验证码与审核提示；如实回显当前模式 / 凭证齐备度 / 审核降级策略。 */
siteRouter.get('/security/status', (c) => {
  const env = envRecord(c); // 归一化环境记录
  const mode = captchaMode(env); // 验证码全局模式
  const requiredScenes = REPORT_SCENES.filter((scene) => sceneCaptchaRequired(env, scene)); // 命中强制验证码的场景
  const providers = captchaProvidersConfigured(env); // 第三方验证码凭证齐备度
  const auditEnabled = auditConfigured(env); // 内容审核是否接入
  return c.json({
    captcha_required: requiredScenes.length > 0, // 兼容旧字段：任一强制场景即视为需要验证码
    content_audit: auditEnabled, // 审核是否接入
    captcha: {
      mode, // 当前模式
      required_scenes: requiredScenes, // 强制场景清单
      providers: { image: true, slider: true, tencent: providers.tencent, geetest4: providers.geetest4 }, // 自托管通道恒可用，第三方按凭证齐备度披露
    },
    audit: { enabled: auditEnabled, provider: auditEnabled ? 'baidu' : 'none', fallback: auditFallback(env) }, // 审核接入情况与降级策略
  });
});

/**
 * 站点素材公开只读（边缘运行时限制）：
 * Worker / Pages Functions 无本地文件系统，不能像 Node 版那样从磁盘目录 sendFile 站点素材。
 * 当前一律 404 NOT_FOUND 并说明；后续接入 R2（或其它对象存储绑定）后，按文件名白名单从对象存储回发，
 * 路由形状与长缓存口径对齐 Node 版 `/site/assets/:file`。
 */
siteRouter.get('/site/assets/:file', () => {
  throw new AppError('NOT_FOUND', '站点素材在边缘运行时暂不可用：无本地文件系统，后续接入对象存储后开放');
});
