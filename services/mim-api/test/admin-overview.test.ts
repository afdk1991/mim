/**
 * GET /admin/overview 后台概览聚合测试（三轮收口 #12）。
 *
 * 口径：纯既有表 COUNT / SUM 只读聚合；权限 rbac:read。
 * 覆盖：匿名 401、无权限 403、各分组计数与库内直查 COUNT(*) 一致、
 * GMV 仅含 paid/delivered 桶（refunded / pending 不计入）。
 */

import { beforeEach, describe, expect, it } from 'vitest'; // 用例编排 API，每例重建内存库
import request from 'supertest'; // 进程内驱动 Express
import type { Express } from 'express'; // 仅类型引用
import { createApp } from '../src/app.js'; // 唯一装配入口
import { createDatabase } from '../src/db.js'; // 内存库工厂
import { createUser } from '../src/identity.js'; // 直造正式用户（无后台角色）
import { issueAccessToken } from '../src/auth.js'; // 造普通登录态令牌

const JWT_SECRET = 'test-secret-overview-0123456789abcdef0123'; // 固定测试密钥
const ADMIN_TOKEN = 'overview-admin-token'; // 引导令牌，与 createApp 注入一致

let app: Express; // 待测应用
let db: ReturnType<typeof createDatabase>; // 同生命周期数据库句柄

beforeEach(() => { // 每例全新内存库，避免计数互相污染
  db = createDatabase(':memory:'); // 内存库
  app = createApp({ db, jwtSecret: JWT_SECRET, env: { MIM_ADMIN_TOKEN: ADMIN_TOKEN } }); // 注入引导令牌
});

/** 直查单值 COUNT / SUM，作为概览计数的对照口径 */
function scalar(sql: string, ...params: unknown[]): number {
  const row = db.prepare(sql).get(...params) as { n: number | null }; // 取聚合行
  return row?.n ?? 0; // NULL 兜底 0
}

/** 按概览口径铺一组可核对的种子数据 */
function seedOverviewData(activeUserId: string): void {
  const now = new Date().toISOString(); // 统一时间戳
  // 统一订单：paid 4000、delivered 3000、refunded 1000、pending 2000；GMV 只应含前两笔 7000
  const orders: Array<[string, string, number]> = [ // [订单号, 状态, 应付分]
    ['uo-seed-1', 'paid', 4000],
    ['uo-seed-2', 'delivered', 3000],
    ['uo-seed-3', 'refunded', 1000],
    ['uo-seed-4', 'pending', 2000],
  ];
  for (const [id, status, payable] of orders) { // 逐笔写入统一订单
    db.prepare(
      `INSERT INTO orders (id, user_id, source, source_id, status, channel, currency, total_cents, discount_cents, payable_cents, created_at, paid_at)
       VALUES (?, ?, 'shop', ?, ?, 'wallet', 'CNY', ?, 0, ?, ?, ?)`,
    ).run(id, activeUserId, id, status, payable, payable, now, status === 'pending' ? null : now);
  }
  // 待审板块 1 条
  db.prepare("INSERT INTO community_boards (id, slug, name, created_at) VALUES ('board-pending', 'pending-board', '待审板块', ?)").run(now);
  // 已支付实物订单且未建发货单 → 待发货 1 条
  const product = db.prepare('SELECT id FROM shop_products LIMIT 1').get() as { id: string }; // 种子商品满足外键
  db.prepare(
    `INSERT INTO shop_orders (id, user_id, product_id, quantity, amount_cents, payable_cents, status, delivery_kind, created_at, paid_at)
     VALUES ('so-seed-1', ?, ?, 1, 5000, 5000, 'paid', 'physical', ?, ?)`,
  ).run(activeUserId, product.id, now, now);
  // 售后待处理 1 条
  db.prepare(
    `INSERT INTO after_sales_requests (id, order_id, user_id, kind, reason, status, created_at, updated_at)
     VALUES ('as-seed-1', 'so-seed-1', ?, 'refund_only', '售后测试', 'pending', ?, ?)`,
  ).run(activeUserId, now, now);
  // 处理中提现 1 条（pending）
  db.prepare(
    `INSERT INTO withdrawal_requests (id, user_id, amount_cents, status, method, account_name, account_no, created_at, updated_at)
     VALUES ('wd-seed-1', ?, 100, 'pending', 'alipay', '测试户', '622200000000', ?, ?)`,
  ).run(activeUserId, now, now);
  // 实名待审 1 条
  db.prepare(
    `INSERT INTO realname_records (id, user_id, id_type, name_hash, name_masked, id_hash, id_last4, provider, status, created_at, updated_at)
     VALUES ('rn-seed-1', ?, 'id_card', 'hash-name', '张*', 'hash-id', '1234', 'manual', 'pending', ?, ?)`,
  ).run(activeUserId, now, now);
  // 待处理举报 1 条
  db.prepare(
    `INSERT INTO content_reports (id, reporter_id, target_type, target_id, reason, status, created_at, updated_at)
     VALUES ('cr-seed-1', ?, 'thread', 'thread-seed', '举报测试', 'pending', ?, ?)`,
  ).run(activeUserId, now, now);
  // 待处理申诉 1 条
  db.prepare(
    `INSERT INTO community_appeals (id, user_id, target_type, target_id, reason, status, created_at)
     VALUES ('ap-seed-1', ?, 'thread', 'thread-seed', '申诉测试', 'pending', ?)`,
  ).run(activeUserId, now);
}

describe('GET /admin/overview', () => {
  it('匿名访问返回 401，无后台角色的普通用户返回 403', async () => {
    const anon = await request(app).get('/api/v1/admin/overview'); // 不带令牌
    expect(anon.status).toBe(401); // 未登录 401

    const plain = createUser(db, { region: 'cn', now: new Date().toISOString() }); // 直造无角色用户
    const token = issueAccessToken(plain.id, plain.region, JWT_SECRET); // 普通登录态
    const forbidden = await request(app).get('/api/v1/admin/overview').set('Authorization', `Bearer ${token}`);
    expect(forbidden.status).toBe(403); // 无 rbac:read 权限 403
  });

  it('概览各分组计数与库内直查一致，GMV 仅含 paid/delivered 桶', async () => {
    const activeUser = createUser(db, { region: 'cn', now: new Date().toISOString() }); // 在职用户
    // 另造一条待注销用户，对照 pending_deletion 计数
    db.prepare("INSERT INTO users (id, region, status, created_at, updated_at) VALUES ('u-pending-del', 'cn', 'pending_deletion', ?, ?)")
      .run(new Date().toISOString(), new Date().toISOString());
    seedOverviewData(activeUser.id); // 铺可核对种子

    const res = await request(app).get('/api/v1/admin/overview').set('x-admin-token', ADMIN_TOKEN); // 引导超管
    expect(res.status).toBe(200); // 授权可读

    // 用户分组
    expect(res.body.users.active).toBe(scalar("SELECT COUNT(*) AS n FROM users WHERE status = 'active'")); // 在职计数一致
    expect(res.body.users.pending_deletion).toBe(scalar("SELECT COUNT(*) AS n FROM users WHERE status = 'pending_deletion'")); // 待注销计数一致

    // 订单分组：total / paid(含 delivered) / delivered
    expect(res.body.orders.total).toBe(scalar('SELECT COUNT(*) AS n FROM orders')); // 订单总数一致
    expect(res.body.orders.paid).toBe(scalar("SELECT COUNT(*) AS n FROM orders WHERE status IN ('paid','delivered')")); // 已支付口径一致
    expect(res.body.orders.delivered).toBe(scalar("SELECT COUNT(*) AS n FROM orders WHERE status = 'delivered'")); // 已签收计数一致

    // GMV：paid 4000 + delivered 3000 = 7000；refunded 1000 与 pending 2000 不计入
    expect(res.body.gmv_cents).toBe(7000); // 仅 paid/delivered 桶求和

    // 待办分组：各队列口径与对应后台列表一致
    expect(res.body.todos.boards).toBe(scalar("SELECT COUNT(*) AS n FROM community_boards WHERE status = 'pending'")); // 待审板块
    expect(res.body.todos.to_ship).toBe(
      scalar(
        `SELECT COUNT(*) AS n FROM shop_orders o
           LEFT JOIN shipments s ON s.order_id = o.id
          WHERE o.status = 'paid' AND o.delivery_kind = 'physical' AND s.id IS NULL`,
      ),
    ); // 待发货实物单
    expect(res.body.todos.after_sales).toBe(scalar("SELECT COUNT(*) AS n FROM after_sales_requests WHERE status = 'pending'")); // 待售后
    expect(res.body.todos.withdrawals).toBe(scalar("SELECT COUNT(*) AS n FROM withdrawal_requests WHERE status IN ('pending','approved')")); // 处理中提现
    expect(res.body.todos.realname).toBe(scalar("SELECT COUNT(*) AS n FROM realname_records WHERE status = 'pending'")); // 待实名
    expect(res.body.todos.reports).toBe(scalar("SELECT COUNT(*) AS n FROM content_reports WHERE status = 'pending'")); // 待举报处理
    expect(res.body.todos.appeals).toBe(scalar("SELECT COUNT(*) AS n FROM community_appeals WHERE status = 'pending'")); // 待申诉处理
    expect(res.body.todos.pending_deletion).toBe(res.body.users.pending_deletion); // 待注销与用户分组同源
  });
});
