/**
 * IM 轮询降级 + 媒体存储抽象测试（阶段 5，Cloudflare 版）。
 *
 * 夹具口径：内存库复用 Node 版 schema.sql + schema.d/*.sql 建表；两个账号走注册通道拿令牌，
 * 会话与成员行由测试直接 INSERT（本阶段未开放「创建会话」端点）。
 * 覆盖：
 *   - 匿名访问 /im/* 与 POST /media/presign 一律 401
 *   - 会话列表形状（未读数、最后消息、对方昵称、成员数）
 *   - 发消息后按 cursor 增量读到；after 游标过滤生效
 *   - 未读汇总；标记已读后未读数下降
 *   - presign 无 R2 绑定返回 503；非法 MIME / 超限大小返回 400
 *   - GET /media/objects/:key 未接入存储返回 404
 */

import { describe, expect, it } from 'vitest'; // 测试框架
import type Database from 'better-sqlite3'; // 同步 SQLite 类型（夹具写库用）
import { call, createSqlite } from './support.js'; // 内存库 + 请求助手

const ISO = '2026-12-03T00:00:00.000Z'; // 夹具统一时间戳
const CONV_ID = 'conv-direct-0001'; // 夹具会话 ID

/** 构造 JSON 请求初始化对象（附带 Bearer 令牌，可选） */
function jsonInit(body: unknown, token?: string): RequestInit {
  const headers: Record<string, string> = { 'content-type': 'application/json' }; // 基础 JSON 头
  if (token) headers.authorization = `Bearer ${token}`; // 有令牌才挂 Authorization
  return { method: 'POST', headers, body: JSON.stringify(body) }; // 返回请求初始化对象
}

/** 注册账号并取回令牌与用户 ID；注册开关在 bindings 里临时打开 */
async function register(db: Database.Database, identifier: string, displayName: string): Promise<{ token: string; id: string }> {
  const res = await call(
    db,
    '/api/v1/auth/register',
    jsonInit({ region: 'cn', identifier, password: 'Mim12345', display_name: displayName }),
    { MIM_REGISTRATION_ENABLED: '1' }, // 临时开放自助注册
  );
  expect(res.status).toBe(201); // 注册成功建号并签发双令牌
  return { token: res.body.access_token as string, id: res.body.user.id as string }; // 回传令牌与主键
}

/** 插入两人私聊会话与成员行（夹具直写，绕开未开放的建会话端点） */
function insertDirectConversation(db: Database.Database, userA: string, userB: string): void {
  db.prepare(
    `INSERT INTO im_conversations (id, type, title, owner_user_id, created_at, updated_at)
     VALUES (?, 'direct', '', NULL, ?, ?)`,
  ).run(CONV_ID, ISO, ISO); // 会话主体
  const memberStmt = db.prepare(
    `INSERT INTO im_conversation_members (conversation_id, user_id, role, last_read_message_id, muted, pinned, joined_at)
     VALUES (?, ?, 'member', NULL, 0, 0, ?)`,
  ); // 成员行语句
  memberStmt.run(CONV_ID, userA, ISO); // 成员 A
  memberStmt.run(CONV_ID, userB, ISO); // 成员 B
}

/** 以指定用户身份在夹具会话里发一条文本消息，返回落库消息视图 */
async function sendText(db: Database.Database, token: string, content: string): Promise<{ id: string }> {
  const res = await call(
    db,
    `/api/v1/im/conversations/${CONV_ID}/messages`,
    jsonInit({ content_type: 'text', content }, token),
  );
  expect(res.status).toBe(201); // 发消息成功
  return res.body.message as { id: string }; // 回传消息视图
}

describe('IM 轮询降级', () => {
  it('匿名访问 GET /im/conversations 返回 401', async () => {
    const db = createSqlite(); // 空库
    const res = await call(db, '/api/v1/im/conversations'); // 不带令牌
    expect(res.status).toBe(401); // 门禁拦截未登录读
    expect(res.body.code).toBe('AUTH_UNAUTHORIZED'); // 错误码与契约一致
  });

  it('匿名访问 GET /im/unread 返回 401', async () => {
    const db = createSqlite(); // 空库
    const res = await call(db, '/api/v1/im/unread'); // 不带令牌
    expect(res.status).toBe(401); // 个人未读汇总必须登录
  });

  it('会话列表返回未读数、最后消息摘要与对方昵称', async () => {
    const db = createSqlite(); // 内存库
    const alice = await register(db, '13800001001', 'Alice'); // 用户 A
    const bob = await register(db, '13800001002', 'Bob'); // 用户 B
    insertDirectConversation(db, alice.id, bob.id); // 夹具会话
    await sendText(db, alice.token, '你好，Bob'); // A 发一条文本消息

    const list = await call(db, '/api/v1/im/conversations', { headers: { authorization: `Bearer ${alice.token}` } }); // A 视角列表
    expect(list.status).toBe(200); // 登录后可读
    expect(Array.isArray(list.body.items)).toBe(true); // items 为数组
    expect(list.body.items).toHaveLength(1); // 只有夹具这一个会话
    const item = list.body.items[0]; // 取列表首项
    expect(item.id).toBe(CONV_ID); // 会话 ID 对齐夹具
    expect(item.type).toBe('direct'); // 私聊类型
    expect(item.title).toBe('Bob'); // 私聊标题取对方昵称
    expect(item.other_user_id).toBe(bob.id); // 对方用户 ID 回显
    expect(item.member_count).toBe(2); // 私聊两名成员
    expect(item.unread_count).toBe(0); // 本人发送的消息不计入未读
    expect(item.last_message).not.toBeNull(); // 存在最后一条消息摘要
    expect(item.last_message.content).toBe('你好，Bob'); // 摘要正文回读一致
    expect(item.last_message.sender_display_name).toBe('Alice'); // 发送者昵称冗余下发
  });

  it('发消息后能按 cursor 增量拉读到，且 after 游标过滤生效', async () => {
    const db = createSqlite(); // 内存库
    const alice = await register(db, '13800001003', 'Alice'); // 用户 A
    const bob = await register(db, '13800001004', 'Bob'); // 用户 B
    insertDirectConversation(db, alice.id, bob.id); // 夹具会话
    const message = await sendText(db, alice.token, '第一条消息'); // 落库一条消息

    const page = await call(db, `/api/v1/im/conversations/${CONV_ID}/messages`, { headers: { authorization: `Bearer ${alice.token}` } }); // 首屏拉取
    expect(page.status).toBe(200); // 登录可读
    expect(page.body.items).toHaveLength(1); // 首屏一条消息
    expect(page.body.items[0].id).toBe(message.id); // 消息 ID 一致
    expect(page.body.cursor).toBe(message.id); // 游标取本批最后一条
    expect(page.body.has_more).toBe(false); // 未取满一页，无更多

    const next = await call(db, `/api/v1/im/conversations/${CONV_ID}/messages?after=${message.id}`, { headers: { authorization: `Bearer ${alice.token}` } }); // 带游标翻页
    expect(next.status).toBe(200); // 游标口径合法
    expect(next.body.items).toHaveLength(0); // after 之后无新消息
    expect(next.body.has_more).toBe(false); // 空批没有更多
  });

  it('未读汇总按会话统计，标记已读后未读数下降为 0', async () => {
    const db = createSqlite(); // 内存库
    const alice = await register(db, '13800001005', 'Alice'); // 用户 A（发送方）
    const bob = await register(db, '13800001006', 'Bob'); // 用户 B（接收方）
    insertDirectConversation(db, alice.id, bob.id); // 夹具会话
    const message = await sendText(db, alice.token, '给 Bob 的消息'); // A 发消息

    const before = await call(db, '/api/v1/im/unread', { headers: { authorization: `Bearer ${bob.token}` } }); // B 视角未读汇总
    expect(before.status).toBe(200); // 登录可读
    expect(before.body.total).toBe(1); // 全站未读 1 条
    expect(before.body.by_conversation).toHaveLength(1); // 按会话分组 1 项
    expect(before.body.by_conversation[0].conversation_id).toBe(CONV_ID); // 会话 ID 对齐
    expect(before.body.by_conversation[0].unread_count).toBe(1); // 该会话未读 1 条

    const read = await call(
      db,
      `/api/v1/im/conversations/${CONV_ID}/read`,
      jsonInit({ message_id: message.id }, bob.token),
    );
    expect(read.status).toBe(200); // 标记已读成功
    expect(read.body.ok).toBe(true); // 回包确认
    expect(read.body.last_read_message_id).toBe(message.id); // 游标回读一致

    const after = await call(db, '/api/v1/im/unread', { headers: { authorization: `Bearer ${bob.token}` } }); // 已读后再汇总
    expect(after.body.total).toBe(0); // 未读数清零
    expect(after.body.by_conversation).toHaveLength(0); // 分组也不再有条目
  });
});

describe('媒体存储抽象', () => {
  it('匿名 POST /media/presign 返回 401', async () => {
    const db = createSqlite(); // 空库
    const res = await call(db, '/api/v1/media/presign', jsonInit({ mime: 'image/png', size_bytes: 1024 })); // 不带令牌
    expect(res.status).toBe(401); // 写操作门禁拦截
    expect(res.body.code).toBe('AUTH_UNAUTHORIZED'); // 未登录错误码
  });

  it('无 R2 绑定：presign 返回 503，不伪造 URL', async () => {
    const db = createSqlite(); // 内存库（默认 bindings 不含 MIM_R2）
    const alice = await register(db, '13800001007', 'Alice'); // 登录用户
    const res = await call(
      db,
      '/api/v1/media/presign',
      jsonInit({ mime: 'image/png', size_bytes: 2048 }, alice.token),
    );
    expect(res.status).toBe(503); // 存储未接入按 503 诚实失败
    expect(res.body.code).toBe('STORAGE_NOT_CONFIGURED'); // 复用注册表既有 503 错误码
    expect(res.body.url).toBeUndefined(); // 绝不回传伪造直传地址
  });

  it('presign 文件类型非法返回 400', async () => {
    const db = createSqlite(); // 内存库
    const alice = await register(db, '13800001008', 'Alice'); // 登录用户
    const res = await call(
      db,
      '/api/v1/media/presign',
      jsonInit({ mime: 'application/x-msdownload', size_bytes: 1024 }, alice.token),
    );
    expect(res.status).toBe(400); // 白名单外 MIME 拒绝
    expect(res.body.code).toBe('VALIDATION_FAILED'); // 参数类错误码
  });

  it('presign 图片超过 10MB 返回 400', async () => {
    const db = createSqlite(); // 内存库
    const alice = await register(db, '13800001009', 'Alice'); // 登录用户
    const oversize = 11 * 1024 * 1024; // 11MB，越过图片 10MB 上限
    const res = await call(
      db,
      '/api/v1/media/presign',
      jsonInit({ mime: 'image/jpeg', size_bytes: oversize }, alice.token),
    );
    expect(res.status).toBe(400); // 超限拒绝
    expect(res.body.code).toBe('VALIDATION_FAILED'); // 参数类错误码
  });

  it('GET /media/objects/:key 未接入存储返回 404', async () => {
    const db = createSqlite(); // 内存库（匿名可读）
    const res = await call(db, '/api/v1/media/objects/demo/uploads/sample.png'); // 任意对象键
    expect(res.status).toBe(404); // 与 /mall/img、/site/assets 同口径 404
    expect(res.body.code).toBe('NOT_FOUND'); // 资源不存在错误码
  });
});
