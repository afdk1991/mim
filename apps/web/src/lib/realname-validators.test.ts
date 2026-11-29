/**
 * 实名认证表单就地校验纯函数测试（2026-11-29，A2）。
 *
 * 不启动浏览器、不发真实请求；规则与后端 realname.ts 的 NAME_RE / 证件号正则同口径，
 * 覆盖姓名与身份证 / 护照 / 其他证件三类格式边界，断言错误文案或 undefined。
 */

import { describe, expect, it } from 'vitest'; // vitest 编排
import { validateRealnameIdNumber, validateRealnameName } from './realname-validators.js'; // 待测纯函数

// 真实姓名校验分组：2~30 位中文 / 字母 / 间隔号
describe('validateRealnameName：真实姓名校验', () => {
  it('空值与非法字符报错，2~30 位中文 / 字母通过', () => {
    expect(validateRealnameName('   ', 'zh-CN')).toBe('请输入真实姓名'); // 空白判空
    expect(validateRealnameName('张', 'zh-CN')).toBe('姓名须为 2~30 位中文、字母或间隔号'); // 单字不足 2 位
    expect(validateRealnameName('张 三', 'zh-CN')).toBe('姓名须为 2~30 位中文、字母或间隔号'); // 含空格不合法
    expect(validateRealnameName('张三', 'zh-CN')).toBeUndefined(); // 双字中文通过
    expect(validateRealnameName('Alice', 'en-US')).toBeUndefined(); // 英文通过
  });
});

// 证件号码校验分组：按证件类型走对应正则，归一化（去空白、大写）后判定
describe('validateRealnameIdNumber：证件号码校验', () => {
  it('身份证：15 位 / 18 位数字与 18 位末位 X 通过，位数与字母越界报错', () => {
    expect(validateRealnameIdNumber('id_card', '', 'zh-CN')).toBe('请输入证件号码'); // 空值
    expect(validateRealnameIdNumber('id_card', '1234567890123', 'zh-CN')).toBe('证件号码格式不正确'); // 13 位不足
    expect(validateRealnameIdNumber('id_card', '123456789012345', 'zh-CN')).toBeUndefined(); // 15 位通过
    expect(validateRealnameIdNumber('id_card', '110101199001011234', 'zh-CN')).toBeUndefined(); // 18 位通过
    expect(validateRealnameIdNumber('id_card', '11010119900101123x', 'zh-CN')).toBeUndefined(); // 末位小写 x 归一化后通过
    expect(validateRealnameIdNumber('id_card', '11010119900101123', 'zh-CN')).toBe('证件号码格式不正确'); // 17 位不通过
  });

  it('护照：5~17 位字母数字通过，4 位与含符号报错', () => {
    expect(validateRealnameIdNumber('passport', 'AB12', 'zh-CN')).toBe('证件号码格式不正确'); // 4 位不足
    expect(validateRealnameIdNumber('passport', 'E12345', 'zh-CN')).toBeUndefined(); // 6 位通过
    expect(validateRealnameIdNumber('passport', 'E@1234', 'zh-CN')).toBe('证件号码格式不正确'); // 含符号不合法
  });

  it('其他证件：4~32 位字母数字通过，3 位不足报错', () => {
    expect(validateRealnameIdNumber('other', 'ABC', 'zh-CN')).toBe('证件号码格式不正确'); // 3 位不足
    expect(validateRealnameIdNumber('other', 'ABC123', 'zh-CN')).toBeUndefined(); // 6 位通过
  });
});
