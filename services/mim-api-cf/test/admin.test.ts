/**
 * 管理端门禁测试（CF 版）。
 *
 * 目的：后台接口尚未迁移到边缘运行时，必须保证「匿名 401 / 已认证 403」，
 * 不能退化成 404（路径拼错）或 200（假装已实现）。
 */

import { describe, expect, it } from 'vitest'; // 测试框架
import { call, createSqlite } from './support.js'; // 内存库 + 请求简写

/** 注册一个普通用户，返回会话令牌（用于已认证分支） */
async function registerUser(db: ReturnType<typeof createSqlite>, phone: string): Promise<string> {
  const res = await call(
    db, // 内存库实例
    '/api/v1/auth/register', // 注册端点
    {
      method: 'POST', // 注册是写操作
      headers: { 'content-type': 'application/json' }, // JSON 请求体
      body: JSON.stringify({ region: 'cn', identifier: phone, password: 'Mim12345', display_name: '门禁测试' }), // 手机号 + 口令 + 昵称
    },
    { MIM_REGISTRATION_ENABLED: '1' }, // 用例内显式开启注册开关
  );
  expect(res.status).toBe(201); // 建号成功
  return res.body.access_token; // 回传访问令牌
}

describe('管理端占位门禁', () => {
  it('匿名访问 /admin/users 返回 401', async () => {
    const db = createSqlite(); // 空库
    const res = await call(db, '/api/v1/admin/users?limit=1&offset=0'); // 无令牌
    expect(res.status).toBe(401); // 必须未认证失败
    expect(res.body.code).toBe('AUTH_UNAUTHORIZED'); // 明确错误码
  });

  it('已认证访问 /admin/users 返回 403 FEATURE_NOT_AVAILABLE', async () => {
    const db = createSqlite(); // 空库
    const token = await registerUser(db, '13800002001'); // 注册普通用户
    const res = await call(db, '/api/v1/admin/users?limit=1&offset=0', {
      method: 'GET', // 读请求
      headers: { authorization: `Bearer ${token}` }, // 带上有效令牌
    });
    expect(res.status).toBe(403); // 管理通道未启用 → 403（不是 404 / 200）
    expect(res.body.code).toBe('FEATURE_NOT_AVAILABLE'); // 错误码说明能力未启用
  });
});
