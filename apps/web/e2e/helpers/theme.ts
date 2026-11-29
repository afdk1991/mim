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
  return page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    const btn = document.querySelector<HTMLElement>('.btn.primary');
    const card = document.querySelector<HTMLElement>('.home-entry');
    const link = document.querySelector<HTMLElement>('main.main a, main a');
    const entry = document.querySelector<HTMLElement>('.home-entry');
    const entryText = entry?.querySelector<HTMLElement>('.home-entry-desc, .home-entry-title');
    return {
      mode: document.documentElement.dataset.theme ?? 'light',
      rootPrimary: root.getPropertyValue('--primary').trim(),
      rootSurface: root.getPropertyValue('--surface').trim(),
      primaryBtnBg: btn ? getComputedStyle(btn).backgroundColor : null,
      primaryBtnImage: btn ? getComputedStyle(btn).backgroundImage : null,
      primaryBtnColor: btn ? getComputedStyle(btn).color : null,
      entryCardBg: card ? getComputedStyle(card).backgroundColor : null,
      bodyColor: getComputedStyle(document.body).color,
      cardText: entryText ? getComputedStyle(entryText).color : null,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      linkColor: link ? getComputedStyle(link).color : null,
    };
  });
}

type RGB = [number, number, number];

/** 解析 #rgb / #rrggbb */
function parseHex(css: string): RGB | null {
  const m = css.trim().match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);
  if (!m) return null;
  const h = m[1];
  const full = h.length === 3 ? h.split('').map((ch) => ch + ch).join('') : h;
  const num = parseInt(full, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

/** 解析 rgb() / rgba()（逗号或空格分隔） */
function parseRgb(css: string): RGB | null {
  const m = css.trim().match(/^rgba?\(\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** 解析 color(srgb R G B [/ A])，通道为 0-1 浮点 */
function parseColorSrgb(css: string): RGB | null {
  const m = css.trim().match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
  if (!m) return null;
  return [Number(m[1]) * 255, Number(m[2]) * 255, Number(m[3]) * 255];
}

/** 单通道线性 RGB → sRGB gamma 压缩并夹取 0-255 */
function gammaEncode(linear: number): number {
  const clipped = Math.min(1, Math.max(0, linear));
  const srgb = clipped <= 0.0031308 ? 12.92 * clipped : 1.055 * Math.pow(clipped, 1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, srgb)) * 255);
}

/** OKLab 笛卡尔坐标 → 线性 sRGB → sRGB 三通道 */
function oklabToRgb(L: number, a: number, b: number): RGB {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 0.129148556 * b;
  const l = l_ ** 3;
  const m = m_ ** 3;
  const s = s_ ** 3;
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return [gammaEncode(r), gammaEncode(g), gammaEncode(bl)];
}

/** 解析 oklab(L a b [/ A]) */
function parseOklab(css: string): RGB | null {
  const m = css.trim().match(/^oklab\(\s*([\d.+-]+)\s+([\d.+-]+)\s+([\d.+-]+)/);
  if (!m) return null;
  return oklabToRgb(Number(m[1]), Number(m[2]), Number(m[3]));
}

/** 把 Chromium 各序列化格式统一转成 0-255 RGB；无法解析返回 null */
export function toRgb(css: string): RGB | null {
  if (!css) return null;
  return parseHex(css) ?? parseRgb(css) ?? parseColorSrgb(css) ?? parseOklab(css);
}

/** 单个 sRGB 通道转线性亮度 */
function channelLinear(channel: number): number {
  const s = channel / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** WCAG 相对亮度 */
function relativeLuminance([r, g, b]: RGB): number {
  return 0.2126 * channelLinear(r) + 0.7152 * channelLinear(g) + 0.0722 * channelLinear(b);
}

/**
 * 计算两个 CSS 颜色的 WCAG 对比度比值（1-21）；任一颜色无法解析返回 null。
 * 文本口径：正文 / 链接 ≥ 4.5:1（AA）。
 */
export function contrastRatio(a: string, b: string): number | null {
  const ra = toRgb(a);
  const rb = toRgb(b);
  if (!ra || !rb) return null;
  const la = relativeLuminance(ra);
  const lb = relativeLuminance(rb);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}
