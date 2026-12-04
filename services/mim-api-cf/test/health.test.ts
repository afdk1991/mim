/** 脚手架冒烟：探针、门禁与 404 信封形状 */

import { describe, expect, it } from 'vitest'; // 测试框架
import { call, createSqlite } from './support.js'; // 支撑
import type { Bindings } from '../src/types.js'; // 绑定类型（用于构造「D1 绑定缺失」）

describe('健康探针与门禁', () => {
  // 探针接口应回显与已上线 Pages 版本一致的服务标识，便于前端判断后端类型。
  it('GET /api/v1/healthz 与已上线的 pages 版本同形', async () => {
    // 每个用例独立新建内存 D1，避免用例之间数据串扰。
    const db = createSqlite();
    // 经统一测试入口发起匿名 GET 请求，不走真实网络。
    const res = await call(db, '/api/v1/healthz');
    expect(res.status).toBe(200); // 探针成功必须返回 200。
    expect(res.body.status).toBe('ok'); // 业务状态字段固定为 ok。
    expect(res.body.service).toBe('mim-api-cf'); // 服务标识与线上 Pages 版本保持同形。
    expect(res.body.d1).toBe(true); // d1 标记为 true，表示边缘数据库已绑定。
  });

  // 2026-12-04 线上事故回归：CI 从仓库根目录发布时读不到 wrangler.toml，D1 绑定缺失，
  // 旧探针仍硬编码 d1:true 返回 200，只有查库接口 500，误判成「服务正常」。
  // 现口径：绑定不可用必须 503 + d1:false，让探针与 CI 立即发现。
  it('D1 绑定缺失时 /api/v1/healthz 返回 503 且 d1=false', async () => {
    const db = createSqlite(); // 库本身不参与，仅用于构造绑定
    const broken = { prepare: () => { throw new Error('D1 binding missing'); } } as unknown as Bindings['MIM_DB']; // 模拟绑定缺失
    const res = await call(db, '/api/v1/healthz', {}, { MIM_DB: broken }); // 覆盖 MIM_DB
    expect(res.status).toBe(503); // 明确降级，不再假装健康
    expect(res.body.d1).toBe(false); // 探针如实回报绑定状态
  });

  // 根路径 /healthz 与 /api/v1/healthz 必须共用同一处理函数，避免两处口径分叉。
  it('根路径 /healthz 与 /api/v1/healthz 同口径', async () => {
    const db = createSqlite(); // 独立内存库
    const res = await call(db, '/healthz'); // 兼容旧路径
    expect(res.status).toBe(200); // 与 /api/v1 一致
    expect(res.body.d1).toBe(true); // 同一处理函数真查库
  });

  // ready 探针需要真实查一次 D1 可用性，而不只是静态返回 ok。
  it('GET /api/v1/ready 真查一次 D1', async () => {
    const db = createSqlite(); // 独立内存库
    const res = await call(db, '/api/v1/ready'); // 发起就绪检查请求
    expect(res.status).toBe(200); // 库可连通时返回 200。
    expect(res.body.status).toBe('ready'); // 就绪状态固定为 ready。
  });

  // 个人数据属于受保护路径，未登录必须拿到 401 标准信封，而不是 200 空壳。
  it('未登录访问个人数据 /api/v1/me 返回 401 信封', async () => {
    const db = createSqlite(); // 独立内存库
    const res = await call(db, '/api/v1/me'); // 匿名读取个人信息
    expect(res.status).toBe(401); // 未登录访问受保护路径返回 401。
    expect(res.body.code).toBe('AUTH_UNAUTHORIZED'); // 错误码固定为未登录。
    expect(res.body.request_id).toBeTruthy(); // 信封必须带请求 ID 便于排障。
  });

  // 匿名发起写操作必须被鉴权中间件拦截，不得退化成静默成功。
  it('写方法匿名一律 401，不静默成功', async () => {
    const db = createSqlite(); // 独立内存库
    const res = await call(db, '/api/v1/community/threads', { method: 'POST', body: '{}' }); // 匿名发帖请求
    expect(res.status).toBe(401); // 写方法匿名一律 401。
    expect(res.body.code).toBe('AUTH_UNAUTHORIZED'); // 错误码为未登录。
  });

  // 未知路由走 404 兜底信封，并在消息里回显方法与路径，方便定位错链。
  it('未知路由返回 NOT_FOUND 信封并回显方法与路径', async () => {
    const db = createSqlite(); // 独立内存库
    const res = await call(db, '/api/v1/nope'); // 请求一个不存在的路径
    expect(res.status).toBe(404); // 未匹配路由返回 404。
    expect(res.body.code).toBe('NOT_FOUND'); // 错误码固定为 NOT_FOUND。
    expect(res.body.message).toContain('GET /api/v1/nope'); // 消息需回显原始方法与路径。
  });
});
