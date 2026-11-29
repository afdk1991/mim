/**
 * 公开资产列表与「我的资产」列表契约测试（第三轮收口）。
 * 覆盖：匿名可读、真实 total、limit/offset 翻页连续、kind 枚举校验 400、我的资产匿名 401 与登录后真实计数。
 * 付费预览 / 解锁口径沿用既有 assets 路由，本文件不发明新的预览规则。
 */

import { beforeEach, describe, expect, it } from 'vitest'; // vitest 编排：每例重建内存库
import request from 'supertest'; // 进程内驱动 Express
import type { Express } from 'express'; // 应用类型
import { createApp } from '../src/app.js'; // 唯一装配入口
import { createDatabase } from '../src/db.js'; // 内存库工厂（内部已执行资产种子）
import { registerTestAccount } from './_auth-helper.js'; // 自助注册建独立账号

const JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef'; // 固定测试密钥
const ADMIN_TOKEN = 'test-admin-token'; // 管理引导令牌，与其他用例口径一致

let app: Express; // 待测应用
let db: ReturnType<typeof createDatabase>; // 同生命周期数据库

beforeEach(() => { // 每例重建，避免用例间购买记录互相污染
  db = createDatabase(':memory:'); // 内存库
  app = createApp({ db, jwtSecret: JWT_SECRET, env: { MIM_ADMIN_TOKEN: ADMIN_TOKEN } }); // 装配应用
});

let userSeq = 0; // 账号序号：保证手机号唯一

/** 建一个独立正式账号：访客建号已停用，统一走自助注册 */
async function newUser() {
  const identifier = `136${String(10_000_000 + (userSeq += 1))}`; // 11 位手机号
  return registerTestAccount(app, identifier); // 返回令牌与用户 id
}

describe('公开资产列表：分页 / 计数 / 类型校验', () => {
  it('匿名可读，total 为真实资产条数，vip_level 既有字段保留', async () => {
    const res = await request(app).get('/api/v1/assets'); // 匿名浏览资产列表
    expect(res.status).toBe(200); // 公开可读
    expect(res.body.items.length).toBe(res.body.total); // 无过滤时单页条数等于真实总数
    expect(res.body.total).toBeGreaterThan(0); // 种子资产非空
    expect(res.body).toHaveProperty('vip_level'); // VIP 等级既有字段不下掉
  });

  it('kind=gallery 筛选收敛到图库资产；非法 kind 回 400', async () => {
    const gallery = await request(app).get('/api/v1/assets?kind=gallery'); // 按图库类型过滤
    expect(gallery.status).toBe(200); // 可读
    expect(gallery.body.items.length).toBeGreaterThan(0); // 种子含图库资产
    expect((gallery.body.items as Array<{ kind: string }>).every((i) => i.kind === 'gallery')).toBe(true); // 只回图库条目
    const bad = await request(app).get('/api/v1/assets?kind=bogus'); // 非法类型枚举
    expect(bad.status).toBe(400); // 校验拦截
    expect(bad.body.code).toBe('VALIDATION_FAILED'); // 统一校验错误信封
  });

  it('limit/offset 翻页连续不重叠，total 不随翻页变化', async () => {
    const first = await request(app).get('/api/v1/assets?limit=2'); // 第一页
    expect(first.status).toBe(200); // 可读
    expect(first.body.items).toHaveLength(2); // 单页 2 条
    const second = await request(app).get('/api/v1/assets?limit=2&offset=2'); // 第二页
    expect(second.body.items).toHaveLength(2); // 第二页 2 条
    expect(first.body.total).toBe(second.body.total); // 两页 total 一致
    const firstCodes = (first.body.items as Array<{ code: string }>).map((i) => i.code); // 第一页编码
    const secondCodes = (second.body.items as Array<{ code: string }>).map((i) => i.code); // 第二页编码
    expect(firstCodes.filter((code) => secondCodes.includes(code))).toHaveLength(0); // 两页不重叠
    const beyond = await request(app).get('/api/v1/assets?limit=2&offset=999'); // 越过末尾
    expect(beyond.body.items).toHaveLength(0); // 末页之后为空
  });
});

describe('我的资产列表：登录态与本人计数', () => {
  it('匿名访问回 401 AUTH_UNAUTHORIZED；登录后 total 为本人真实购买条数', async () => {
    const anon = await request(app).get('/api/v1/assets/mine/list'); // 未登录读我的资产
    expect(anon.status).toBe(401); // 个人数据必须登录
    expect(anon.body.code).toBe('AUTH_UNAUTHORIZED'); // 统一未登录信封
    const { token, userId } = await newUser(); // 登录用户
    const asset = db.prepare('SELECT id FROM paid_assets LIMIT 1').get() as { id: string }; // 取一个种子资产
    db.prepare(
      `INSERT INTO asset_purchases (id, user_id, asset_id, amount_cents, created_at)
       VALUES ('ap-mine-1', ?, ?, 100, '2026-11-15T00:00:00.000Z')`,
    ).run(userId, asset.id); // 直接落一条本人购买记录
    const mine = await request(app).get('/api/v1/assets/mine/list').set('Authorization', `Bearer ${token}`); // 我的资产
    expect(mine.status).toBe(200); // 登录后可读
    expect(mine.body.total).toBe(1); // 真实购买条数
    expect(mine.body.items).toHaveLength(1); // 一条明细
    expect(mine.body.items[0].code).toBeTruthy(); // 联表带出资产编码
  });
});
