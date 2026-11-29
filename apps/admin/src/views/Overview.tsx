// 概览视图：身份自检 + 业务统计面板（用户 / 订单 / 成交额 / 待办分组），常用入口直达对应后台
import type { Credential } from '../api';
// 身份类型与概览统计类型：均为编译期类型，不产生运行期依赖
import type { AdminIdentity, OverviewStats } from '../api';
import { describeError, fetchOverview } from '../api'; // 概览统计只读端点 + 统一错误文案
import { useAsync } from '../hooks'; // 统一异步加载
import { AdminEmptyState, AdminErrorBar, AdminSkeleton } from '../components'; // 共享展示组件

// 概览可直达的后台视图集合：仅含本页按钮实际跳转的目标，避免把整棵 ViewKey 透进子组件
type OverviewOpen =
  | 'contentOps'
  | 'products'
  | 'orders'
  | 'withdrawals'
  | 'communityAdmin'
  | 'shipments'
  | 'realname'
  | 'reports'
  | 'appeals'
  | 'deletions';

// 组件入参：身份信息由 App 统一加载后下发，凭证用于请求概览统计
interface OverviewProps {
  // 当前会话凭证：随概览统计请求带上鉴权信息
  credential: Credential;
  // 当前身份、角色与权限
  identity: AdminIdentity;
  // 常用入口：点击后由外壳切换到对应视图
  onOpen: (view: OverviewOpen) => void;
} // OverviewProps 结束

/** 分转元，保留两位小数；概览成交额与订单金额统一走分存储 */
function formatYuan(cents: number): string {
  return `¥${(cents / 100).toFixed(2)}`;
}

/** 待办入口配置：待办计数 → 文案 / 目标视图 / 所需权限，缺权限时给灰态不可点 */
const TODO_TARGETS: Array<{
  key: keyof OverviewStats['todos']; // 待办分组键
  label: string; // 待办名称
  view: OverviewOpen; // 直达视图
  permission: string; // 进入该视图所需最小权限码
}> = [
  { key: 'boards', label: '待审板块', view: 'communityAdmin', permission: 'appearance:write' },
  { key: 'to_ship', label: '待发货', view: 'shipments', permission: 'commerce:write' },
  { key: 'after_sales', label: '待售后', view: 'shipments', permission: 'commerce:write' },
  { key: 'withdrawals', label: '处理中提现', view: 'withdrawals', permission: 'commerce:write' },
  { key: 'realname', label: '待实名审核', view: 'realname', permission: 'user:read' },
  { key: 'reports', label: '待处理举报', view: 'reports', permission: 'commerce:write' },
  { key: 'appeals', label: '待处理申诉', view: 'appeals', permission: 'content:write' },
  { key: 'pending_deletion', label: '待注销账号', view: 'deletions', permission: 'user:read' },
]; // TODO_TARGETS 结束

// 概览组件：身份卡片 + 统计面板 + 生效角色 / 权限明细
export function Overview({ credential, identity, onOpen }: OverviewProps) {
  // 身份来源文案：引导通道与账号通道的权限计算方式不同，需明确区分
  const source = identity.bootstrap ? '引导令牌（超管通道）' : '账号登录（RBAC）';
  // 主体标识：引导通道没有真实用户
  const subject = identity.user ? `${identity.user.display_name}（${identity.user.id}）` : '—';
  // 所属地区：多区域部署时用于确认数据边界
  const region = identity.user ? identity.user.region : '全部';
  // 角色数量与权限数量
  const roleCount = identity.roles.length;
  // 权限点数量：与角色数量并列展示，并复用于下方空态分支判断，避免 JSX 里重复取 length
  const permissionCount = identity.permissions.length;
  // 常用入口按权限显示：无对应写权限时不给死按钮
  const canAppearance = identity.permissions.includes('appearance:write');
  const canCommerce = identity.permissions.includes('commerce:write');

  // 概览统计面板：随凭证变化重新拉取；rbac:read 之外的身份后端会 403，错误走下方错误条
  const statsState = useAsync(() => fetchOverview(credential), [credential]);
  const stats = statsState.data;

  // 身份卡片数据：抽到 TS 位置便于加注释
  const cards = [
    { label: '身份来源', value: source }, // 卡片一：区分超管引导令牌与 RBAC 账号两条鉴权通道
    { label: '当前主体', value: subject }, // 卡片二：展示操作者身份，审计排查时定位到人
    { label: '数据区域', value: region }, // 卡片三：展示数据边界，多区域部署时防止误判串数据
    { label: '角色 / 权限', value: `${roleCount} / ${permissionCount}` }, // 卡片四：数量概览，一眼看出授权是否过少
  ]; // 卡片数组结束：统一 {label,value} 结构，让下方 map 渲染逻辑保持一致

  // 统计面板三组指标：用户 / 订单 / 成交额，数据未就绪时给占位短横线
  const metricCards = stats
    ? [
        { label: '在职用户', value: String(stats.users.active) }, // 在职（active）用户数
        { label: '待注销用户', value: String(stats.users.pending_deletion) }, // 待注销（pending_deletion）用户数
        { label: '订单总数', value: String(stats.orders.total) }, // 订单总数
        { label: '已支付订单', value: String(stats.orders.paid) }, // 已支付口径（paid / delivered）
        { label: '已签收订单', value: String(stats.orders.delivered) }, // 已签收（delivered）
        { label: '成交额（暂定口径）', value: formatYuan(stats.gmv_cents) }, // GMV 为暂定口径（B-25 待确认），不新增财务承诺文案
      ]
    : [];

  return (
    <div className="page">
      <div className="page-head">
        <h1>概览</h1>
        <span className="count">权限每请求实时查库，变更后刷新即生效</span>
      </div>
      <p className="page-desc">这里是管理后台的起点：查看当前身份、生效角色与权限范围、业务统计与待办分组，并从左侧「全局与功能 / 页面与显示 / 内容与社区 / 用户与互动 / 商城与商品 / 支付与付费 / 系统与安全」七组入口进入具体功能。</p>

      <div className="row" style={{ marginBottom: 'var(--sp-4)' }}>
        {canAppearance ? (
          <button className="btn primary" type="button" onClick={() => onOpen('contentOps')}>发布公告</button>
        ) : null}
        {canCommerce ? (
          <button className="btn ghost" type="button" onClick={() => onOpen('products')}>商品管理</button>
        ) : null}
        {canCommerce ? (
          <button className="btn ghost" type="button" onClick={() => onOpen('orders')}>查看订单</button>
        ) : null}
        {canCommerce ? (
          <button className="btn ghost" type="button" onClick={() => onOpen('withdrawals')}>提现审核</button>
        ) : null}
      </div>

      {/* 业务统计面板：加载骨架 / 错误重试 / 空态前置，再渲染指标与待办 */}
      <section className="panel" style={{ marginBottom: 'var(--sp-4)' }}>
        <div className="panel-head">
          <h3>业务统计</h3>
          <span className="muted">成交额为暂定口径，最终以财务确认口径为准</span>
        </div>

        {statsState.loading ? <AdminSkeleton variant="card" count={3} /> : null}
        {statsState.error ? <AdminErrorBar message={describeError(statsState.error)} onRetry={statsState.reload} /> : null}
        {!statsState.loading && !statsState.error && !stats ? (
          <AdminEmptyState kind="data" title="暂无统计数据" hint="后端概览端点未返回数据，可稍后刷新重试。" />
        ) : null}

        {stats ? (
          <>
            <div className="cards">
              {metricCards.map((card) => (
                <div className="card" key={card.label}>
                  <div className="card-label">{card.label}</div>
                  <div className="card-value">{card.value}</div>
                </div>
              ))}
            </div>

            {/* 待办分组：计数直达对应队列；缺权限的入口置灰不可点 */}
            <div className="cards" style={{ marginTop: 'var(--sp-3)' }}>
              {TODO_TARGETS.map((todo) => {
                const count = stats.todos[todo.key]; // 待办计数
                const allowed = identity.permissions.includes(todo.permission); // 是否具备进入该视图的权限
                return (
                  <button
                    type="button"
                    key={todo.key}
                    className="card"
                    disabled={!allowed}
                    onClick={() => onOpen(todo.view)}
                    style={{ textAlign: 'left', cursor: allowed ? 'pointer' : 'not-allowed' }}
                  >
                    <div className="card-label">{todo.label}</div>
                    <div className="card-value">{count}</div>
                  </button>
                );
              })}
            </div>
          </>
        ) : null}
      </section>

      {/* 身份指标卡片区：四张卡片横向栅格排列 */}
      <div className="cards">
        {cards.map((card) => (
          <div className="card" key={card.label}>
            <div className="card-label">{card.label}</div>
            <div className="card-value">{card.value}</div>
          </div>
        ))}
      </div>

      <div className="split" style={{ marginTop: 'var(--sp-4)' }}>
        <div className="panel">
          <div className="panel-head">
            <h3>生效角色</h3>
          </div>
          {roleCount === 0 ? (
            <AdminEmptyState kind="data" title="未授予任何角色" hint="需先到角色管理为本账号授权。" />
          ) : (
            <div>
              {identity.roles.map((role) => (
                <span className="badge builtin" key={role}>
                  {role}
                </span>
              ))}
            </div>
          )}
        </div>
        <div className="panel">
          <div className="panel-head">
            <h3>生效权限</h3>
          </div>
          {permissionCount === 0 ? (
            <AdminEmptyState kind="forbidden" title="无权限" hint="当前身份未被授予任何权限点。" />
          ) : (
            <div>
              {identity.permissions.map((permission) => (
                <span className="badge" key={permission}>
                  {permission}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
} // Overview 组件结束
