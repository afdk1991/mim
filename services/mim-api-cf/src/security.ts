/**
 * 安全配置纯函数（Cloudflare 版）。
 *
 * 从 Node 版 `services/mim-api/src/security.ts` 移植 /security/status 披露链路所需的环境变量判定：
 * 验证码模式 / 场景强制 / 第三方凭证齐备度 / 内容审核接入与降级策略。
 * 与 Node 版的差别：本文件只保留无副作用的纯函数，验证码签发、一次性消费、频控与审核适配器
 * 依赖数据库与上游 HTTP 调用，属后续阶段迁入；这里不引入 Node 专属依赖。
 */

/** 验证码模式：off 关闭，image/slider 自托管，tencent/geetest4 第三方 */
export type CaptchaMode = 'off' | 'image' | 'slider' | 'tencent' | 'geetest4';
/** 验证码场景：注册 / 登录 / 举报 / 发帖 */
export type CaptchaScene = 'register' | 'login' | 'report' | 'post';

/** 状态披露用全场景清单，与 Node 版 REPORT_SCENES 一致 */
export const REPORT_SCENES: CaptchaScene[] = ['register', 'login', 'report', 'post'];

/** 合法验证码模式集合 */
const CAPTCHA_MODES: ReadonlySet<string> = new Set(['off', 'image', 'slider', 'tencent', 'geetest4']);

/** 场景 → 场景级环境变量名映射 */
const SCENE_ENV: Record<CaptchaScene, string> = {
  register: 'MIM_CAPTCHA_REGISTER', // 注册场景
  login: 'MIM_CAPTCHA_LOGIN', // 登录场景
  report: 'MIM_CAPTCHA_REPORT', // 举报场景
  post: 'MIM_CAPTCHA_POST', // 发帖场景
};

/** 是否生产环境：NODE_ENV / MIM_APP_ENV 任一为 production 即按生产处理 */
function isProductionEnv(env: Record<string, string | undefined>): boolean {
  const marker = String(env.NODE_ENV ?? env.MIM_APP_ENV ?? '').trim().toLowerCase(); // 兼容 Node 进程环境与 Worker 绑定
  return marker === 'production'; // 严格等于 production 才按生产处理
}

/**
 * 解析全局验证码模式。
 * 未配置或非法取值时：生产环境回落 image（自托管图形验证码，不依赖第三方凭证），非生产回落 off。
 * 生产默认开启，避免「默认关闭」被原样带进线上；显式配置 off 仍视为运维的有意关闭。
 */
export function captchaMode(env: Record<string, string | undefined>): CaptchaMode {
  const raw = String(env.MIM_CAPTCHA_MODE ?? '').trim().toLowerCase(); // 显式配置优先
  if (CAPTCHA_MODES.has(raw)) return raw as CaptchaMode; // 合法取值直接采用
  return isProductionEnv(env) ? 'image' : 'off'; // 生产默认 image，非生产默认 off
}

/**
 * 某场景是否强制验证码：
 *   - 模式 off 一律不强制；
 *   - 旧 MIM_CAPTCHA_REQUIRED=1 全场景强制；
 *   - 场景开关 MIM_CAPTCHA_<SCENE>=1 强制，=0 显式关闭；
 *   - 其余情况生产环境默认强制 register 与 login（登录口令链路必须带验证码）。
 */
export function sceneCaptchaRequired(env: Record<string, string | undefined>, scene: CaptchaScene): boolean {
  if (captchaMode(env) === 'off') return false; // off 模式不校验
  if (String(env.MIM_CAPTCHA_REQUIRED ?? '').trim() === '1') return true; // 旧全场景强制开关
  const sceneSwitch = String(env[SCENE_ENV[scene]] ?? '').trim(); // 读取场景级开关
  if (sceneSwitch === '1') return true; // 显式强制
  if (sceneSwitch === '0') return false; // 显式关闭，保留运维退路
  return isProductionEnv(env) && (scene === 'register' || scene === 'login'); // 生产默认强制注册与登录
}

/** 第三方验证码凭证是否齐备（仅用于状态披露，不泄漏密钥本身） */
export function captchaProvidersConfigured(env: Record<string, string | undefined>): Record<'tencent' | 'geetest4', boolean> {
  return {
    tencent: Boolean(String(env.MIM_TENCENT_CAPTCHA_APP_ID ?? '').trim() && String(env.MIM_TENCENT_CAPTCHA_SECRET_KEY ?? '').trim()), // 腾讯凭据成对齐备
    geetest4: Boolean(String(env.MIM_GEETEST4_CAPTCHA_ID ?? '').trim() && String(env.MIM_GEETEST4_CAPTCHA_KEY ?? '').trim()), // 极验凭据成对齐备
  };
}

/** 审核降级策略：open=服务不可用时放行（宽松），closed=服务不可用时拒绝（严格） */
export type AuditFallback = 'open' | 'closed';

/** 审核降级策略：缺省 closed（严格），与 Node 版同一口径 */
export function auditFallback(env: Record<string, string | undefined>): AuditFallback {
  return String(env.MIM_AUDIT_FALLBACK ?? 'closed').trim().toLowerCase() === 'open' ? 'open' : 'closed'; // 仅 open 视为宽松
}

/** 内容审核凭证是否接入：百度文本审核成对配置即视为已接入 */
export function auditConfigured(env: Record<string, string | undefined>): boolean {
  return Boolean(String(env.MIM_BAIDU_AUDIT_API_KEY ?? '').trim() && String(env.MIM_BAIDU_AUDIT_SECRET_KEY ?? '').trim()); // API Key 与 Secret Key 同时存在
}
