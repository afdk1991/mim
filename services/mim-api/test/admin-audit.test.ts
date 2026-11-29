/** 审计留痕测试：写入语义（脱敏 / 结果 / 对象）与后台查询筛选 */

import { beforeEach, describe, expect, it } from 'vitest'; // 用例编排 API，每例重建内存库
import request from 'supertest'; // 进程内驱动 Express
import type { Express } from 'express'; // 仅类型引用
import { createApp } from '../src/app.js'; // 唯一装配入口
import { createDatabase } from '../src/db.js'; // 内存库工厂
import { writeAudit } from '../src/audit.js'; // 被直接断言的审计写入口

const JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef'; // 固定测试密钥
const ADMIN_TOKEN = 'test-admin-token'; // 与 createApp 注入的引导令牌一致
const ADMIN_HEADERS = { 'x-admin-token': ADMIN_TOKEN }; // 超管引导通道请求头

let app: Express; // 待测应用
let db: ReturnType<typeof createDatabase>; // 同生命周期数据库句柄

beforeEach(() => {
  db = createDatabase(':memory:'); // 每例全新内存库，避免审计行互相污染
  app = createApp({ db, jwtSecret: JWT_SECRET, env: { MIM_ADMIN_TOKEN: ADMIN_TOKEN } }); // 注入引导令牌
});

describe('后台敏感操作写入审计', () => {
  it('建号 / 授予角色 / 重置口令 各留一条 success，且明文口令不落库', async () => {
    const created = await request(app).post('/api/v1/admin/users').set(ADMIN_HEADERS).send({
      region: 'cn',
      provider: 'phone',
      identifier: '13700000301',
      password: 'Admin-pass-1',
      role_codes: ['viewer'],
    });
    expect(created.status).toBe(201); // 建号成功
    const userId = created.body.user.id as string; // 后续操作的目标用户

    const granted = await request(app).post(`/api/v1/admin/users/${userId}/roles`).set(ADMIN_HEADERS).send({ role_code: 'operator' });
    expect(granted.status).toBe(201); // 首次授予

    const reset = await request(app).post(`/api/v1/admin/users/${userId}/password`).set(ADMIN_HEADERS).send({ password: 'Admin-pass-2' });
    expect(reset.status).toBe(200); // 重置成功

    const list = await request(app).get('/api/v1/admin/audit-logs').set(ADMIN_HEADERS).query({ target_type: 'user', target_id: userId });
    expect(list.status).toBe(200); // 查询可用
    expect(list.body.total).toBe(3); // 三条操作各一行
    expect(list.body.items.map((item: { action: string }) => item.action)).toEqual(
      expect.arrayContaining(['admin.user.create', 'admin.user.role_grant', 'admin.user.reset_password']),
    ); // 动作码齐全
    expect(list.body.items.every((item: { result: string }) => item.result === 'success')).toBe(true); // 结果均为成功

    const payloads = (db.prepare('SELECT payload FROM audit_logs').all() as Array<{ payload: string }>).map((row) => row.payload).join('\n');
    expect(payloads).not.toContain('Admin-pass-1'); // 初始口令不入审计
    expect(payloads).not.toContain('Admin-pass-2'); // 新口令不入审计
    expect(payloads).not.toContain('13700000301'); // 登录标识（手机号）不入审计
  });

  it('失败动作记 result=failure 并带稳定错误码', async () => {
    const created = await request(app).post('/api/v1/admin/users').set(ADMIN_HEADERS).send({
      region: 'cn',
      provider: 'phone',
      identifier: '13700000302',
      password: 'Admin-pass-3',
      role_codes: ['viewer'],
    });
    const userId = created.body.user.id as string; // 建号即带 viewer 角色
    const first = await request(app).delete(`/api/v1/admin/users/${userId}/roles/viewer`).set(ADMIN_HEADERS);
    expect(first.status).toBe(200); // 首次回收成功
    const again = await request(app).delete(`/api/v1/admin/users/${userId}/roles/viewer`).set(ADMIN_HEADERS);
    expect(again.status).toBe(404); // 授权已不存在，包装层内抛错

    const failed = db.prepare("SELECT result, payload FROM audit_logs WHERE action = 'admin.user.role_revoke' AND result = 'failure'").get() as { result: string; payload: string };
    expect(failed.result).toBe('failure'); // 失败结果
    expect(JSON.parse(failed.payload).error_code).toBe('NOT_FOUND'); // 只记错误码，不记入参
  });
});

describe('审计字段口径与查询筛选', () => {
  const actor = { id: 'admin-1', region: 'cn', ip: '10.0.0.1', requestId: 'req-1' }; // 固定操作人快照

  it('敏感键统一脱敏，对象编码为 `类型:主键`', () => {
    writeAudit(db, actor, {
      action: 'test.redact',
      targetType: 'user',
      targetId: 'u-1',
      detail: {
        password: 'plain', // 口令
        access_token: 'tk', // 令牌
        id_number: '110101199001011234', // 证件号
        account_no: '6222020000000000', // 提现账号
        note: 'ok', // 普通明细应保留
        nested: { secret: 's' }, // 嵌套敏感键
      },
    });
    const row = db.prepare('SELECT * FROM audit_logs').get() as { payload: string; result: string; target: string };
    const payload = JSON.parse(row.payload);
    expect(payload.password).toBe('[REDACTED]'); // 口令脱敏
    expect(payload.access_token).toBe('[REDACTED]'); // 令牌脱敏
    expect(payload.id_number).toBe('[REDACTED]'); // 证件号脱敏
    expect(payload.account_no).toBe('[REDACTED]'); // 提现账号脱敏
    expect(payload.nested.secret).toBe('[REDACTED]'); // 嵌套敏感键同样处理
    expect(payload.note).toBe('ok'); // 非敏感明细原样保留
    expect(payload._ip).toBe('10.0.0.1'); // 来源 IP 记在保留键
    expect(row.result).toBe('success'); // 缺省成功
    expect(row.target).toBe('user:u-1'); // 对象编码
  });

  it('按 result / action 筛选，非法 result 返回 400', async () => {
    writeAudit(db, actor, { action: 'plan.create', targetType: 'plan', targetId: 'p1' });
    writeAudit(db, actor, { action: 'plan.delete', targetType: 'plan', targetId: 'p1', result: 'failure' });

    const failed = await request(app).get('/api/v1/admin/audit-logs').set(ADMIN_HEADERS).query({ result: 'failure' });
    expect(failed.body.total).toBe(1); // 只命中失败行
    expect(failed.body.items[0].action).toBe('plan.delete'); // 动作码正确

    const byAction = await request(app).get('/api/v1/admin/audit-logs').set(ADMIN_HEADERS).query({ action: 'plan.create' });
    expect(byAction.body.total).toBe(1); // 动作精确匹配
    expect(byAction.body.items[0].target_type).toBe('plan'); // 对象类型拆列

    const bad = await request(app).get('/api/v1/admin/audit-logs').set(ADMIN_HEADERS).query({ result: 'nope' });
    expect(bad.status).toBe(400); // 非法枚举值拒绝
  });

  it('未鉴权访问审计流水返回 401', async () => {
    const res = await request(app).get('/api/v1/admin/audit-logs');
    expect(res.status).toBe(401); // 后台数据不公开
  });
});

describe('审计时间区间筛选与导出（#13 / #14）', () => {
  /** 直接落一行可控时间戳的审计行，便于闭区间断言 */
  function insertAudit(row: { id: string; action: string; created_at: string; detail?: Record<string, unknown>; result?: string; target?: string }): void {
    db.prepare(
      `INSERT INTO audit_logs (id, user_id, region, action, target, request_id, payload, created_at, result)
         VALUES (?, ?, 'cn', ?, ?, 'req-x', ?, ?, ?)`,
    ).run(row.id, 'admin-1', row.action, row.target ?? 'plan:p1', JSON.stringify(row.detail ?? {}), row.created_at, row.result ?? 'success');
  } // insertAudit 结束

  beforeEach(() => { // 铺三行不同时间 / 动作的对照数据
    insertAudit({ id: 'aud-1', action: 'plan.create', created_at: '2026-11-01T00:00:00.000Z' }); // 月初
    insertAudit({ id: 'aud-2', action: 'plan.create', created_at: '2026-11-10T00:00:00.000Z' }); // 月中
    insertAudit({ id: 'aud-3', action: 'plan.delete', created_at: '2026-11-20T00:00:00.000Z' }); // 月末
  }); // 种子结束

  it('from/to 闭区间与 action AND 叠加；非法格式与区间倒置返回 400', async () => {
    const range = await request(app).get('/api/v1/admin/audit-logs').set(ADMIN_HEADERS)
      .query({ from: '2026-11-05T00:00:00.000Z', to: '2026-11-15T00:00:00.000Z' }); // 闭区间只覆盖月中
    expect(range.status).toBe(200); // 查询可用
    expect(range.body.total).toBe(1); // 仅命中 aud-2
    expect(range.body.items[0].id).toBe('aud-2'); // 时间区间收敛正确

    const combined = await request(app).get('/api/v1/admin/audit-logs').set(ADMIN_HEADERS)
      .query({ action: 'plan.create', from: '2026-11-05T00:00:00.000Z', to: '2026-11-15T00:00:00.000Z' }); // 动作 + 区间 AND
    expect(combined.body.total).toBe(1); // 两条件叠加后仍只命中 aud-2

    const badFormat = await request(app).get('/api/v1/admin/audit-logs').set(ADMIN_HEADERS)
      .query({ from: 'not-a-date' }); // 非法 ISO 串
    expect(badFormat.status).toBe(400); // 格式非法 400
    expect(badFormat.body.code).toBe('VALIDATION_FAILED'); // 统一校验错误码

    const reversed = await request(app).get('/api/v1/admin/audit-logs').set(ADMIN_HEADERS)
      .query({ from: '2026-11-20T00:00:00.000Z', to: '2026-11-05T00:00:00.000Z' }); // from 晚于 to
    expect(reversed.status).toBe(400); // 区间倒置 400
    expect(reversed.body.code).toBe('VALIDATION_FAILED'); // 统一校验错误码
  });

  it('导出 JSON 行数 = 列表 total；CSV 含表头且逗号 / 引号 / 换行完成转义；匿名 401', async () => {
    // 补一条明细含逗号、双引号与换行的审计行，验证 CSV 转义
    insertAudit({ id: 'aud-4', action: 'note.export', created_at: '2026-11-12T00:00:00.000Z', detail: { note: 'a,b"c\nd' } });

    const json = await request(app).get('/api/v1/admin/audit-logs/export').set(ADMIN_HEADERS).query({ format: 'json' });
    expect(json.status).toBe(200); // 导出可用
    expect(json.body.total).toBe(4); // 与列表同条件总数
    expect(json.body.items).toHaveLength(4); // JSON 行数 = total
    expect(json.body.truncated).toBe(false); // 未触及 5000 行封顶

    const csv = await request(app).get('/api/v1/admin/audit-logs/export').set(ADMIN_HEADERS).query({ format: 'csv' });
    expect(csv.status).toBe(200); // CSV 导出可用
    expect(csv.headers['content-type']).toContain('text/csv'); // 文本表格编码
    const lines = (csv.text as string).split('\r\n'); // 按 CRLF 拆行
    expect(lines[0]).toBe('时间,操作人,动作,对象类型,对象主键,结果,摘要'); // 中文表头齐全
    // 含逗号 / 引号 / 换行的明细单元格被双引号包裹，内部引号成对翻倍
    const escaped = lines.find((line: string) => line.includes('note.export')); // 定位含特殊字符的行
    expect(escaped).toBeTruthy(); // 该行存在
    expect(escaped).toContain('""'); // 内部双引号已翻倍转义

    const anon = await request(app).get('/api/v1/admin/audit-logs/export'); // 不带令牌
    expect(anon.status).toBe(401); // 导出同样要求后台鉴权
  });
});
