/**
 * 创建圈子表单前端就地校验纯函数（2026-11-29，A 级缺口补齐）。
 *
 * 只产出错误文案或 undefined，不触碰状态与接口；校验口径与后端
 * `services/mim-api/src/routes/circles.ts` 的 `createCircleSchema` 对齐：
 *   - slug：2–40 位，仅小写字母、数字与连字符；
 *   - name：2–40 位；
 *   - intro：最多 300 字；
 *   - category：最多 40 字（可选）。
 * 本模块仅做前端展示校验，最终规则以后端为准。错误文案按 zh-CN / en-US 双语返回。
 */

import type { Locale } from '@mim/i18n'; // 语言类型

/** slug 格式：小写字母 / 数字 / 连字符，2–40 位。 */
const SLUG_RE = /^[a-z0-9-]{2,40}$/;

/**
 * 圈子标识 slug 校验。
 * @param value 用户输入的 slug
 * @param locale 当前语言
 * @returns 校验失败返回就近展示的错误文案；通过返回 undefined
 */
export function validateCircleSlug(value: string, locale: Locale): string | undefined {
  const v = value.trim(); // 去首尾空白后判定
  if (!v) return locale === 'en-US' ? 'Please enter a slug.' : '请填写圈子标识'; // 条件判断：成立时进入该分支
  if (!SLUG_RE.test(v)) { // 格式不合法：长度或字符集不满足
    return locale === 'en-US'
      ? 'Slug: 2–40 lowercase letters, digits or hyphens.'
      : '标识需为 2–40 位小写字母、数字或连字符';
  }
  return undefined; // 通过
} // 标识校验结束

/**
 * 圈子名称校验：2–40 位。
 * @param value 用户输入的名称
 * @param locale 当前语言
 * @returns 校验失败返回错误文案；通过返回 undefined
 */
export function validateCircleName(value: string, locale: Locale): string | undefined {
  const v = value.trim(); // 去首尾空白后判定
  if (!v) return locale === 'en-US' ? 'Please enter a circle name.' : '请填写圈子名称'; // 条件判断：成立时进入该分支
  if (v.length < 2 || v.length > 40) { // 长度越界
    return locale === 'en-US' ? 'Name must be 2–40 characters.' : '名称需为 2–40 个字';
  }
  return undefined; // 通过
} // 名称校验结束

/**
 * 圈子简介校验：可选，最多 300 字。
 * @param value 用户输入的简介
 * @param locale 当前语言
 * @returns 校验失败返回错误文案；通过返回 undefined
 */
export function validateCircleIntro(value: string, locale: Locale): string | undefined {
  if (value.trim().length > 300) { // 超长拦截
    return locale === 'en-US' ? 'Intro must be within 300 characters.' : '简介不能超过 300 字';
  }
  return undefined; // 通过
} // 简介校验结束

/**
 * 圈子分类校验：可选，最多 40 字。
 * @param value 用户输入的分类
 * @param locale 当前语言
 * @returns 校验失败返回错误文案；通过返回 undefined
 */
export function validateCircleCategory(value: string, locale: Locale): string | undefined {
  if (value.trim().length > 40) { // 超长拦截
    return locale === 'en-US' ? 'Category must be within 40 characters.' : '分类不能超过 40 个字';
  }
  return undefined; // 通过
} // 分类校验结束
