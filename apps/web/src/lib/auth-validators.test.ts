/**
 * 登录表单就地校验纯函数测试（2026-11-29，A6）。
 *
 * 不启动浏览器、不发真实请求；只覆盖手机号 / 邮箱 / 口令 / 验证码四条规则的边界，
 * 断言返回错误文案或 undefined，校验口径与后端 auth 路由对齐。
 */

import { describe, expect, it } from 'vitest'; // vitest 编排
import { validateCode, validateIdentifier, validatePassword } from './auth-validators.js'; // 待测纯函数

describe('validateIdentifier：账号标识校验', () => {
  it('中国区手机号：空值报错，11 位合法号码通过', () => {
    expect(validateIdentifier('phone', '   ', 'zh-CN')).toBe('请输入手机号'); // 空白标识判空
    expect(validateIdentifier('phone', '123', 'zh-CN')).toBe('请输入 11 位手机号'); // 位数不足
    expect(validateIdentifier('phone', '1380013800', 'zh-CN')).toBe('请输入 11 位手机号'); // 10 位不通过
    expect(validateIdentifier('phone', '138001380000', 'zh-CN')).toBe('请输入 11 位手机号'); // 12 位不通过
    expect(validateIdentifier('phone', '13800138000', 'zh-CN')).toBeUndefined(); // 合法 11 位手机号
  });

  it('Global 区邮箱：非法格式报错，合法邮箱通过', () => {
    expect(validateIdentifier('email', '', 'en-US')).toBe('Please enter your phone number or email.'); // 空标识英文报错
    expect(validateIdentifier('email', 'you@', 'zh-CN')).toBe('请输入有效邮箱地址'); // 缺后缀
    expect(validateIdentifier('email', 'youexample.com', 'zh-CN')).toBe('请输入有效邮箱地址'); // 缺 @
    expect(validateIdentifier('email', 'you@example.com', 'zh-CN')).toBeUndefined(); // 合法邮箱
  });

  it('文案按当前语言分流，不随输入语种变化', () => {
    expect(validateIdentifier('phone', '123', 'en-US')).toBe('Enter a valid 11-digit phone number.'); // 英文报错
    expect(validateIdentifier('email', 'bad', 'en-US')).toBe('Enter a valid email address.'); // 英文邮箱报错
  });
});

describe('validatePassword：口令校验', () => {
  it('登录口令只要求非空，长度不设门槛', () => {
    expect(validatePassword('password', '', 'zh-CN')).toBe('请输入密码'); // 空口令报错
    expect(validatePassword('password', '1', 'zh-CN')).toBeUndefined(); // 单字符登录通过
  });

  it('注册口令至少 8 位，7 位报错、8 位通过', () => {
    expect(validatePassword('register', '1234567', 'zh-CN')).toBe('密码至少 8 位'); // 7 位不通过
    expect(validatePassword('register', '12345678', 'zh-CN')).toBeUndefined(); // 8 位通过
    expect(validatePassword('register', '', 'en-US')).toBe('Please enter your password.'); // 空口令英文报错
  });
});

describe('validateCode：验证码校验', () => {
  it('空值与非 6 位数字报错，6 位数字通过，首尾空白被容忍', () => {
    expect(validateCode('', 'zh-CN')).toBe('请输入验证码'); // 空验证码
    expect(validateCode('12345', 'zh-CN')).toBe('请输入 6 位数字验证码'); // 5 位
    expect(validateCode('1234567', 'zh-CN')).toBe('请输入 6 位数字验证码'); // 7 位
    expect(validateCode('12a456', 'zh-CN')).toBe('请输入 6 位数字验证码'); // 含字母
    expect(validateCode(' 123456 ', 'en-US')).toBeUndefined(); // 首尾空白裁剪后通过
    expect(validateCode('123456', 'zh-CN')).toBeUndefined(); // 纯 6 位数字通过
  });
});
