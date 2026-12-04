# Mim 迁移到 Cloudflare 全免费方案 · 可行性验证报告

- 日期：2026-12-03
- 背景：腾讯云 CVM `115.159.159.11` 到期不续费，`zy.laal.top` / `api.laal.top` 全部失联（三公共解析器均指向该 IP，ping 100% 丢包，22/80/443 全关）。
- 选定方案：**B —— 整体迁到 Cloudflare 免费层（Workers/Pages Functions + D1 + R2）**。
- 本报告只记录**已经跑通的事实**与**尚未解决的真实阻碍**，不含估算性结论。

---

## 1. 已完成并取得实证的部分

### 1.1 D1 数据库（已建、已灌全量 schema）

| 项 | 值 |
|---|---|
| 库名 / ID | `mim` / `b37e1422-a02f-46f9-b82c-4cf2b3d1b105` |
| 区域 | WNAM（美国西部） |
| 建表 | 113 张（+1 张内部 `_cf_KV` = 114） |
| 索引 | 255 |
| 种子 | `announcements` 15 条、`community_boards` 1 条、`site_settings` 2 条 |
| 导入结果 | 303 条语句成功 / 0 错误（113 建表 + 32 补列 + 162 索引与种子） |

导入过程踩到的三个坑（已解决，写进可复用脚本）：

1. **不能整份文件一次性上传** —— 跨文件依赖会在第一条语句处失败（`no such column: recommend_score`）。
2. **`ALTER_ADD:` 指令行没有分号**，必须先在行级剥离再拆语句，否则会把后面的 `CREATE TABLE` 整条吞掉（曾导致 `announcements`、`community_threads` 等表全部缺失）。
3. `PRAGMA foreign_keys = ON;` D1 不支持，需剔除；索引必须在补列之后执行。

最终采用三阶段顺序执行：A 建表 → B 补列（`ALTER TABLE ... ADD COLUMN`）→ C 索引与种子。

> ⚠️ 本机 `wrangler d1 execute --local` 在 Windows 上完全不可用（单条 `CREATE TABLE probe_t` 都报 `internal error`），**不要用它做本地验证**，一律走 `--remote` 或 REST API。

### 1.2 运行时可达性（关键发现）

| 地址 | 本地 | 云主机 | 结论 |
|---|---|---|---|
| `*.workers.dev` | 000 / 20s 超时 | 000 / 20s 超时 | DNS 被污染，解析到 `face:b00c::` 黑洞地址 |
| `*.pages.dev` | 200 | 200 | 解析到真实 Cloudflare IPv6（`2606:4700:310c::`），可正常访问 |

所以**不是 Cloudflare 不可用，只是 `workers.dev` 这个域名在中国被污染**。同一个 Worker 改挂 `*.pages.dev` 即可从国内直连。

### 1.3 API 已真实跑起来（Pages Functions + D1）

- 项目：Cloudflare Pages `mim-api`，预览 `https://mim-api.pages.dev`
- 代码：`_worker.js` 高级模式（单文件 fetch handler），绑定 D1 `MIM_DB`
- 实测（本机直连，非代理）：

```
GET https://mim-api.pages.dev/healthz
200 {"status":"ok","service":"mim-api-cf","runtime":"cloudflare-workers","d1":true}

GET https://mim-api.pages.dev/api/v1/community/boards
200 {"boards":[{"slug":"paid","name":"知识付费",...,"thread_count":0,...}]}
```

第一条证明运行时与 D1 绑定正常，第二条证明**与现有 `services/mim-api/src/routes/community.ts` 同形的 SQL 可以直接在 D1 上执行**（匿名只读、子查询计数全部通过）。

### 1.4 域名侧（比预期好）

- Cloudflare 账号 `a799197458978d508f927083360c635b` 下**已有 zone `mixm.top`**（`834565bb3d0c20025abe2d7420c8ffcd`），DNS 可直接由 Cloudflare 托管。
- 已通过 API 给 Pages 项目挂上自定义域 `mim-api.mixm.top`（状态 `pending`，`CNAME record not set`）。
- **但当前 OAuth 令牌没有 DNS 编辑权限**（`GET /zones/.../dns_records` 返回 10000 Authentication error），所以那条 CNAME 我加不了，需要你在 Cloudflare 后台补一条，或给一个带 `Zone:DNS:Edit` 的 API Token。

---

## 2. 尚未解决的阻碍（按严重程度）

| # | 阻碍 | 事实 | 可选处理 |
|---|---|---|---|
| 1 | **后端 96% 的代码要改异步** | `services/mim-api/src` 100 个 ts / 22,341 行，**966 处 `db.prepare()/transaction()/exec()` 同步调用**，分布在 46 个文件；`better-sqlite3` 是同步原生驱动，D1 只有异步 API | 必须把数据访问改为 `await` 链，`async` 要沿调用链传染到路由层；这是本次迁移的**主要工作量**，不是配置问题 |
| 2 | **Express 5 跑不了 Workers** | `express` 依赖 Node 的 `http`/`net` 栈 | 路由层换 Hono（或手写路由），中间件、`req.user` 注入、错误处理都要重做 |
| 3 | **口令哈希超 CPU 预算** | `src/auth.ts` 用 `bcryptjs` `hashSync(code, 10)` / `compareSync`，cost=10 在 JS 里是几十毫秒级；免费 Workers 单请求 CPU 上限 10ms | 改 WebCrypto（PBKDF2 低迭代）并给存量 bcrypt 哈希做在线迁移；或接受付费 Workers（$5/月） |
| 4 | **实时 IM 无 Durable Objects** | `ws@8` 长连接在 Workers 不可用；Durable Objects 免费计划不开放 | 降级为轮询 / 或接受 IM 暂时不可用 |
| 5 | **媒体无 R2 权限** | `wrangler whoami` 无 `r2 (write)`；`wrangler r2 bucket list` 直接失败 | 需要重新 `wrangler login`（勾选 R2）或给带 R2 的 Token；否则图片/视频无处落地 |
| 6 | **生产数据没救** | 到期实例上 `/opt/mim/app/data/*.db` 是唯一副本；本机 `services/mim-api/data/mim.db` 316.73 MB 经确认为**开发库**（59 用户、member_no 102–173、最新注册 2026-11-25），不是生产备份 | 要么续费一月开机导出 / 做快照挂载拷库，要么接受空库重开 |

---

## 3. 下一步（建议顺序）

1. **补 CNAME**（你操作，1 分钟）：Cloudflare 后台 → `mixm.top` → DNS → 新增 `mim-api` → CNAME → `mim-api.pages.dev`，**开代理（橙云）**。挂上后 `https://mim-api.mixm.top/api/v1/healthz` 即可替代原 `api.laal.top`。
2. **抢数据（你决定）**：这是唯一不可逆的一项。若还想要原用户/订单/钱包流水，请在腾讯云控制台做磁盘快照或短期续费，我远程导出成 SQL 再灌进 D1。**过了保留期就彻底没有了。**
3. **代码分阶段迁**（我做）：
   - 阶段 1：匿名只读 API（board/thread/announcement/gallery/content/site config）→ 前端立刻不再是空壳；
   - 阶段 2：鉴权（WebCrypto 口令 + JWT）+ 注册登录；
   - 阶段 3：写操作（发帖/评论/点赞/收藏/上传）；
   - 阶段 4：交易（订单/支付；支付渠道 SDK 多为 Node 专用，需逐个替换或走外部中转）；
   - 阶段 5：IM 降级方案 + 媒体迁 R2。
4. **仓库侧**：把 `_worker.js` / `wrangler.toml` / D1 导入脚本正式落到 `services/mim-api-cf/`，并把 CI 的「发布到生产服务器」作业改到 Cloudflare（原 deploy.yml 的 SSH 发布已永久失效）。

---

## 4. 可复用脚本（当前在 agent 工作区，未入库）

| 文件 | 用途 |
|---|---|
| `d1-spike/import-d1.mjs` | D1 全量导入器：`node import-d1.mjs <accountId> <databaseId>`，行级剥离 `ALTER_ADD` → 拆语句 → 三阶段 A/B/C → REST 逐条执行 → 自动跳过 `already exists` |
| `d1-spike/worker.mjs` | 验证 Worker：`/healthz`、`/api/v1/healthz`、`/api/v1/community/boards` |
| `d1-spike/pages-api/` | Pages 版本（`dist/_worker.js` + `wrangler.toml`），当前线上跑的就是这套 |

---

## 5. 一句话结论

**运行时可行性已经证实**：D1 装得下全量 schema，Pages Functions 能执行同形 SQL，`*.pages.dev` 在国内可直连，`mixm.top` 域名已在 Cloudflare 手上。

**真正的成本不在部署，而在把 966 处同步 SQL 调用改成异步、把 Express 换成 Hono、把 bcrypt 换掉** —— 这是代码工程，不是配置工程。数据抢救是唯一的时间敏感项。
