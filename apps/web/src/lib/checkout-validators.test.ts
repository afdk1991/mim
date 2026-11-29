/**
 * 收银台就地校验纯函数测试（2026-11-29，A4）。
 *
 * 不启动浏览器、不发真实请求；优惠码口径对齐后端 zod min1 max40，
 * 覆盖空值、超长与合法输入边界。
 */

import { describe, expect, it } from 'vitest'; // vitest 编排
import { validateCouponCode } from './checkout-validators.js'; // 待测纯函数

describe('validateCouponCode：优惠码格式校验', () => {
  it('空值报错，40 位以内合法通过，超长报错', () => {
    expect(validateCouponCode('   ', 'zh-CN')).toBe('请输入优惠码'); // 空白判空
    expect(validateCouponCode('MIM10', 'zh-CN')).toBeUndefined(); // 短码通过
    expect(validateCouponCode('A'.repeat(40), 'en-US')).toBeUndefined(); // 40 位上限通过
    expect(validateCouponCode('A'.repeat(41), 'zh-CN')).toBe('优惠码长度不能超过 40 位'); // 41 位超长
  });
});
