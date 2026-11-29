/**
 * 登录表单前端就地校验（2026-11-29，A6）：纯函数，只产出错误文案或 undefined，不触碰状态与接口。
 *
 * 口径与后端 auth 路由对齐：登录口令非空、注册至少 8 位、验证码 6 位数字；
 * 本模块仅做前端展示校验，后端校验规则为准。错误文案按 zh-CN / en-US 双语返回。
 */

import type { Locale } from '@mim/i18n'; // 语言类型
import type { Provider } from '../api'; // 身份提供方：phone / email

/** 登录方式：口令登录 / 验证码登录 / 注册，与 Login 视图 state 口径一致 */
export type AuthMode = 'password' | 'code' | 'register';

/** 中国区手机号：1 开头的 11 位数字 */
const PHONE_RE = /^1\d{10}$/;
/** 邮箱基础格式：本地段 @ 域名段.后缀，不含空格 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** 验证码：6 位数字 */
const CODE_RE = /^\d{6}$/;

/**
 * 账号标识校验：provider=phone 走 11 位手机号，其余（email）走邮箱基础格式。
 * @param provider 身份提供方，由区域派生
 * @param value 用户输入的账号标识
 * @param locale 当前语言
 * @returns 校验失败返回就近展示的错误文案；通过返回 undefined
 */
export function validateIdentifier(provider: Provider, value: string, locale: Locale): string | undefined {
  const v = value.trim(); // 去首尾空白后判定
  // 空标识：按语言返回就近提示文案
  if (!v) return locale === 'en-US' ? 'Please enter your phone number or email.' : provider === 'phone' ? '请输入手机号' : '请输入邮箱';
  if (provider === 'phone') { // 中国区：手机号口径
    // 手机号不匹配 11 位规则：返回格式错误文案
    if (!PHONE_RE.test(v)) return locale === 'en-US' ? 'Enter a valid 11-digit phone number.' : '请输入 11 位手机号';
  } else if (!EMAIL_RE.test(v)) { // Global 区：邮箱基础格式
    // 邮箱不匹配基础格式：返回格式错误文案
    return locale === 'en-US' ? 'Enter a valid email address.' : '请输入有效邮箱地址';
  } // 邮箱分支结束
  return undefined; // 通过
} // 标识校验函数结束

/**
 * 口令校验：登录只要求非空；注册按后端口径至少 8 位，且同时含字母与数字。
 * @param mode 当前登录方式，仅 register 走长度与强度门槛
 * @param value 用户输入的口令
 * @param locale 当前语言
 * @returns 校验失败返回错误文案；通过返回 undefined
 */
export function validatePassword(mode: AuthMode, value: string, locale: Locale): string | undefined {
  // 空口令：按语言返回提示文案
  if (!value) return locale === 'en-US' ? 'Please enter your password.' : '请输入密码';
  // 注册模式不足 8 位：返回长度错误文案
  if (mode === 'register' && value.length < 8) return locale === 'en-US' ? 'Password must be at least 8 characters.' : '密码至少 8 位';
  // 注册强度：至少含一个字母与一个数字，规则对齐后端 /auth/register 的字母 + 数字要求
  if (mode === 'register' && (!/[A-Za-z]/.test(value) || !/\d/.test(value))) {
    return locale === 'en-US' ? 'Password must contain both letters and digits.' : '密码需同时包含字母和数字'; // 字母数字强度不足
  } // 强度分支结束
  return undefined; // 通过
} // 口令校验函数结束

/**
 * 确认密码校验：非空且与口令一致（纯前端一致性核对，后端不重复接收确认字段）。
 * @param password 口令字段当前值
 * @param confirm 确认口令字段当前值
 * @param locale 当前语言
 * @returns 校验失败返回错误文案；通过返回 undefined
 */
export function validatePasswordConfirm(password: string, confirm: string, locale: Locale): string | undefined {
  if (!confirm) return locale === 'en-US' ? 'Please confirm your password.' : '请再次输入密码'; // 确认口令为空
  if (confirm !== password) return locale === 'en-US' ? 'The two passwords do not match.' : '两次输入的密码不一致'; // 两次口令不一致
  return undefined; // 通过
} // 确认口令校验函数结束

/**
 * 短信 / 邮件验证码校验：6 位数字。
 * @param value 用户输入的验证码
 * @param locale 当前语言
 * @returns 校验失败返回错误文案；通过返回 undefined
 */
export function validateCode(value: string, locale: Locale): string | undefined {
  // 空验证码：按语言返回提示文案
  if (!value.trim()) return locale === 'en-US' ? 'Please enter the verification code.' : '请输入验证码';
  // 非 6 位数字：返回格式错误文案
  if (!CODE_RE.test(value.trim())) return locale === 'en-US' ? 'Enter the 6-digit code.' : '请输入 6 位数字验证码';
  return undefined; // 通过
} // 验证码校验函数结束
