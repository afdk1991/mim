/**
 * 收银台 / 下单表单前端就地校验纯函数（2026-11-29，A 级）。
 *
 * 规则与后端 `/coupons/validate` 的 zod 口径对齐：优惠码必填、长度 1~40；
 * 本模块只做提交前格式拦截，是否可用以后端预校验为准。错误文案按 zh-CN / en-US 双语返回。
 */

import type { Locale } from '@mim/i18n'; // 语言类型

/** 优惠码长度上限：与后端 zod `max(40)` 一致 */
export const COUPON_CODE_MAX = 40;

/**
 * 优惠码格式校验：去空白后判空与长度上限，不限制字符集（后端未做字符集约束）。
 * @param value 用户输入的优惠码
 * @param locale 当前语言
 * @returns 校验失败返回错误文案；通过返回 undefined
 */
export function validateCouponCode(value: string, locale: Locale): string | undefined {
  const code = value.trim(); // 去首尾空白后判定
  if (!code) return locale === 'en-US' ? 'Please enter the coupon code.' : '请输入优惠码'; // 空白或空串判空
  if (code.length > COUPON_CODE_MAX) { // 超长分支
    return locale === 'en-US' ? `Coupon code must be at most ${COUPON_CODE_MAX} characters.` : `优惠码长度不能超过 ${COUPON_CODE_MAX} 位`; // 返回长度超限双语案
  } // 超长分支结束
  return undefined; // 通过
} // validateCouponCode 结束
