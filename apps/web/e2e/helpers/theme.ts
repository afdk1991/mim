// 主题链路端到端断言辅助：读取 <html data-theme>、令牌解析值与关键元素计算色，
// 提供 WCAG 对比度计算。与 apps/web/src/appearance.ts 的本地存储键保持一致。
// 注意：Chromium 计算色会把 color-mix 序列化为 oklab() / color(srgb ...)，
// 解析器需覆盖这些格式，不能只认 rgb() 逗号写法。
import type { Page } from '@playwright/test';

/** 访客明暗偏好本地存储键（同 appearance.ts MODE_KEY） */
export const THEME_MODE_KEY = 'mim.theme.mode';

/** 页面主题快照：令牌引用值与关键元素解析后的计算色（原始 CSS 字符串） */
export interface ThemeSnapshot {
  mode: string | null; // 当前生效明暗：dark / light
  rootPrimary: string; // 根上的 --primary 令牌解析值
  rootSurface: string; // 根上的 --surface 令牌引用
  primaryBtnBg: string | null; // 主行动按钮计算底色（渐变按钮为透明）
  primaryBtnImage: string | null; // 主行动按钮背景图（渐变落在 background-image）
  primaryBtnColor: string | null; // 主行动按钮文字色
  entryCardBg: string | null; // 入口卡片计算表面色
  bodyColor: string; // body 继承色（colorful 遗留 --cz-ink 钉值，仅取证用）
  cardText: string | null; // 入口卡片内说明文字计算色（卡片表面上的阅读文字）
  bodyBg: string; // body 页面底色
  linkColor: string | null; // 主区首个链接计算色（无链接时为 null）
}

/** 读取当前页面主题快照：在浏览器上下文内取计算样式 */
export async function readThemeSnapshot(page: Page): Promise<ThemeSnapshot> {
  // 在浏览器上下文内一次性取齐主题相关计算样式，避免多次跨进程往返
  return page.evaluate(() => {
    // 根元素计算样式：读取 --primary / --surface 令牌的解析引用值
    const root = getComputedStyle(document.documentElement);
    // 主行动按钮：纯色落在 backgroundColor、渐变落在 backgroundImage，两者都取样
    const btn = document.querySelector<HTMLElement>('.btn.primary');
    // 首页入口卡片：作为卡片表面色的取样对象
    const card = document.querySelector<HTMLElement>('.home-entry');
    // 主区首个链接：用于链接色取证
    const link = document.querySelector<HTMLElement>('main.main a, main a');
    // 入口卡片本身：取其内部说明文字，与卡片表面配对做对比度计算
    const entry = document.querySelector<HTMLElement>('.home-entry');
    // 卡片内文字节点：标题或说明段落，优先取说明段
    const entryText = entry?.querySelector<HTMLElement>('.home-entry-desc, .home-entry-title');
    // 汇总快照：缺元素时对应字段为 null，不抛错
    return {
      // 生效明暗：data-theme 缺省按 light 计
      mode: document.documentElement.dataset.theme ?? 'light',
      // 根上 --primary 令牌解析值
      rootPrimary: root.getPropertyValue('--primary').trim(),
      // 根上 --surface 令牌解析引用
      rootSurface: root.getPropertyValue('--surface').trim(),
      // 主按钮计算底色（渐变按钮此处为透明）
      primaryBtnBg: btn ? getComputedStyle(btn).backgroundColor : null,
      // 主按钮背景图（渐变落在此属性）
      primaryBtnImage: btn ? getComputedStyle(btn).backgroundImage : null,
      // 主按钮文字色
      primaryBtnColor: btn ? getComputedStyle(btn).color : null,
      // 入口卡片计算表面色
      entryCardBg: card ? getComputedStyle(card).backgroundColor : null,
      // body 继承文字色（colorful 遗留钉值，仅取证参考）
      bodyColor: getComputedStyle(document.body).color,
      // 卡片内说明文字计算色
      cardText: entryText ? getComputedStyle(entryText).color : null,
      // body 页面底色
      bodyBg: getComputedStyle(document.body).backgroundColor,
      // 主区首个链接计算色
      linkColor: link ? getComputedStyle(link).color : null,
    };
  });
}

type RGB = [number, number, number];

/** 解析 #rgb / #rrggbb */
function parseHex(css: string): RGB | null {
  // 匹配 3 位或 6 位十六进制颜色串
  const m = css.trim().match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);
  // 不匹配则交还下一个解析器尝试
  if (!m) return null;
  // 截取数字段
  const h = m[1];
  // 3 位简写按位翻倍为 6 位，6 位原样保留
  const full = h.length === 3 ? h.split('').map((ch) => ch + ch).join('') : h;
  // 十六进制整体转整数
  const num = parseInt(full, 16);
  // 按位拆出 R / G / B 三通道（0-255）
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

/** 解析 rgb() / rgba()（逗号或空格分隔） */
function parseRgb(css: string): RGB | null {
  // 匹配 rgb() / rgba()，通道按逗号或空格分隔
  const m = css.trim().match(/^rgba?\(\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)/);
  // 不匹配交还后续解析器
  if (!m) return null;
  // 三通道字符串转数值
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** 解析 color(srgb R G B [/ A])，通道为 0-1 浮点 */
function parseColorSrgb(css: string): RGB | null {
  // 匹配 color(srgb R G B)，通道为 0-1 浮点
  const m = css.trim().match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
  // 不匹配交还后续解析器
  if (!m) return null;
  // 0-1 浮点放大到 0-255 通道
  return [Number(m[1]) * 255, Number(m[2]) * 255, Number(m[3]) * 255];
}

/** 单通道线性 RGB → sRGB gamma 压缩并夹取 0-255 */
function gammaEncode(linear: number): number {
  // 先把线性值夹取到 0-1 区间
  const clipped = Math.min(1, Math.max(0, linear));
  // 分段 gamma 压缩：低段线性、高段 sRGB 幂函数
  const srgb = clipped <= 0.0031308 ? 12.92 * clipped : 1.055 * Math.pow(clipped, 1 / 2.4) - 0.055;
  // 再次夹取并量化到 0-255 整数
  return Math.round(Math.min(1, Math.max(0, srgb)) * 255);
}

/** OKLab 笛卡尔坐标 → 线性 sRGB → sRGB 三通道 */
function oklabToRgb(L: number, a: number, b: number): RGB {
  // OKLab 笛卡尔坐标经矩阵变换到 LMS 锥响应空间
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 0.129148556 * b;
  // LMS 分量立方（OKLab 逆变换的幂次步）
  const l = l_ ** 3;
  const m = m_ ** 3;
  const s = s_ ** 3;
  // 再经线性矩阵合成线性 RGB 三通道
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  // 逐通道 gamma 压缩回 sRGB 0-255
  return [gammaEncode(r), gammaEncode(g), gammaEncode(bl)];
}

/** 解析 oklab(L a b [/ A]) */
function parseOklab(css: string): RGB | null {
  // 匹配 oklab(L a b)，支持正负号与小数
  const m = css.trim().match(/^oklab\(\s*([\d.+-]+)\s+([\d.+-]+)\s+([\d.+-]+)/);
  // 不匹配返回 null，交由调用方判空
  if (!m) return null;
  // 数值化后转入 OKLab→RGB 换算
  return oklabToRgb(Number(m[1]), Number(m[2]), Number(m[3]));
}

/** 把 Chromium 各序列化格式统一转成 0-255 RGB；无法解析返回 null */
export function toRgb(css: string): RGB | null {
  // 空串直接返回 null，不进入解析链
  if (!css) return null;
  // 按 hex → rgb → color(srgb) → oklab 顺序回退，首个命中即返回
  return parseHex(css) ?? parseRgb(css) ?? parseColorSrgb(css) ?? parseOklab(css);
}

/** 单个 sRGB 通道转线性亮度 */
function channelLinear(channel: number): number {
  // 0-255 通道归一到 0-1
  const s = channel / 255;
  // 分段去 gamma：低段线性除回、高段做 2.4 次幂
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** WCAG 相对亮度 */
function relativeLuminance([r, g, b]: RGB): number {
  // 按 WCAG 视见系数加权三通道线性亮度
  return 0.2126 * channelLinear(r) + 0.7152 * channelLinear(g) + 0.0722 * channelLinear(b);
}

/**
 * 计算两个 CSS 颜色的 WCAG 对比度比值（1-21）；任一颜色无法解析返回 null。
 * 文本口径：正文 / 链接 ≥ 4.5:1（AA）。
 */
export function contrastRatio(a: string, b: string): number | null {
  // 两个颜色分别解析为 RGB；任一失败返回 null
  const ra = toRgb(a);
  const rb = toRgb(b);
  if (!ra || !rb) return null; // 条件判断：成立时进入该分支
  // 计算各自相对亮度
  const la = relativeLuminance(ra);
  const lb = relativeLuminance(rb);
  // 取亮 / 暗两端，比值分子用亮度高者
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  // WCAG 对比度公式：(L1+0.05)/(L2+0.05)
  return (hi + 0.05) / (lo + 0.05);
}
