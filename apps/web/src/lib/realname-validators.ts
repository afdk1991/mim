/**
 * 实名认证表单前端就地校验纯函数（2026-11-29，A 级）。
 *
 * 规则与后端 `services/mim-api/src/realname.ts` 的 `NAME_RE` / `isValidIdNumber` 同口径：
 * 姓名 2~30 位中文 / 字母 / 间隔号；身份证 15 位数字或 18 位（末位可为 X），
 * 护照 5~17 位字母数字，其他证件 4~32 位字母数字。
 * 本模块只做前端展示校验，最终以后端审核规则为准；错误文案按 zh-CN / en-US 双语返回。
 */

import type { Locale } from '@mim/i18n'; // 语言类型

/** 证件类型：与后端 realname 路由枚举一致 */
export type RealnameIdType = 'id_card' | 'passport' | 'other';

/** 姓名格式：2~30 位中文 / 字母 / 间隔号，容忍中间空格（与后端 NAME_RE 对齐） */
const NAME_RE = /^[一-龥A-Za-z·•]{2,30}$/;
/** 身份证：老 15 位数字 / 新 18 位（前 17 位数字，末位数字或 X） */
const ID_CARD_RE = /^\d{15}$|^\d{17}[\dXx]$/;
/** 护照 / 旅行证：5~17 位字母数字 */
const PASSPORT_RE = /^[A-Za-z0-9]{5,17}$/;
/** 其他证件：4~32 位字母数字 */
const OTHER_ID_RE = /^[A-Za-z0-9]{4,32}$/;

/** 证件号归一化：去空白并大写，与后端 normalizeId 口径一致后再做格式判定 */
function normalizeIdNumber(value: string): string {
  return value.replace(/\s+/g, '').toUpperCase(); // 去首尾与中间空白，字母统一大写
} // normalizeIdNumber 结束

/**
 * 真实姓名校验：空值 / 长度越界 / 含非法字符就近报错。
 * @param value 用户输入的姓名
 * @param locale 当前语言
 * @returns 校验失败返回错误文案；通过返回 undefined
 */
export function validateRealnameName(value: string, locale: Locale): string | undefined {
  const name = value.trim(); // 去首尾空白后判定
  if (!name) return locale === 'en-US' ? 'Please enter your legal name.' : '请输入真实姓名'; // 空姓名判空
  if (!NAME_RE.test(name)) { // 姓名格式不匹配分支
    return locale === 'en-US' ? 'Name must be 2–30 Chinese characters, letters or separators.' : '姓名须为 2~30 位中文、字母或间隔号'; // 返回格式非法双语案
  } // 格式分支结束
  return undefined; // 通过
} // validateRealnameName 结束

/**
 * 证件号码校验：按证件类型走对应正则，归一化后判定。
 * @param idType 证件类型（身份证 / 护照 / 其他）
 * @param value 用户输入的证件号
 * @param locale 当前语言
 * @returns 校验失败返回错误文案；通过返回 undefined
 */
export function validateRealnameIdNumber(idType: RealnameIdType, value: string, locale: Locale): string | undefined {
  const idNumber = normalizeIdNumber(value); // 与后端同口径归一化
  if (!idNumber) return locale === 'en-US' ? 'Please enter your document number.' : '请输入证件号码'; // 空证件号判空
  const re = idType === 'id_card' ? ID_CARD_RE : idType === 'passport' ? PASSPORT_RE : OTHER_ID_RE; // 按证件类型选正则
  if (!re.test(idNumber)) { // 格式不匹配分支
    return locale === 'en-US' ? 'Document number format is invalid.' : '证件号码格式不正确'; // 返回格式非法双语案
  } // 格式分支结束
  return undefined; // 通过
} // validateRealnameIdNumber 结束
