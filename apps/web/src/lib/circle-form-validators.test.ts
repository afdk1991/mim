/**
 * 创建圈子表单校验纯函数测试（2026-11-29，A 级缺口补齐）。
 *
 * 不启动浏览器、不发真实请求；只覆盖 slug / 名称 / 简介 / 分类四条规则的边界，
 * 断言返回错误文案或 undefined，校验口径与后端 circles 路由 schema 对齐。
 */

import { describe, expect, it } from 'vitest'; // vitest 编排
import type { Locale } from '@mim/i18n'; // 语言标签类型
import {
  validateCircleCategory,
  validateCircleIntro,
  validateCircleName,
  validateCircleSlug,
} from './circle-form-validators.js'; // 待测纯函数

const zhCN = 'zh-CN' as Locale; // 中文口径
const enUS = 'en-US' as Locale; // 英文口径

describe('validateCircleSlug：圈子标识校验', () => {
  it('空值报错；非法字符 / 长度越界不通过；合法标识通过', () => {
    expect(validateCircleSlug('   ', zhCN)).toBe('请填写圈子标识'); // 空白判空
    expect(validateCircleSlug('A-b', zhCN)).toBe('标识需为 2–40 位小写字母、数字或连字符'); // 含大写
    expect(validateCircleSlug('a_1', zhCN)).toBe('标识需为 2–40 位小写字母、数字或连字符'); // 下划线非法
    expect(validateCircleSlug('a', zhCN)).toBe('标识需为 2–40 位小写字母、数字或连字符'); // 仅 1 位
    expect(validateCircleSlug('my-circle-1', zhCN)).toBeUndefined(); // 合法
    expect(validateCircleSlug('my-circle-1', enUS)).toBeUndefined(); // 英文口径同样通过
  });

  it('错误文案按语言分流', () => {
    expect(validateCircleSlug('A-b', enUS)).toBe('Slug: 2–40 lowercase letters, digits or hyphens.');
  });
});

describe('validateCircleName：圈子名称校验', () => {
  it('空值与长度越界报错；2–40 位通过', () => {
    expect(validateCircleName('', zhCN)).toBe('请填写圈子名称'); // 空名称
    expect(validateCircleName('x', zhCN)).toBe('名称需为 2–40 个字'); // 1 位
    expect(validateCircleName('x'.repeat(41), zhCN)).toBe('名称需为 2–40 个字'); // 41 位
    expect(validateCircleName('摄影爱好者', zhCN)).toBeUndefined(); // 合法中文名称
    expect(validateCircleName('x'.repeat(40), enUS)).toBeUndefined(); // 40 位边界通过
  });
});

describe('validateCircleIntro：简介校验', () => {
  it('可选；超过 300 字报错，其余通过', () => {
    expect(validateCircleIntro('', zhCN)).toBeUndefined(); // 留空通过
    expect(validateCircleIntro('短简介', zhCN)).toBeUndefined(); // 短简介通过
    expect(validateCircleIntro('字'.repeat(301), zhCN)).toBe('简介不能超过 300 字'); // 超长
    expect(validateCircleIntro('x'.repeat(301), enUS)).toBe('Intro must be within 300 characters.'); // 英文报错
  });
});

describe('validateCircleCategory：分类校验', () => {
  it('可选；超过 40 字报错，其余通过', () => {
    expect(validateCircleCategory('', zhCN)).toBeUndefined(); // 留空通过
    expect(validateCircleCategory('户外', zhCN)).toBeUndefined(); // 合法分类
    expect(validateCircleCategory('字'.repeat(41), zhCN)).toBe('分类不能超过 40 个字'); // 超长
  });
});
