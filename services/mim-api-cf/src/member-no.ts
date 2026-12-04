/**
 * Mim ID 号码规则：纯数字 QQ 号样式 + 靓号预留判定。
 *
 * ⚠️ 本文件是 `services/mim-api/src/member-no.ts` 的同步副本（纯函数、无数据库依赖）。
 * 规则改动时必须两处同步；发号、迁移、前端提示共用同一套判定，避免线上与边缘口径分叉。
 *
 * 口径：号码为纯十进制数字；1～99 属「短号段」整段预留；3 位起命中
 * 豹子 / 顺子 / 回文 / ABAB / 重复段 / 阶梯对子 / 整百 / 经典号 / 谐音 / 生日号 任一即进靓号库。
 */

/** 靓号类别 */
export type PremiumReason =
  | 'short' // 短号段 1～99
  | 'repeat' // 豹子号（111、8888）
  | 'ladder' // 顺子号（123、987）
  | 'palindrome' // 回文号（121、1221）
  | 'abab' // 对子号（1212、1313）
  | 'repeatBlock' // 重复段（123123、12341234）
  | 'staircase' // 阶梯对子（1122、112233）
  | 'round' // 整百 / 整千（100、2000）
  | 'iconic' // 经典号（007、1024、10086、12306）
  | 'pronounce' // 谐音 / 吉利号（520、1314）
  | 'birthday'; // 生日号（19900101）

/** 谐音 / 吉利号串：号码中出现即预留 */
const PRONOUNCE_SEGMENTS: readonly string[] = [
  // 常见吉利/谐音片段，命中即进靓号库。
  '520', '521', '1314', '5201314', '1314520', '7758', '5188', '168', '888', '666', '999', '886', '588', '5200',
];

/** 经典号：整串精确匹配 */
const ICONIC_NUMBERS: readonly string[] = [
  // 公共服务/知名品牌经典短号，整串相等才命中。
  '007', '1024', '2048', '4096', '110', '114', '119', '120', '10010', '10086', '12306', '95588',
];

const PURE_DIGITS = /^\d+$/; // 纯数字判定

/** 短号段：1～99 */
function isShort(text: string): boolean {
  return text.length <= 2; // 个位与十位号全部预留
}

/** 豹子号：3 位起全同数字 */
function isRepeat(text: string): boolean {
  return text.length >= 3 && /^(\d)\1+$/.test(text); // 首位数字重复铺满整串
}

/** 顺子号：相邻位差全为 +1 或全为 -1 */
function isLadder(text: string): boolean {
  if (text.length < 3) return false; // 不足 3 位不判顺子
  const diffs: number[] = []; // 逐位差值集合
  for (let index = 1; index < text.length; index += 1) diffs.push(Number(text[index]) - Number(text[index - 1])); // 计算相邻位差值
  return diffs.every((diff) => diff === 1) || diffs.every((diff) => diff === -1); // 全递增或全递减即顺子
}

/** 回文号：3 位起正反一致 */
function isPalindrome(text: string): boolean {
  if (text.length < 3) return false; // 不足 3 位不判回文
  return text === text.split('').reverse().join(''); // 反转后与原串相等
}

/** ABAB 对子号：偶数位且两位一组重复 */
function isAbab(text: string): boolean {
  if (text.length < 4 || text.length % 2 !== 0) return false; // 长度须为偶数且 ≥4
  return /^(\d{2})\1+$/.test(text); // 前两位重复铺满整串
}

/** 重复段：整串由同一 2 位以上片段重复构成 */
function isRepeatBlock(text: string): boolean {
  if (text.length < 4) return false; // 不足 4 位不判重复段
  // 枚举可能的片段长度，能整除整串且重复拼接还原即命中。
  for (let block = 2; block <= text.length / 2; block += 1) {
    if (text.length % block !== 0) continue; // 片段长度不能整除整串则跳过
    if (text.slice(0, block).repeat(text.length / block) === text) return true; // 重复拼接与原串一致
  }
  return false; // 无任一重复段命中
}

/** 阶梯对子：两两同数字且相邻对子连续 */
function isStaircase(text: string): boolean {
  if (text.length < 4 || text.length % 2 !== 0) return false; // 长度须为偶数且 ≥4
  const pairs: number[] = []; // 每对同位数的取值
  for (let index = 0; index < text.length; index += 2) {
    if (text[index] !== text[index + 1]) return false; // 对内两位不同即非阶梯对子
    pairs.push(Number(text[index])); // 记录该对子取值
  }
  const diffs = pairs.slice(1).map((value, index) => value - pairs[index]); // 相邻对子差值
  return diffs.every((diff) => diff === 1) || diffs.every((diff) => diff === -1); // 对子值连续递增或递减
}

/** 整百 / 整千：末尾两个 0 */
function isRound(text: string): boolean {
  return text.length >= 3 && text.endsWith('00'); // 三位起且末两位为零
}

/** 生日号：8 位 19xx / 20xx 合法日期 */
function isBirthday(text: string): boolean {
  if (text.length !== 8 || !/^(19|20)\d{6}$/.test(text)) return false; // 长度与世纪前缀校验
  const year = Number(text.slice(0, 4)); // 解析年
  const month = Number(text.slice(4, 6)); // 解析月
  const day = Number(text.slice(6, 8)); // 解析日
  if (month < 1 || month > 12 || day < 1 || day > 31) return false; // 月日粗范围校验
  const parsed = new Date(Date.UTC(year, month - 1, day)); // 按 UTC 构造日期防时区偏差
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day; // 回读日期与解析一致才是合法生日
}

/** 判定号码类别；普通号返回 null */
export function classifyPremiumNo(input: number | string): PremiumReason | null {
  const text = String(input); // 统一转字符串便于逐位判定
  if (!PURE_DIGITS.test(text)) return null; // 非纯数字不参与靓号判定
  if (isShort(text)) return 'short'; // 短号段优先预留
  if (isBirthday(text)) return 'birthday'; // 生日号
  if (isRepeat(text)) return 'repeat'; // 豹子号
  if (isLadder(text)) return 'ladder'; // 顺子号
  if (isPalindrome(text)) return 'palindrome'; // 回文号
  if (isAbab(text)) return 'abab'; // ABAB 对子
  if (isRepeatBlock(text)) return 'repeatBlock'; // 重复段
  if (isStaircase(text)) return 'staircase'; // 阶梯对子
  if (isRound(text)) return 'round'; // 整百整千
  if (ICONIC_NUMBERS.includes(text)) return 'iconic'; // 经典号精确匹配
  if (PRONOUNCE_SEGMENTS.some((segment) => text.includes(segment))) return 'pronounce'; // 谐音片段包含
  return null; // 全部未命中：普通号
}

/** 是否靓号 */
export function isPremiumMemberNo(input: number | string): boolean {
  return classifyPremiumNo(input) !== null; // 非普通号即靓号
}
