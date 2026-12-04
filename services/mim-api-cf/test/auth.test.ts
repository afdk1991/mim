// 鉴权链路测试：注册开关、自助注册、口令登录、刷新轮换、验证码通道、门禁
import { describe, expect, it } from 'vitest'; // 测试框架
import { call, createSqlite } from './support.js'; // 内存库 + 请求助手

// 构造一个 JSON 表单的 POST 请求配置：统一带上 content-type 并序列化请求体。
const json = (body: unknown): RequestInit => ({ // 构造 JSON 请求
  method: 'POST', // 固定为写方法 POST
  headers: { 'content-type': 'application/json' }, // 声明请求体为 JSON
  body: JSON.stringify(body), // 将对象序列化为 JSON 字符串
});

describe('鉴权', () => {
  // 注册开关默认关闭时，自助注册必须被硬拒为 403，不得建号。
  it('注册关闭时 POST /auth/register 返回 403', async () => {
    const db = createSqlite(); // 空库
    // 以手机号 + 口令尝试注册，携带注册请求体。
    const res = await call(db, '/api/v1/auth/register', json({ region: 'cn', identifier: '13800001111', password: 'Mim12345' }));
    expect(res.status).toBe(403); // 与 Node 版一致硬拒
    expect(res.body.code).toBe('AUTH_REGISTER_DISABLED'); // 错误码固定为注册已关闭
  });

  // 打开注册开关后应完成建号、签发访问/刷新双令牌，且 Mim ID 跳过 1-99 短号段。
  it('注册开启时建号并签发双令牌，Mim ID 为纯数字且跳过 1-99 短号段', async () => {
    const db = createSqlite(); // 独立内存库
    // 注册请求：打开注册开关，传入手机号、口令与昵称。
    const res = await call(
      db,
      '/api/v1/auth/register',
      json({ region: 'cn', identifier: '13800001111', password: 'Mim12345', display_name: '边缘测试' }),
      { MIM_REGISTRATION_ENABLED: '1' },
    );
    expect(res.status).toBe(201); // 建号成功返回 201。
    expect(res.body.user.status).toBe('active'); // 新账号状态为 active。
    expect(res.body.user.member_no).toMatch(/^\d+$/); // 纯数字 Mim ID
    expect(Number(res.body.user.member_no)).toBeGreaterThanOrEqual(100); // 短号段整段预留
    expect(typeof res.body.access_token).toBe('string'); // 访问令牌已签发。
    expect(typeof res.body.refresh_token).toBe('string'); // 刷新令牌已签发。

    // 用新签发的访问令牌换取登录态，验证令牌可兑换出本人资料。
    const me = await call(db, '/api/v1/me', { headers: { authorization: `Bearer ${res.body.access_token}` } });
    expect(me.status).toBe(200); // 令牌可兑换登录态
    expect(me.body.user.member_no).toBe(res.body.user.member_no); // 回读的 Mim ID 与注册返回一致。
    expect(me.body.user.deletion_grace_days).toBe(7); // 冷静期缺省 7 天
  });

  // 同一身份重复注册必须冲突报错，不得覆盖既有账号。
  it('重复注册同一标识返回 AUTH_IDENTITY_EXISTS', async () => {
    const db = createSqlite(); // 独立内存库
    const bindings = { MIM_REGISTRATION_ENABLED: '1' }; // 打开注册开关
    // 第一次注册成功，占用该手机号身份。
    const first = await call(db, '/api/v1/auth/register', json({ region: 'cn', identifier: '13800002222', password: 'Mim12345' }), bindings);
    expect(first.status).toBe(201); // 首次注册成功。
    // 第二次用同一手机号注册，应命中身份唯一约束。
    const second = await call(db, '/api/v1/auth/register', json({ region: 'cn', identifier: '13800002222', password: 'Mim12345' }), bindings);
    expect(second.status).toBe(409); // 身份冲突返回 409。
    expect(second.body.code).toBe('AUTH_IDENTITY_EXISTS'); // 错误码标识身份已存在。
  });

  // 正确口令可登录签发令牌，错误口令必须 401，不区分账号是否存在。
  it('口令登录成功 / 口令错误 401', async () => {
    const db = createSqlite(); // 独立内存库
    const bindings = { MIM_REGISTRATION_ENABLED: '1' }; // 打开注册开关
    // 先注册一个账号作为登录前提。
    await call(db, '/api/v1/auth/register', json({ region: 'cn', identifier: '13800003333', password: 'Mim12345' }), bindings);

    // 用正确口令登录，应拿到访问令牌。
    const ok = await call(db, '/api/v1/auth/password', json({ region: 'cn', identifier: '13800003333', password: 'Mim12345' }));
    expect(ok.status).toBe(200); // 口令正确登录成功。
    expect(typeof ok.body.access_token).toBe('string'); // 登录返回访问令牌。

    // 用错误口令登录，应被拒绝并提示口令无效。
    const bad = await call(db, '/api/v1/auth/password', json({ region: 'cn', identifier: '13800003333', password: 'Wrong12345' }));
    expect(bad.status).toBe(401); // 口令错误返回 401。
    expect(bad.body.code).toBe('AUTH_PASSWORD_INVALID'); // 错误码为口令无效。
  });

  // 刷新令牌一次性轮换：旧刷新令牌兑换成功一次后立即失效，再次使用被拒。
  it('刷新令牌轮换：旧刷新令牌用一次即失效', async () => {
    const db = createSqlite(); // 独立内存库
    const bindings = { MIM_REGISTRATION_ENABLED: '1' }; // 打开注册开关
    // 注册拿到初始刷新令牌。
    const reg = await call(db, '/api/v1/auth/register', json({ region: 'cn', identifier: '13800004444', password: 'Mim12345' }), bindings);
    // 首次用旧刷新令牌兑换新令牌，应成功并轮换会话。
    const refreshed = await call(db, '/api/v1/auth/refresh', json({ refresh_token: reg.body.refresh_token }));
    expect(refreshed.status).toBe(200); // 首次刷新成功。
    expect(typeof refreshed.body.access_token).toBe('string'); // 换回新的访问令牌。

    // 再次复用同一旧刷新令牌，会话已吊销必须拒绝。
    const reuse = await call(db, '/api/v1/auth/refresh', json({ refresh_token: reg.body.refresh_token }));
    expect(reuse.status).toBe(401); // 旧会话已吊销
    expect(reuse.body.code).toBe('AUTH_REFRESH_INVALID'); // 错误码为刷新令牌无效。
  });

  // 生产环境短信/邮件通道未接入时，下发验证码必须明确 503，不能回显明文验证码。
  it('生产环境验证码通道未接入：POST /auth/code 明确失败而不是回明文', async () => {
    const db = createSqlite(); // 独立内存库
    // 以 production 环境请求下发短信验证码。
    const res = await call(db, '/api/v1/auth/code', json({ region: 'cn', provider: 'phone', identifier: '13800005555' }), { MIM_APP_ENV: 'production' });
    expect(res.status).toBe(503); // 与 core-domain 错误码表一致：通道未配置 = 503
    expect(res.body.code).toBe('AUTH_CHANNEL_NOT_CONFIGURED'); // 错误码标识通道未配置。
  });

  // 非生产环境允许在开发模式下发验证码，验证码可兑换登录态用于联调。
  it('非生产环境验证码可下发，并能兑换登录态', async () => {
    const db = createSqlite(); // 独立内存库
    const bindings = { MIM_APP_ENV: 'test', MIM_REGISTRATION_ENABLED: '1' }; // 测试环境 + 打开注册
    // 测试环境下发验证码，开发通道会把验证码放在返回体 dev_code 中。
    const code = await call(db, '/api/v1/auth/code', json({ region: 'cn', provider: 'phone', identifier: '13800006666' }), bindings);
    expect(code.status).toBe(201); // 验证码下发成功。
    expect(code.body.delivery).toBe('dev'); // 投递渠道标识为 dev。
    // 用 dev_code 走验证码登录，应直接建号并签发登录态。
    const login = await call(db, '/api/v1/auth/login', json({ region: 'cn', provider: 'phone', identifier: '13800006666', code: code.body.dev_code }), bindings);
    expect(login.status).toBe(200); // 验证码登录成功。
    expect(login.body.user.member_no).toMatch(/^\d+$/); // 新账号 Mim ID 为纯数字。
  });

  // 通道能力查询是公开接口：边缘环境未接短信/邮件，注册默认关闭。
  it('GET /auth/channels 公开能力：边缘无短信 / 邮件通道', async () => {
    const db = createSqlite(); // 独立内存库
    const res = await call(db, '/api/v1/auth/channels'); // 匿名拉取通道能力
    expect(res.status).toBe(200); // 公开接口返回 200。
    expect(res.body.sms).toBe(false); // 短信通道不可用。
    expect(res.body.email).toBe(false); // 邮件通道不可用。
    expect(res.body.register).toBe(false); // 默认关闭
  });

  // 个人资料的读与写都属受保护路径，未登录访问一律 401。
  it('未登录访问 /me 与 PATCH /me 均为 401', async () => {
    const db = createSqlite(); // 独立内存库
    const get = await call(db, '/api/v1/me'); // 匿名读取个人资料
    expect(get.status).toBe(401); // 匿名读受保护路径 401。
    // 匿名修改昵称，写操作同样默认拦截。
    const patch = await call(db, '/api/v1/me', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ display_name: 'x' }) });
    expect(patch.status).toBe(401); // 写操作默认拦截
  });

  // 登录后修改昵称，更新落库后再次回读应与提交值一致。
  it('PATCH /me 更新昵称并回读一致', async () => {
    const db = createSqlite(); // 独立内存库
    const bindings = { MIM_REGISTRATION_ENABLED: '1' }; // 打开注册开关
    // 先注册账号并取得访问令牌。
    const reg = await call(db, '/api/v1/auth/register', json({ region: 'cn', identifier: '13800007777', password: 'Mim12345' }), bindings);
    const auth = { authorization: `Bearer ${reg.body.access_token}` }; // 拼装鉴权头
    // 携带令牌提交新昵称。
    const patch = await call(db, '/api/v1/me', { method: 'PATCH', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ display_name: '边缘昵称' }) }, bindings);
    expect(patch.status).toBe(200); // 更新成功返回 200。
    expect(patch.body.user.display_name).toBe('边缘昵称'); // 返回体昵称已更新。
    // 重新拉取个人资料，核对落库值与提交一致。
    const me = await call(db, '/api/v1/me', { headers: auth }, bindings);
    expect(me.body.user.display_name).toBe('边缘昵称'); // 回读昵称一致。
  });
});
