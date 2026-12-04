/** 站点域公开只读接口：/site/config、/site/options、/appearance、/pages/:page、/security/status */

import { describe, expect, it } from 'vitest'; // 测试框架
import { call, createSqlite } from './support.js'; // 测试支撑：内存库 + 请求简写

/** 夹具时间戳 */
const TS = '2026-12-03T00:00:00.000Z';

/** 站点设置 upsert：schema.d 已种子 theme / site 兜底行，先冲突覆盖再落夹具值 */
const SETTING_UPSERT = `INSERT INTO site_settings (key, value, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`;

/** 造最小夹具：site_settings（options/theme/site/locales/home）与 page_blocks（含停用区块） */
function seed(db: ReturnType<typeof createSqlite>): void {
  // 落 options 行：混入公开字段与非公开邮件分组字段，验证匿名响应裁剪。
  db.prepare(SETTING_UPSERT).run(
    'options', // 选项分组键
    JSON.stringify({
      seo_title: '测试站点', // 公开字段：存储覆盖
      custom_css: '.hero { color: red; }', // 公开字段：存储覆盖
      smtp_host: 'smtp.example.com', // 非公开：邮件分组，严禁外泄
      smtp_port: 465, // 非公开：邮件分组
      smtp_secure: true, // 非公开：邮件分组
      smtp_user: 'user@example.com', // 非公开：邮件分组
      smtp_from: 'no-reply@example.com', // 非公开：邮件分组
      smtp_password_ref: 'MIM_SMTP_PASSWORD', // 非公开：仅记环境变量名
      mail_enabled: true, // 非公开：邮件分组开关
      points_deduction_switch: false, // 公开字段：积分抵扣后台总开关
    }),
    TS, // 基准时间戳
  );
  db.prepare(SETTING_UPSERT).run('theme', JSON.stringify({ mode: 'dark' }), TS); // 落主题兜底行
  db.prepare(SETTING_UPSERT).run('site', JSON.stringify({ name: '测试站点', slogan: '社区与内容一体' }), TS); // 落站点信息行
  db.prepare(SETTING_UPSERT).run('locales', JSON.stringify({ default: 'zh' }), TS); // 落语言设置行
  db.prepare(SETTING_UPSERT).run('home', JSON.stringify({ view: 'community' }), TS); // 落首页指向行

  // 预编译页面区块插入语句，三个区块复用同一语句。
  const blockStmt = db.prepare(
    'INSERT INTO page_blocks (id, page, kind, sort_order, config_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  blockStmt.run('block-1', 'home', 'banner', 1, JSON.stringify({ title: '首屏横幅' }), 1, TS, TS); // 启用区块
  blockStmt.run('block-2', 'home', 'notice', 2, JSON.stringify({ text: '公告' }), 1, TS, TS); // 启用区块
  blockStmt.run('block-3', 'home', 'hidden', 3, JSON.stringify({ text: '停用区块' }), 0, TS, TS); // 停用区块：公开接口不得返回
}

/** 非公开邮件分组字段清单：匿名响应里一个都不能出现 */
const SECRET_OPTION_KEYS = ['smtp_host', 'smtp_port', 'smtp_secure', 'smtp_user', 'smtp_from', 'smtp_password_ref', 'mail_enabled'];

describe('站点域公开只读', () => {
  // 站点 config 回显 home 视图、主题、站点信息、语言与积分抵扣缺省口径。
  it('GET /api/v1/site/config 返回站点公开元数据，形状与 Node 版一致', async () => {
    const db = createSqlite(); // 内存库
    seed(db); // 造夹具
    const res = await call(db, '/api/v1/site/config'); // 匿名拉取站点配置
    expect(res.status).toBe(200); // 公开配置 200。
    expect(res.body.home_view).toBe('community'); // home.view 合法取值回显
    expect(res.body.theme).toEqual({ mode: 'dark' }); // 主题设置对象
    expect(res.body.site).toEqual({ name: '测试站点', slogan: '社区与内容一体' }); // 站点信息对象
    expect(res.body.locales).toEqual({ default: 'zh' }); // 语言设置对象
    expect(res.body.points_deduction).toEqual({ enabled: false, points_per_yuan: 100, max_ratio_percent: 30 }); // 后台开关关闭 → 抵扣面板隐藏；比例 / 上限走环境变量缺省
  });

  // options 接口裁剪 smtp_* 等非公开字段，未配置项回落注册表默认值。
  it('GET /api/v1/site/options 裁剪公开字段：smtp_* 不外泄，未配置字段回落注册表默认值', async () => {
    const db = createSqlite(); // 内存库
    seed(db); // 造夹具
    const res = await call(db, '/api/v1/site/options'); // 匿名拉取选项
    expect(res.status).toBe(200); // 公开选项 200。
    const values = res.body.values; // 公开字段集合
    // 逐个核对邮件分组敏感字段都不在匿名响应里。
    for (const key of SECRET_OPTION_KEYS) {
      expect(values).not.toHaveProperty(key); // 邮件分组字段绝不进匿名响应
    }
    expect(values).not.toHaveProperty('seo_keywords'); // 非公开的 SEO 关键词同样裁剪
    expect(values.seo_title).toBe('测试站点'); // 存储覆盖的公开字段
    expect(values.custom_css).toBe('.hero { color: red; }'); // 存储覆盖的公开字段
    // 缺省值兜底（注册表 defaultValue，未在库里配置）
    expect(values.layout_width).toBe(1200); // 内容区宽度默认 1200px
    expect(values.show_right_sidebar).toBe(true); // 右侧栏默认开启
    expect(values.show_footer).toBe(true); // 页脚默认开启
    expect(values.sticky_header).toBe(true); // 吸顶导航默认开启
    expect(values.card_radius).toBe('md'); // 卡片圆角默认中
    expect(values.default_locale).toBe('zh'); // 默认语言简体中文
    expect(values.beian_icp).toBe('苏ICP备2025161175号-1'); // ICP 备案号默认值
  });

  // appearance 回显已落库设置，并按页统计启用区块数量，停用区块不计入。
  it('GET /api/v1/appearance 回显全部设置与各页启用区块计数', async () => {
    const db = createSqlite(); // 内存库
    seed(db); // 造夹具
    const res = await call(db, '/api/v1/appearance'); // 拉取外观聚合
    expect(res.status).toBe(200); // 聚合接口 200。
    expect(res.body.settings.theme).toEqual({ mode: 'dark' }); // 已落库主题
    expect(res.body.settings.home).toEqual({ view: 'community' }); // 已落库首页指向
    expect(res.body.settings.options).toHaveProperty('seo_title'); // 选项行随设置一并回显
    const homePage = res.body.pages.find((p: { page: string }) => p.page === 'home'); // home 页聚合行
    expect(homePage.blocks).toBe(2); // 停用区块不计入计数
  });

  // 页面区块接口只返回启用区块，config_json 解析为 config 对象，停用区块不出现。
  it('GET /api/v1/pages/home 返回启用区块，配置解析为 config 对象，停用区块不出现', async () => {
    const db = createSqlite(); // 内存库
    seed(db); // 造夹具
    const res = await call(db, '/api/v1/pages/home'); // 拉取 home 页区块
    expect(res.status).toBe(200); // 页面接口 200。
    expect(res.body.page).toBe('home'); // 回显页面标识
    expect(res.body.blocks).toHaveLength(2); // 只含启用区块
    expect(res.body.blocks[0]).toMatchObject({ id: 'block-1', page: 'home', kind: 'banner', sort_order: 1, config: { title: '首屏横幅' } }); // 首个启用区块
    expect(res.body.blocks[1]).toMatchObject({ id: 'block-2', kind: 'notice', config: { text: '公告' } }); // 第二个启用区块
  });

  // 未知页面不抛 404，回显页面标识并给空区块列表。
  it('GET /api/v1/pages/:page 未知页面返回空区块列表，不抛 404', async () => {
    const db = createSqlite(); // 内存库
    seed(db); // 造夹具
    const res = await call(db, '/api/v1/pages/community-unknown'); // 请求未知页面
    expect(res.status).toBe(200); // 未知页仍 200。
    expect(res.body.page).toBe('community-unknown'); // 回显未知页面标识
    expect(res.body.blocks).toEqual([]); // 默认空区块
  });

  // 非生产环境安全状态：验证码 off、无强制场景、内容审核未接入且降级严格。
  it('GET /api/v1/security/status 非生产默认：off 模式、无强制场景、审核未接入', async () => {
    const db = createSqlite(); // 内存库
    seed(db); // 造夹具
    const res = await call(db, '/api/v1/security/status'); // 拉取安全状态
    expect(res.status).toBe(200); // 状态接口 200。
    expect(res.body.captcha_required).toBe(false); // 兼容旧字段：无强制场景
    expect(res.body.content_audit).toBe(false); // 审核未接入
    expect(res.body.captcha.mode).toBe('off'); // 非生产默认关闭验证码
    expect(res.body.captcha.required_scenes).toEqual([]); // 无强制场景
    expect(res.body.captcha.providers).toEqual({ image: true, slider: true, tencent: false, geetest4: false }); // 自托管通道恒可用，第三方按凭证齐备度
    expect(res.body.audit).toEqual({ enabled: false, provider: 'none', fallback: 'closed' }); // 未接入审核，降级严格
  });

  // 生产环境默认对注册与登录场景强制图形验证码。
  it('GET /api/v1/security/status 生产环境默认强制注册与登录验证码', async () => {
    const db = createSqlite(); // 内存库
    seed(db); // 造夹具
    const res = await call(db, '/api/v1/security/status', {}, { MIM_APP_ENV: 'production' }); // 以生产环境拉取
    expect(res.status).toBe(200); // 状态接口 200。
    expect(res.body.captcha.mode).toBe('image'); // 生产默认回落自托管图形验证码
    expect(res.body.captcha_required).toBe(true); // 存在强制场景
    expect(res.body.captcha.required_scenes).toEqual(['register', 'login']); // 生产默认强制注册与登录
  });

  // 边缘运行时无文件系统，素材端点统一 404 并提示后续接对象存储。
  it('GET /api/v1/site/assets/:file 边缘运行时无文件系统，返回 404 NOT_FOUND', async () => {
    const db = createSqlite(); // 内存库
    seed(db); // 造夹具
    const res = await call(db, '/api/v1/site/assets/abc123.png'); // 请求素材文件
    expect(res.status).toBe(404); // 无文件系统 404。
    expect(res.body.code).toBe('NOT_FOUND'); // 与 Node 版素材缺失同一错误码
    expect(res.body.message).toContain('对象存储'); // 说明后续接入 R2 / 对象存储
  });
});
