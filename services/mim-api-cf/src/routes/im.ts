/**
 * IM 轮询降级端点（阶段 5）。
 *
 * 与 Node 版 `routes/im.ts` 的 SQL 与响应形状对齐，差异只在：
 *   - 去掉 WebSocket 推送（边缘运行时无常驻 imHub），在线推送由前端轮询兜底；
 *   - 历史消息改为「消息 ID 游标增量拉取」，返回 `{ items, cursor, has_more }`；
 *   - 写操作只保留发消息 / 标记已读两条 HTTP 通道，撤回 / 群管理 / 搜索留待后续阶段。
 */

import { Hono } from 'hono'; // 路由容器
import type { Context } from 'hono'; // 上下文类型
import { AppError, uuidv7 } from '@mim/core-domain'; // 统一业务异常与时间有序主键
import { exec, many, one, type Db } from '../db.js'; // D1 异步查询助手
import type { AppEnv, AuthUser } from '../types.js'; // 上下文类型与登录用户视图

/** 消息内容类型：与 im_messages.content_type 枚举一致 */
type ContentType = 'text' | 'image' | 'file' | 'system';

/** 取登录用户：门禁层已做粗拦，handler 再兜底一次，缺凭证显式 401 */
function requireUser(c: Context<AppEnv>): AuthUser {
  const user = c.get('user'); // 上下文变量由门禁中间件写入
  if (!user) throw new AppError('AUTH_UNAUTHORIZED', '缺少登录凭证'); // 无用户视图直接拒绝
  return user; // 返回最小用户视图
}

/** 解析 JSON 请求体：非法 / 非对象抛 400，避免下游读到 undefined */
async function bodyOf(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  try {
    const raw = await c.req.json(); // 读取 JSON 体
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>; // 对象即接受
  } catch {
    // 落到下方统一报错
  }
  throw new AppError('VALIDATION_FAILED', '请求体必须是 JSON 对象'); // 非 JSON / 数组 / 空体
}

/** 字符串取值：非字符串回落空串，避免脏输入混进 SQL 绑定 */
function str(value: unknown): string {
  return typeof value === 'string' ? value : ''; // 只透传字符串
}

/** 解析分页 limit：夹在 [1, max] 之间，非法值回落 fallback（与社区列表同一口径） */
function parseLimit(raw: string | undefined, fallback: number, max: number): number {
  const parsed = Number.parseInt(raw ?? '', 10); // query 值恒为字符串
  if (!Number.isFinite(parsed)) return fallback; // 空串 / 非数字回落默认
  return Math.min(Math.max(parsed, 1), max); // 下限 1、上限 max
}

/** 单行消息行（DB 宽行 + 发送者显示名冗余列） */
type MessageRow = Record<string, unknown> & { sender_display_name: string | null };

/** 把 DB 行映射为对外消息视图：统一字段命名与空值处理，前端零转换 */
function messageView(row: MessageRow) {
  return {
    id: String(row.id), // 消息主键（uuidv7，字典序即时间序）
    conversation_id: String(row.conversation_id), // 所属会话
    sender_user_id: String(row.sender_user_id), // 发送者 ID
    sender_display_name: row.sender_display_name || String(row.sender_user_id).slice(0, 8), // 显示名缺失回落 ID 前 8 位
    content_type: row.content_type as ContentType, // 内容类型枚举
    content: String(row.content ?? ''), // 文本正文
    object_key: (row.object_key as string | null) ?? null, // 附件对象键
    object_mime: (row.object_mime as string | null) ?? null, // 附件 MIME
    object_name: (row.object_name as string | null) ?? null, // 附件原始文件名
    object_size: (row.object_size as number | null) ?? null, // 附件字节数
    reply_to_id: (row.reply_to_id as string | null) ?? null, // 引用回复目标消息 ID
    reply_excerpt: (row.reply_excerpt as string | null) ?? null, // 引用摘要快照
    status: String(row.status ?? 'sent'), // 投递状态：sent / delivered / read
    created_at: String(row.created_at), // 发送时间（ISO-8601）
  };
}

/** 会话成员校验：非成员抛 403，避免越权探测会话是否存在 */
async function assertMember(db: Db, conversationId: string, userId: string): Promise<void> {
  const row = await one<{ ok: number }>(
    db,
    'SELECT 1 AS ok FROM im_conversation_members WHERE conversation_id = ? AND user_id = ?', // 命中即成员
    [conversationId, userId],
  );
  if (!row) throw new AppError('FORBIDDEN', '非会话成员'); // 非成员按 403 拒绝
}

/** 取会话最后一条未撤回消息（含发送者显示名），无消息返回 null */
async function lastMessage(db: Db, conversationId: string): Promise<MessageRow | null> {
  return one<MessageRow>(
    db,
    `SELECT m.*, u.display_name AS sender_display_name
       FROM im_messages m
       LEFT JOIN users u ON u.id = m.sender_user_id
      WHERE m.conversation_id = ? AND m.deleted_at IS NULL
      ORDER BY m.id DESC
      LIMIT 1`,
    [conversationId],
  );
}

/** 统计会话内当前用户的未读数：不含本人发送、且 ID 大于已读游标 */
async function unreadCount(db: Db, conversationId: string, userId: string, lastReadId: string | null): Promise<number> {
  const row = await one<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM im_messages
      WHERE conversation_id = ? AND deleted_at IS NULL
        AND sender_user_id != ? AND id > COALESCE(?, '')`, // 游标为空串时 id > '' 恒真（全部未读）
    [conversationId, userId, lastReadId ?? ''],
  );
  return Number(row?.n ?? 0); // 兜底 0，防止 COUNT 行缺失
}

export const imRouter = new Hono<AppEnv>();

/** GET /im/conversations — 当前用户的会话列表（未读数、最后消息摘要、对方昵称） */
imRouter.get('/im/conversations', async (c) => {
  const user = requireUser(c); // 登录态兜底校验
  const db = c.env.MIM_DB; // D1 句柄
  // 拉取本人参与的会话：置顶优先，其次按最后更新时间倒序
  const convs = await many<{
    id: string; // 会话 ID
    type: 'direct' | 'group'; // 会话类型
    title: string; // 群名 / 私聊初始标题
    avatar_object_key: string | null; // 群头像对象键
    updated_at: string; // 最后更新时间
    last_read_message_id: string | null; // 本人已读游标
    pinned: number; // 置顶标记（0/1）
    muted: number; // 免打扰标记（0/1）
  }>(
    db,
    `SELECT c.id, c.type, c.title, c.avatar_object_key, c.updated_at,
            m.last_read_message_id, m.pinned, m.muted
       FROM im_conversations c
       JOIN im_conversation_members m ON m.conversation_id = c.id
      WHERE m.user_id = ? AND c.deleted_at IS NULL
      ORDER BY m.pinned DESC, c.updated_at DESC`,
    [user.id],
  );

  const items = await Promise.all(
    convs.map(async (conv) => {
      const lastRow = await lastMessage(db, conv.id); // 最后一条消息
      const last_message = lastRow ? messageView(lastRow) : null; // 无消息回 null
      const unread_count = await unreadCount(db, conv.id, user.id, conv.last_read_message_id); // 本人未读数

      let other_user_id: string | null = null; // 私聊对方 ID（群聊为 null）
      let title = conv.title; // 展示标题
      if (conv.type === 'direct') {
        const other = await one<{ user_id: string }>(
          db,
          'SELECT user_id FROM im_conversation_members WHERE conversation_id = ? AND user_id != ? LIMIT 1', // 取另一名成员
          [conv.id, user.id],
        );
        other_user_id = other?.user_id ?? null; // 记对方 ID
        if (other_user_id) {
          const peer = await one<{ display_name: string }>(
            db,
            'SELECT display_name FROM users WHERE id = ?', // 对方昵称
            [other_user_id],
          );
          title = peer?.display_name || other_user_id.slice(0, 8); // 昵称缺失回落 ID 前 8 位
        }
      }

      const memberRow = await one<{ n: number }>(
        db,
        'SELECT COUNT(*) AS n FROM im_conversation_members WHERE conversation_id = ?', // 成员数
        [conv.id],
      );

      return {
        id: conv.id, // 会话 ID
        type: conv.type, // 类型 direct / group
        title, // 展示标题（私聊为对方昵称）
        avatar_object_key: conv.avatar_object_key, // 群头像对象键
        other_user_id, // 私聊对方用户 ID
        last_message, // 最后一条消息摘要（无消息为 null）
        unread_count, // 当前用户未读数
        pinned: conv.pinned === 1, // 置顶归一为布尔
        muted: conv.muted === 1, // 免打扰归一为布尔
        member_count: Number(memberRow?.n ?? 0), // 成员数（私聊恒为 2）
        updated_at: conv.updated_at, // 最后更新时间
      };
    }),
  );

  return c.json({ items }); // 返回列表
});

/** GET /im/conversations/:id/messages?after=<messageId>&limit= — 消息增量拉取 */
imRouter.get('/im/conversations/:id/messages', async (c) => {
  const user = requireUser(c); // 登录态兜底校验
  const db = c.env.MIM_DB; // D1 句柄
  const conversationId = c.req.param('id'); // 会话 ID
  await assertMember(db, conversationId, user.id); // 成员校验，非成员 403

  const after = str(c.req.query('after')); // 游标：上一批最后一条消息 ID
  const limit = parseLimit(c.req.query('limit'), 50, 200); // 条数：默认 50、上限 200

  // 增量条件：消息 ID 大于游标（uuidv7 字典序即时间序）；无游标时取会话最早的一批
  const rows = await many<MessageRow>(
    db,
    `SELECT m.*, u.display_name AS sender_display_name
       FROM im_messages m
       LEFT JOIN users u ON u.id = m.sender_user_id
      WHERE m.conversation_id = ? AND m.deleted_at IS NULL
        ${after ? 'AND m.id > ?' : ''}
      ORDER BY m.id ASC
      LIMIT ?`,
    after ? [conversationId, after, limit] : [conversationId, limit],
  );

  const items = rows.map(messageView); // 正序映射为对外视图
  const cursor = items.length > 0 ? items[items.length - 1].id : after || null; // 游标取本批最后一条；空批回原游标
  const has_more = items.length === limit; // 恰好取满一页即可能还有下一批

  return c.json({ items, cursor, has_more }); // 增量拉取三要素：列表 / 游标 / 是否还有更多
});

/** POST /im/conversations/:id/messages — 发消息（文本 + 可选附件引用） */
imRouter.post('/im/conversations/:id/messages', async (c) => {
  const user = requireUser(c); // 登录态兜底校验
  const db = c.env.MIM_DB; // D1 句柄
  const conversationId = c.req.param('id'); // 会话 ID
  await assertMember(db, conversationId, user.id); // 成员校验，非成员 403

  const body = await bodyOf(c); // 解析请求体
  const contentType = str(body.content_type) || 'text'; // 内容类型，缺省文本
  if (contentType !== 'text' && contentType !== 'image' && contentType !== 'file') {
    throw new AppError('VALIDATION_FAILED', '消息类型非法', { field: 'content_type' }); // 枚举外拒绝
  }
  const content = str(body.content).trim(); // 文本正文去空白
  const objectKey = str(body.object_key) || null; // 附件对象键（可空）
  const objectMime = str(body.object_mime) || null; // 附件 MIME（可空）
  const objectName = str(body.object_name) || null; // 附件原名（可空）
  const objectSize = typeof body.object_size === 'number' && Number.isFinite(body.object_size) ? body.object_size : null; // 附件字节数（可空）

  if (contentType === 'text' && !content) {
    throw new AppError('VALIDATION_FAILED', '文本消息不能为空', { field: 'content' }); // 空文本拒绝
  }
  if ((contentType === 'image' || contentType === 'file') && !objectKey) {
    throw new AppError('VALIDATION_FAILED', '图片/文件消息必须携带 object_key', { field: 'object_key' }); // 附件引用必填
  }

  const now = new Date().toISOString(); // 统一时间戳
  const messageId = uuidv7(); // 消息主键（时间有序）
  await exec(
    db,
    `INSERT INTO im_messages
       (id, conversation_id, sender_user_id, content_type, content,
        object_key, object_mime, object_name, object_size, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent', ?, ?)`,
    [messageId, conversationId, user.id, contentType, contentType === 'text' ? content : '', objectKey, objectMime, objectName, objectSize, now, now],
  );
  // 同步刷新会话 updated_at，使该会话在列表中排到最前
  await exec(db, 'UPDATE im_conversations SET updated_at = ? WHERE id = ?', [now, conversationId]);

  const row = await one<MessageRow>(
    db,
    `SELECT m.*, u.display_name AS sender_display_name
       FROM im_messages m
       LEFT JOIN users u ON u.id = m.sender_user_id
      WHERE m.id = ?`,
    [messageId],
  );
  if (!row) throw new AppError('INTERNAL_ERROR', '消息写入后回读失败'); // 写入后读不到属数据层异常

  return c.json({ message: messageView(row) }, 201); // 返回完整消息视图
});

/** GET /im/unread — 未读汇总：总数 + 按会话分组的未读数 */
imRouter.get('/im/unread', async (c) => {
  const user = requireUser(c); // 登录态兜底校验
  const db = c.env.MIM_DB; // D1 句柄

  const rows = await many<{ conversation_id: string; n: number }>(
    db,
    `SELECT m.conversation_id AS conversation_id, COUNT(*) AS n
       FROM im_messages m
       JOIN im_conversation_members mem ON mem.conversation_id = m.conversation_id
      WHERE mem.user_id = ? AND m.deleted_at IS NULL
        AND m.sender_user_id != ?
        AND m.id > COALESCE(mem.last_read_message_id, '')
      GROUP BY m.conversation_id`,
    [user.id, user.id],
  );

  const by_conversation = rows.map((r) => ({ conversation_id: r.conversation_id, unread_count: Number(r.n ?? 0) })); // 分组未读
  const total = by_conversation.reduce((sum, item) => sum + item.unread_count, 0); // 全站未读总数

  return c.json({ total, by_conversation }); // 汇总视图
});

/** POST /im/conversations/:id/read — 标记会话已读（可指定读到的消息 ID，缺省读到最新一条） */
imRouter.post('/im/conversations/:id/read', async (c) => {
  const user = requireUser(c); // 登录态兜底校验
  const db = c.env.MIM_DB; // D1 句柄
  const conversationId = c.req.param('id'); // 会话 ID
  await assertMember(db, conversationId, user.id); // 成员校验，非成员 403

  const body = await bodyOf(c); // 解析请求体（message_id 可选）
  let messageId = str(body.message_id) || null; // 已读目标消息 ID
  if (!messageId) {
    const latest = await lastMessage(db, conversationId); // 未指定时取最新一条作为游标
    messageId = latest ? String(latest.id) : null; // 无消息则游标保持 null；宽行 ID 显式转字符串
  }

  if (messageId) {
    // 更新本人已读游标；游标为空时不写，保持「全部未读」语义
    await exec(
      db,
      'UPDATE im_conversation_members SET last_read_message_id = ? WHERE conversation_id = ? AND user_id = ?',
      [messageId, conversationId, user.id],
    );
  }

  return c.json({ ok: true, last_read_message_id: messageId }); // 回读已读游标
});
