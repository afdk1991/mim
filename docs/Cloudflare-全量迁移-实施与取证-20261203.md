# Mim 后端全量迁移至 Cloudflare 免费层：实施与取证（2026-12-03）

> 本文记录「方案 B」——把 Mim 后端从已到期下线的腾讯云 CVM（原 `https://zy.laal.top` / `https://api.laal.top`，现返回 `000`）整体迁到 Cloudflare 免费层（Pages Functions + D1）的真实实施过程、端点契约、国内出口取证与刻意差异。历史取证按铁律三保留，本文只记录本轮。

## 1. 结论先行

| 项 | 本轮实况 |
|---|---|
| 现行生产 API 入口 | `https://mim-api.pages.dev`（Pages 项目 `mim-api`，`_worker.js` 高级模式 + D1 绑定 `MIM_DB`） |
| 数据库 | Cloudflare D1 `mim`，id `b37e1422-a02f-46f9-b82c-4cf2b3d1b105`，region WNAM；已导入 114 表 / 255 索引 / 303 条语句 0 错误 |
| 运行时 | Hono 4.13 + D1 异步数据层 + WebCrypto（HS256 JWT / PBKDF2 口令），无 Express、无 better-sqlite3、无 bcryptjs |
| 代码位置 | 新 workspace 包 `services/mim-api-cf`（Node 版 `services/mim-api` 保留为真源与对照） |
| 域名口径 | `*.pages.dev` 国内可直连；`*.workers.dev` 国内 DNS 污染（`face:b00c::`）**永不用于取证** |
| 自定义域 | `mim-api.mixm.top` 已挂 Pages 项目，缺 CNAME（当前 OAuth 令牌只有 zone 读权限），补齐前一律以 pages.dev 取证 |

## 2. 架构决策（改方向即推倒重来，故逐条固定）

1. **HTTP 层换 Hono**：Express 5 在 Workers 运行时不可用；Hono 的 `app.request(path, init, env)` 还让单测可以零网络直接打整条中间件链。
2. **数据层全异步**：D1 只有异步 API，`db.prepare().get/all/run` 同步写法在 966 处调用上无法保留，统一改为 `one/many/exec/batch/stmt` 异步助手。
3. **口令换 WebCrypto**：`bcryptjs` cost=10 是几十毫秒 JS 计算，免费 Workers 单请求 CPU 上限 10ms 会直接掐断登录；改为 PBKDF2-SHA256 12,000 迭代（`pbkdf2-sha256$iter$salt$hash`），并对存量 bcrypt 哈希做「识别 → 明确拒绝 → Node 侧迁移或重置」的显式路径，不做静默失败。
4. **实时 IM 降级轮询**：Durable Objects 免费计划不开放，WebSocket 无处可跑；改为会话/消息游标轮询（`after` 游标 + `has_more`）。
5. **媒体先抽象后接 R2**：当前 OAuth 令牌无 R2 写权限（`r2 bucket list` 直接失败），存储层做成可插拔 `StorageAdapter`，未接 R2 时 presign 返回 503 `MEDIA_STORAGE_UNAVAILABLE`，**绝不返回伪造 URL**。
6. **门禁逐条复刻 Node 版 2026-11-16 口径**：匿名默认只读、写操作默认 401、个人与资金路径（`/me`、`/wallet`、`/orders`、`/payments`、`/im`、收藏、通知）要求登录、付费内容只给预览（`body=''`、`locked=true`、`media=[]`）。

## 3. 阶段 1：匿名只读 API（已上线）

### 3.1 端点与国内出口取证

取证方式：本机（中国宁波，直连）`Invoke-WebRequest` 打 `https://mim-api.pages.dev`，未走代理、未用 workers.dev。

| 端点 | 状态 | 体积 | 响应片段 |
|---|---|---|---|
| `GET /healthz` | 200 | 79B | `{"status":"ok","service":"mim-api-cf","runtime":"cloudflare-workers","d1":true}` |
| `GET /api/v1/ready` | 200 | 18B | `{"status":"ready"}`（真查 D1） |
| `GET /api/v1/site/config` | 200 | 360B | `{"home_view":"community","theme":{"accent":"#3b6ef5",…}` |
| `GET /api/v1/site/options` | 200 | 1091B | 29 个公开字段，**不含 `smtp_*`** |
| `GET /api/v1/appearance` | 200 | 266B | `{"settings":{"theme":{…},"pages":…}` |
| `GET /api/v1/pages/home` | 200 | 27B | `{"page":"home","blocks":[]}`（空库无区块，形状正确） |
| `GET /api/v1/security/status` | 200 | 232B | `{"captcha_required":false,"content_audit":false,"captcha":{"mode":"off",…}` |
| `GET /api/v1/community/boards` | 200 | 319B | `{"boards":[{"slug":"paid","name":"知识付费",…}]}`（真实 D1 行） |
| `GET /api/v1/community/boards/paid` | 200 | 387B | 板块详情 |
| `GET /api/v1/community/overview` | 200 | 469B | 板块列表 + 零值钱包/等级快照 |
| `GET /api/v1/community/threads?limit=2` | 200 | 73B | `{"items":[],"total":0,"offset":0,"limit":2,"sort":"latest","vip_level":0}` |
| `GET /api/v1/community/gallery/items` | 200 | 74B | `{"items":[],"total":0,…}`（空库） |
| `GET /api/v1/circles` | 200 | 42B | `{"items":[],"total":0,"page":1,"limit":20}` |
| `GET /api/v1/assets` | 200 | 58B | `{"items":[],"total":0,…}` |
| `GET /api/v1/vip/plans` | 200 | 12B | `{"plans":[]}` |
| `GET /api/v1/shop/products` | 200 | 15B | `{"products":[]}` |
| `GET /api/v1/announcements` | 200 | 4243B | 15 条种子公告 |
| `GET /api/v1/announcements/ann-seed-project-map` | 200 | 356B | 详情含 `level` |
| `GET /api/v1/changelog` | 200 | 2493B | 种子日志列表（不含 `changes`） |
| `GET /api/v1/changelog/versions` | 200 | 1544B | 版本聚合（`latest_id` / `entry_count`） |
| `GET /api/v1/content/items` | 200 | 44B | `{"items":[],"total":0,…}` |
| `GET /api/v1/promotions` | 200 | 285B | 仅 `active` 且在有效期内的推广 |
| `GET /api/v1/mall/overview` | 200 | 122B | `{"products":{"total":0,"listed":0},…}` |
| `GET /api/v1/mall/categories` | 200 | 17B | `{"categories":[]}` |
| `GET /api/v1/mall/sync/status` | 200 | 24B | `{"runs":0,"latest":null}` |
| `GET /api/v1/auth/channels` | 200 | 74B | `{"sms":false,"email":false,"password":true,"oauth":true,"register":false}` |

负向断言（同出口实测）：`GET /api/v1/me` → **401** `AUTH_UNAUTHORIZED`；`GET /api/v1/deployments/overview` → **401**（管理员专属，`deployments:read`）；未知路径 → **404** 统一信封（含 `request_id`）。

### 3.2 与 Node 版的刻意差异（阶段 1）

1. `/mall/img/:file`、`/site/assets/:file`、`/media/objects/:key`：Worker 无本地文件系统，统一 404 `NOT_FOUND`，待 R2 接入后改为 302 签名地址（代码注释已写明）。
2. `/mall/overview` 的 `images` 块：`dir: null`、`available: false`，键名保留，不伪造本地目录。
3. 社区详情/资产详情的浏览计数写回（`views+1`、去重账本）在只读阶段未落库，响应仍按 Node 形状返回 `Number(views)+1`。
4. `/appearance` 在 CF 版不挂 `appearance:write` 权限（GET 已在匿名读放行范围），响应形状不变。
5. 圈子 `members/posts/notices` 保留成员门禁：Node 版匿名先被 `requireAuth` 拦成 401，CF 版未列入登录读清单，匿名直达 handler 后被成员门禁拦成 403，语义同为拦截。

## 4. 阶段 2：鉴权（已上线并取得线上取证）

### 4.1 已实现

- `POST /auth/code`：频控 + 图形验证码场景开关；**生产环境明确 503 `AUTH_CHANNEL_NOT_CONFIGURED`**，绝不把验证码明文回给客户端；非生产环境返回 `delivery:'dev'`。
- `POST /auth/login`：验证码登录，首次登录自动建号（受注册开关约束），发号走 `member_no_sequence` 原子自增。
- `POST /auth/register`：账号 + 口令自助注册（`MIM_REGISTRATION_ENABLED=1` 才开），身份与凭据同 batch 原子写入。
- `POST /auth/password`：PBKDF2 校验；命中 bcrypt 旧哈希时返回 501 `FEATURE_NOT_AVAILABLE` 并说明迁移路径；PBKDF2 迭代低于目标时登录成功即在线重写哈希。
- `POST /auth/refresh`：刷新令牌轮换，旧会话立即吊销；重复使用 → 401 `AUTH_REFRESH_INVALID`。
- `POST /auth/logout`：按 `refresh_token_hash` 吊销会话。
- `GET /auth/channels`：`sms/email/password/oauth/register` 五项能力位。
- `GET /me`、`PATCH /me`、`POST /me/deletion`、`POST /me/cancel-deletion`、`GET /me/export`：资料、注销冷静期（默认 7 天，`MIM_DELETION_GRACE_DAYS` 1–365 夹取）、本人数据只读快照（标识脱敏、不含 refresh 哈希）。

### 4.2 线上取证（2026-12-03，临时开启注册后立即关闭）

| 步骤 | 实测 |
|---|---|
| `POST /api/v1/auth/register`（`{"region":"cn","identifier":"13800009001","password":"<随机>"}`） | **201**，返回 `token_type,access_token,refresh_token,expires_in,user` |
| 分配 Mim ID | `member_no=102`（纯数字；`1–99` 短号段整段预留，首个自动号即 102 附近） |
| `GET /api/v1/me`（Bearer） | **200** `{"user":{"id":"01a23c37-…","member_no":"102","region":"cn","status":"active","display_name":"边缘冒烟","locale":"zh-CN","timezone":"Asia/Shanghai","is_guest":false,"deletion_scheduled_at":null,"deletion_grace_days":7}}` |
| `POST /api/v1/auth/refresh` | **200**，新 `access_token`，`member_no=102` 一致 |
| 同一 refresh_token 二次使用 | **401** `AUTH_REFRESH_INVALID`（轮换生效） |
| 关闭注册后再注册 | **403** `AUTH_REGISTER_DISABLED` |
| `GET /api/v1/auth/channels`（关闭态） | `{"sms":false,"email":false,"password":true,"oauth":true,"register":false}` |

口径说明：口令随机生成、仅存在于该次请求内存，**未落入任何文件、文档或提交**；该冒烟账号是本轮唯一在 D1 中创建的账号。

## 5. 阶段 3–5（已实现并取得线上写链路取证）

### 5.1 实现清单

| 阶段 | 文件 | 端点 | 测试 |
|---|---|---|---|
| 3 社区写操作 | `src/routes/community-write.ts` | `POST /community/threads`、`POST /community/threads/:id/replies`（别名 `/reply`）、`POST|DELETE /threads/:id/like`、`POST|DELETE /community/favorites/:threadId`、`GET /community/favorites`、`GET /community/notifications`、`POST /community/notifications/read`、`POST /security/reports`（别名 `/community/reports`） | `test/community-write.test.ts` 10 例 |
| 4 交易 | `src/routes/commerce.ts` | 购物车 `GET /cart`、`POST /cart/items`、`PATCH|DELETE /cart/items/:id`；订单 `POST /commerce/orders`、`GET /commerce/orders`、`GET /commerce/orders/:id`、`POST /commerce/orders/:id/cancel`；钱包 `GET /wallet`、`GET /wallet/transactions`、`GET|POST /wallet/withdrawals`；支付 `GET /payments/channels`、`POST|GET /payments/intents` | `test/commerce.test.ts` 13 例 |
| 5 IM + 媒体 | `src/routes/im.ts`、`src/routes/media.ts`、`src/storage.ts` | `GET /im/conversations`、`GET|POST /im/conversations/:id/messages`、`GET /im/unread`、`POST /im/conversations/:id/read`、`POST /media/presign`、`GET /media/objects/*` | `test/im-media.test.ts` 10 例 |

脚本面：`services/mim-api-cf` 共 9 个测试文件 **88 例全过**，`pnpm typecheck` 0 错。写操作一律走 `requireAuth`，个人读路径（购物车 / 订单 / 钱包 / 支付意图 / IM）同样要求登录，越权读一律 404（不泄露存在性）。

### 5.2 线上取证（2026-12-03，`https://mim-api.pages.dev`，宁波本机出口）

注册临时开启后依次注册得 `member_no=103…109`，随后关闭注册并重新部署；下列结果为真实 HTTP 状态与响应片段。

| 校验点 | 结果 |
|---|---|
| `POST /api/v1/community/threads`（board `paid`，正文 10 字以上） | **201** `{"thread_id":"thread-01a23c4b-812f-7941-9ec6-97c6c62ec62b"}` |
| `POST /api/v1/community/threads/:id/replies`（字段 `content`） | **201** `{"ok":true,"id":"post-01a23c4b-89f2-7c93-9a95-ecbefaa9b30f"}` |
| `GET /api/v1/community/threads/:id` | **200**，`thread.author_id` 为本次账号、`board_id=board-paid` |
| `GET /api/v1/community/threads?limit=3` | **200**，列表首位即刚发的帖 |
| `POST /api/v1/threads/:id/like` | **200** `{"liked":true}` |
| `POST /api/v1/community/favorites/:threadId` + `GET /community/favorites` | **200** `{"favorited":true}` / 列表含该帖 |
| `POST /api/v1/security/reports` | **201** `{"ok":true,"id":"report-01a23c4a-…"}` |
| `GET /api/v1/community/notifications` | **200**（空列表，未产生通知） |
| `POST /api/v1/cart/items`（`product_code=EDGE-SMOKE`） | **201**，行内含 `price_cents=9900`、服务端快照标题 |
| `GET /api/v1/cart` | **200**，`items` 长度 1、`selected_subtotal_cents=9900` |
| `POST /api/v1/commerce/orders`（`{"from_cart":true}`） | **201** `{"order":{"id":"ord-01a23c4b-b839-72fa-8a14-c7c26c9b27da","status":"pending","source":"shop","total_cents":9900}}` |
| `GET /api/v1/commerce/orders` | **200**，`total=1`，列表含上述订单 |
| `GET /api/v1/wallet` | **200**，余额/冻结/可用/积分零值且**未建钱包行** |
| `POST /api/v1/wallet/withdrawals`（`method=alipay`） | **400** `VALIDATION_FAILED`、`details.reason="WALLET_INSUFFICIENT"`（余额不足，符合预期，未伪造成功） |
| `GET /api/v1/payments/channels` | **200**，`manual` 恒可用，其余渠道 `enabled:false` 并给原因，不回传密钥 |
| `POST /api/v1/media/presign`（`mime=image/png`） | **503** `STORAGE_NOT_CONFIGURED`（R2 未授权，**不返回伪造 URL**） |
| `GET /api/v1/im/conversations` | **200** `{"items":[]}`；`GET /im/unread` 同样 200 |
| 关闭注册后 `POST /api/v1/auth/register` | **403** `AUTH_REGISTER_DISABLED`；`/auth/channels` 回 `register:false` |
| 匿名写 / 匿名个人读 | `POST /community/threads`、`POST /cart/items`、`GET /me` → **401** |

### 5.3 阶段 3–5 刻意差异

1. **购物车表为 CF 版新增**：Node 版购物车在前端本地、后端无 cart 表；为支撑服务端下单与清车，新增 `cart_items`，首次写入时 `CREATE TABLE IF NOT EXISTS` 懒建（幂等）。属 schema 漂移，后续可下沉到 `schema.d` 分片。
2. **下单落统一五表**：`orders` + `order_items`（`source='shop'`、`source_id` 自指以满足唯一约束）；本阶段未迁积分抵扣、优惠码、推广分成、库存扣减（Node 旧链路直写 `shop_orders`）。
3. **余额不足错误码**：`@mim/core-domain` 的 `ErrorCode` 为闭合联合，未登记 `WALLET_INSUFFICIENT`，故按 Node 既有口径落 `VALIDATION_FAILED` + `details.reason`，HTTP 400。
4. **渠道未接入不落库**：`payment_intents.provider` 仅允许 `alipay/wechat/manual/sandbox`；未接入渠道返回 `{"status":"unavailable","intent":null}`，不写库、不造 `pay_url`。
5. **IM 降级为游标轮询**：免费 Workers 无 Durable Objects，去掉 WS 推送、撤回、群管理、会话搜索；`after=<messageId>` 为唯一游标（uuidv7 字典序即时间序）。
6. **媒体抽象可插拔**：`StorageAdapter`（presignPut / presignGet / head），R2 未授权时 `storageFor` 返回不可用适配器，`head` 返回 `null`、两个 presign 抛 503；`GET /media/objects/*` 暂 404 并注明待 R2 接入改 302 签名跳转。
7. **未实现**：`POST /payments/:channel/notify`（需真实渠道密钥验签）、后台提现审核/打款/分成结算、内容审核、图形验证码、频控。

## 6. 门禁与部署方式

- 本地：`cd services/mim-api-cf && pnpm typecheck && pnpm test && pnpm build`。
- 部署：`npx --yes wrangler@4 pages deploy dist --project-name=mim-api --branch=main --commit-dirty=true`（OAuth 已登录，令牌不打印）。
- 密钥：`npx --yes wrangler@4 pages secret put MIM_JWT_SECRET`（值取自本机 `C:\Users\Admin\.mim-edge-secret`，96 hex，明文不外泄）。
- `wrangler d1 execute --local` 在 Windows 本机不可用（单条 CREATE TABLE 都 internal error），D1 操作只走 `--remote` / REST。
- CI：`.github/workflows/deploy.yml` 质量门禁新增「边缘运行时契约测试（@mim/api-cf）」；「发布到生产服务器」作业因旧 CVM 到期下线默认短路（只有仓库变量 `MIM_LEGACY_CVM_ENABLED=1` 才真正 SSH 发布），短路时输出 `::warning::` 明确「不等于已上线」。

## 7. 未完成 / 待用户动作

1. **CNAME**：Cloudflare 后台 `mixm.top` → DNS → 新增 `mim-api`，CNAME 指向 `mim-api.pages.dev`，开橙云；补充后改用自定义域取证。
2. **R2 写权限**：当前 OAuth 令牌无 R2 权限，媒体落不了地；重新 `wrangler login` 勾选 R2 或签发含 R2 的 Token 后，`StorageAdapter` 即可切换为 R2 实现。
3. **生产数据抢救**：原库 `/opt/mim/app/data/*.db` 只存在于已回收实例磁盘；本机 `services/mim-api/data/mim.db` 是开发库（59 用户，最新注册 11-25），**不是生产备份**。要留数据须在腾讯云做快照或短期续费，再导出 SQL 灌入 D1；当前 D1 为「种子数据 + 本轮冒烟夹具」，夹具包括：商品 `prod-edge-smoke`（`EDGE-SMOKE`，¥99.00，库存 10，`virtual_auto`）、`board-paid` 板块成员记录若干、冒烟账号 `member_no=102…109`、冒烟帖 `thread-01a23c4b-812f-7941-9ec6-97c6c62ec62b` 及其回复、举报 `report-01a23c4a-…`、订单 `ord-01a23c4b-b839-72fa-8a14-c7c26c9b27da`。正式对外前应清理这些夹具，冒烟账号口令均已在生成立即丢弃、无法再登录。
4. **支付异步通知**：`POST /payments/:channel/notify` 未实现（需真实渠道密钥与验签），交易域只做到「创建意图 + 明确不可用」，不做伪造成功。
