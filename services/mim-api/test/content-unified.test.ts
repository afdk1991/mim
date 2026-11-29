/** 契约测试：统一内容与消息域 —— 论坛/圈子合并、IM/私信合并、成员权限、回填幂等 */

import { beforeEach, describe, expect, it } from 'vitest'; // vitest 编排
import request from 'supertest'; // 进程内驱动 Express
import type { Express } from 'express'; // 应用类型
import { createApp } from '../src/app.js'; // 装配入口
import { createDatabase } from '../src/db.js'; // 内存库工厂
import { backfillUnifiedContentMessaging } from '../src/content/unified.js'; // 回填函数
import { registerTestAccount } from './_auth-helper.js'; // 访客建号已停用，改用自助注册建独立账号

const JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef'; // 固定测试密钥
const ADMIN_TOKEN = 'test-admin-token'; // 管理令牌

let app: Express; // 待测应用
let db: ReturnType<typeof createDatabase>; // 数据库

beforeEach(() => { // 每例重建
  db = createDatabase(':memory:'); // 内存库
  app = createApp({ db, jwtSecret: JWT_SECRET, env: { MIM_ADMIN_TOKEN: ADMIN_TOKEN } }); // 装配
});

let userSeq = 0; // 账号序号：保证同一应用内手机号唯一

/** 建一个独立正式账号：访客建号已停用，统一走自助注册 */
async function newUser() {
  const identifier = `138${String(10_000_000 + (userSeq += 1))}`; // 11 位手机号
  return registerTestAccount(app, identifier); // 返回令牌与用户 id
}

describe('统一内容与消息域', () => {
  it('内容流把论坛主题与圈内动态合并成一个列表，公开可读', async () => {
    const { userId } = await newUser(); // 需要一个已有用户做圈主
    db.prepare(`INSERT INTO circles (id, slug, name, owner_id, created_at) VALUES ('c-test-1', 'test-circle', '测试圈子', ?, '2026-11-06T00:00:00.000Z')`).run(userId); // 建一个圈子
    db.prepare(`INSERT INTO circle_posts (id, circle_id, author_id, body, created_at) VALUES ('cp-test-1', 'c-test-1', ?, '圈内第一条动态', '2026-11-07T00:00:00.000Z')`).run(userId); // 圈内动态
    const backfill = backfillUnifiedContentMessaging(db); // 回填
    expect(backfill.content).toBeGreaterThan(0); // 论坛种子帖 + 本条动态都应写入
    const res = await request(app).get('/api/v1/content/items?limit=200'); // 匿名读取
    expect(res.status).toBe(200); // 内容流公开
    const sources = res.body.items.map((item: { source: string }) => item.source); // 来源集合
    expect(sources).toContain('community_thread'); // 论坛线在
    expect(sources).toContain('circle_post'); // 圈子线在
    const circle = res.body.items.find((item: { source: string }) => item.source === 'circle_post'); // 圈内那条
    expect(circle.container_kind).toBe('circle'); // 容器类型正确
    expect(circle.title).toBe(''); // 圈内动态没有标题
    const filtered = await request(app).get('/api/v1/content/items?container_id=c-test-1'); // 按容器过滤
    expect(filtered.body.items.every((item: { container_id: string }) => item.container_id === 'c-test-1')).toBe(true); // 只出该圈子
  });

  it('IM 会话与裸私信合并为同一会话列表，会话内消息按成员权限放行', async () => {
    const alice = await newUser(); // 用户 A
    const bob = await newUser(); // 用户 B
    db.prepare(`INSERT INTO im_conversations (id, type, title, owner_user_id, created_at, updated_at) VALUES ('ic-test-1', 'direct', '', ?, '2026-11-08T00:00:00.000Z', '2026-11-08T00:01:00.000Z')`).run(alice.userId); // IM 会话
    db.prepare(`INSERT INTO im_conversation_members (conversation_id, user_id, joined_at) VALUES ('ic-test-1', ?, '2026-11-08T00:00:00.000Z')`).run(alice.userId); // A 在会话里
    db.prepare(`INSERT INTO im_conversation_members (conversation_id, user_id, joined_at) VALUES ('ic-test-1', ?, '2026-11-08T00:00:00.000Z')`).run(bob.userId); // B 在会话里
    db.prepare(`INSERT INTO im_messages (id, conversation_id, sender_user_id, content_type, content, created_at, updated_at) VALUES ('im-test-1', 'ic-test-1', ?, 'text', 'IM 消息', '2026-11-08T00:01:00.000Z', '2026-11-08T00:01:00.000Z')`).run(alice.userId); // 一条 IM 消息
    db.prepare(`INSERT INTO direct_messages (id, from_user_id, to_user_id, content, created_at) VALUES ('dm-test-1', ?, ?, '裸私信', '2026-11-09T00:00:00.000Z')`).run(alice.userId, bob.userId); // 一条私信
    backfillUnifiedContentMessaging(db); // 回填
    const list = await request(app).get('/api/v1/messaging/conversations').set('Authorization', `Bearer ${alice.token}`); // A 的会话
    expect(list.status).toBe(200); // 登录可读
    expect(list.body.items.map((item: { source: string }) => item.source).sort()).toEqual(['dm', 'im']); // 两条线各一个会话
    const imConversation = list.body.items.find((item: { source: string }) => item.source === 'im'); // IM 会话
    expect(imConversation.members.sort()).toEqual([alice.userId, bob.userId].sort()); // 成员聚合正确
    const messages = await request(app).get(`/api/v1/messaging/conversations/${imConversation.id}/messages`).set('Authorization', `Bearer ${bob.token}`); // B 读 IM 会话
    expect(messages.status).toBe(200); // 成员可读
    expect(messages.body.items).toHaveLength(1); // 一条消息
    expect(messages.body.items[0].source).toBe('im'); // 来源正确
    const stranger = await newUser(); // 会话外用户
    const denied = await request(app).get(`/api/v1/messaging/conversations/${imConversation.id}/messages`).set('Authorization', `Bearer ${stranger.token}`); // 越权读
    expect(denied.status).toBe(404); // 非成员与不存在同响应
    const anon = await request(app).get('/api/v1/messaging/conversations'); // 未登录
    expect(anon.status).toBe(401); // 消息必须登录
  });

  it('回填刷新已有条目：源帖改文案后统一流快照同步更新（缺陷 D1 回归）', () => {
    db.prepare(`UPDATE content_items SET title = '旧标题快照', summary = '旧摘要快照', body = '旧正文快照' WHERE source = 'community_thread' AND source_id = 'thread-announce'`).run(); // 模拟线上遗留的旧快照行
    backfillUnifiedContentMessaging(db); // 重启期再回填：UPSERT 必须把可变字段刷成源帖现行值
    const row = db.prepare(`SELECT title, summary, body FROM content_items WHERE source = 'community_thread' AND source_id = 'thread-announce'`).get() as { title: string; summary: string; body: string }; // 读回统一流条目
    expect(row.title).toBe('2026-11-12 更新：商城商品视觉上线'); // 标题与源帖一致，不再保留免登录旧文案
    expect(row.summary).toBe('商品封面与参数详情图上线记录。'); // 摘要同步刷新
    expect(row.body).toContain('商城卡片加封面'); // 正文同步刷新
  });

  it('快照详情回 200 且 metrics 为对象；不存在条目回 404 NOT_FOUND', async () => {
    const list = await request(app).get('/api/v1/content/items?limit=200'); // 先取列表拿真实主键
    expect(list.status).toBe(200); // 内容流公开
    expect(list.body.items.length).toBeGreaterThan(0); // 种子回填已有条目
    const first = list.body.items[0] as { id: string }; // 取第一条主键
    const res = await request(app).get(`/api/v1/content/items/${first.id}`); // 读快照详情
    expect(res.status).toBe(200); // 已发布快照可读
    expect(res.body.item.id).toBe(first.id); // 主键一致
    expect(res.body.item.metrics).toBeTypeOf('object'); // metrics_json 解析为对象
    expect(res.body.item).toHaveProperty('source'); // 来源字段回传
    expect(res.body.item).toHaveProperty('body'); // 正文快照回传
    const missing = await request(app).get('/api/v1/content/items/ci_no_such_item'); // 不存在主键
    expect(missing.status).toBe(404); // 与未发布同响应
    expect(missing.body.code).toBe('NOT_FOUND'); // 统一 404 信封
  });

  it('列表 total 为真实 COUNT(*)，翻页连续不重叠；非法 kind 回 400', async () => {
    const first = await request(app).get('/api/v1/content/items?limit=5'); // 第一页
    expect(first.status).toBe(200); // 可读
    expect(first.body.items).toHaveLength(5); // 单页 5 条
    expect(first.body.total).toBeGreaterThanOrEqual(5); // total 为全量条数，不随单页截断
    const second = await request(app).get('/api/v1/content/items?limit=5&offset=5'); // 第二页
    expect(second.body.items).toHaveLength(5); // 第二页 5 条
    const firstIds = (first.body.items as Array<{ id: string }>).map((i) => i.id); // 第一页主键
    const secondIds = (second.body.items as Array<{ id: string }>).map((i) => i.id); // 第二页主键
    expect(firstIds.filter((id) => secondIds.includes(id))).toHaveLength(0); // 两页不重叠
    const beyond = await request(app).get(`/api/v1/content/items?limit=5&offset=${first.body.total}`); // 越过末尾
    expect(beyond.body.items).toHaveLength(0); // 末页之后为空
    const bad = await request(app).get('/api/v1/content/items?kind=bogus'); // 非法形态枚举
    expect(bad.status).toBe(400); // 校验拦截
    expect(bad.body.code).toBe('VALIDATION_FAILED'); // 统一校验错误信封
  });

  it('kind=video 筛选收敛到视频条目', async () => {
    const res = await request(app).get('/api/v1/content/items?kind=video&limit=50'); // 按视频形态过滤
    expect(res.status).toBe(200); // 可读
    expect(res.body.items.length).toBeGreaterThan(0); // 种子含视频帖
    expect((res.body.items as Array<{ kind: string }>).every((i) => i.kind === 'video')).toBe(true); // 只回视频条目
  });

  it('回填幂等：重复执行不新增内容、会话与消息', async () => {
    const user = await newUser(); // 用户
    db.prepare(`INSERT INTO circles (id, slug, name, owner_id, created_at) VALUES ('c-idem-1', 'idem-circle', '幂等圈子', ?, '2026-11-10T00:00:00.000Z')`).run(user.userId); // 圈子
    db.prepare(`INSERT INTO circle_notices (id, circle_id, author_id, body, created_at) VALUES ('cn-idem-1', 'c-idem-1', ?, '公告', '2026-11-10T00:00:00.000Z')`).run(user.userId); // 公告
    const first = backfillUnifiedContentMessaging(db); // 第一次
    expect(first.content).toBeGreaterThan(0); // 有写入
    const second = backfillUnifiedContentMessaging(db); // 第二次
    expect(second).toEqual({ content: 0, conversations: 0, messages: 0 }); // 唯一键保证零新增
  });
});
