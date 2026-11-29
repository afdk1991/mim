/**
 * GET /admin/shipments/:id 物流轨迹只读测试（三轮收口 #27）。
 *
 * 覆盖：轨迹归一对外视图、events_json 损坏降级空数组、无单 404、匿名 401。
 * 本端点为只读，不推进物流状态、不写发货单。
 */

import { beforeEach, describe, expect, it } from 'vitest'; // 用例编排 API，每例重建内存库
import request from 'supertest'; // 进程内驱动 Express
import type { Express } from 'express'; // 仅类型引用
import { createApp } from '../src/app.js'; // 唯一装配入口
import { createDatabase } from '../src/db.js'; // 内存库工厂

const JWT_SECRET = 'test-secret-shipment-0123456789abcdef'; // 固定测试密钥
const ADMIN_TOKEN = 'shipment-admin-token'; // 引导令牌，与 createApp 注入一致

let app: Express; // 待测应用
let db: ReturnType<typeof createDatabase>; // 同生命周期数据库句柄

beforeEach(() => { // 每例全新内存库
  db = createDatabase(':memory:'); // 内存库
  app = createApp({ db, jwtSecret: JWT_SECRET, env: { MIM_ADMIN_TOKEN: ADMIN_TOKEN } }); // 注入引导令牌
});

/** 落一笔已支付实物订单，满足发货单外键 */
function seedPaidOrder(orderId: string): void {
  const now = new Date().toISOString(); // 统一时间戳
  db.prepare("INSERT INTO users (id, region, created_at, updated_at) VALUES ('u-seed-1', 'cn', ?, ?)").run(now, now); // 最小用户行满足外键
  const product = db.prepare('SELECT id FROM shop_products LIMIT 1').get() as { id: string }; // 种子商品
  db.prepare(
    `INSERT INTO shop_orders (id, user_id, product_id, quantity, amount_cents, payable_cents, status, delivery_kind, created_at, paid_at)
     VALUES (?, 'u-seed-1', ?, 1, 5000, 5000, 'paid', 'physical', ?, ?)`,
  ).run(orderId, product.id, now, now);
} // seedPaidOrder 结束

/** 落一张发货单，events_json 可由用例覆盖 */
function seedShipment(shipmentId: string, orderId: string, eventsJson: string): void {
  const now = new Date().toISOString(); // 统一时间戳
  db.prepare(
    `INSERT INTO shipments (id, order_id, carrier, tracking_no, status, events_json, created_at, updated_at)
     VALUES (?, ?, '顺丰速运', 'SF1234567890', 'transit', ?, ?, ?)`,
  ).run(shipmentId, orderId, eventsJson, now, now);
} // seedShipment 结束

describe('GET /admin/shipments/:id 物流轨迹', () => {
  it('回读轨迹明细，旧条目 status 字段归一为 event；匿名 401', async () => {
    seedPaidOrder('so-ship-1'); // 待发货订单
    seedShipment('sh-1', 'so-ship-1', JSON.stringify([
      { status: 'transit', at: '2026-11-13T08:00:00.000Z', note: '运输中' },
    ]));

    const anon = await request(app).get('/api/v1/admin/shipments/sh-1'); // 匿名
    expect(anon.status).toBe(401); // 后台读必须鉴权

    const res = await request(app).get('/api/v1/admin/shipments/sh-1').set('x-admin-token', ADMIN_TOKEN);
    expect(res.status).toBe(200); // 授权可读
    expect(res.body.shipment.id).toBe('sh-1'); // 发货单主键
    expect(res.body.shipment.order_id).toBe('so-ship-1'); // 关联订单
    expect(res.body.shipment.carrier).toBe('顺丰速运'); // 物流公司
    expect(res.body.shipment.tracking_no).toBe('SF1234567890'); // 运单号
    expect(res.body.shipment.events).toHaveLength(1); // 一条轨迹
    const event = res.body.shipment.events[0]; // 轨迹条目
    expect(event.event).toBe('transit'); // 旧 status 字段归一为 event
    expect(event.at).toBe('2026-11-13T08:00:00.000Z'); // 轨迹时间回读
    expect(event.note).toBe('运输中'); // 轨迹备注回读
  });

  it('events_json 损坏时降级 events: []，不抛 500', async () => {
    seedPaidOrder('so-ship-2'); // 待发货订单
    seedShipment('sh-2', 'so-ship-2', 'not-json{'); // 脏轨迹文本

    const res = await request(app).get('/api/v1/admin/shipments/sh-2').set('x-admin-token', ADMIN_TOKEN);
    expect(res.status).toBe(200); // 仍正常返回
    expect(res.body.shipment.events).toEqual([]); // 解析失败降级空数组
  });

  it('发货单不存在返回 404', async () => {
    const res = await request(app).get('/api/v1/admin/shipments/sh-missing').set('x-admin-token', ADMIN_TOKEN);
    expect(res.status).toBe(404); // 无此发货单
    expect(res.body.code).toBe('NOT_FOUND'); // 统一 404 错误码
  });
});
