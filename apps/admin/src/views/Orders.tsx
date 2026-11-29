// 订单管理：商城订单只读总览，处理动作收敛在「发货与售后」；状态筛选与分页走服务端，关键词在当前页本地过滤
import { useState } from 'react';
// 引入错误文案翻译器：把后端错误对象翻译成界面可读提示
import { describeError } from '../api';
// 引入凭证类型：约束组件入参的会话凭证结构
import type { Credential } from '../api';
// 引入后台订单列表接口：拉取发货侧订单行数据（服务端筛选 + 分页）
import { listShipmentOrders } from '../api-shop-admin';
// 引入订单行与筛选类型：约束列表行结构与过滤取值范围
import type { AdminShipmentOrderRow, ShipmentFilter } from '../api-shop-admin';
// 引入异步数据钩子：封装加载中 / 错误 / 数据三态的请求编排
import { useAsync } from '../hooks';
import { AdminEmptyState, AdminErrorBar, AdminSkeleton } from '../components'; // 共享展示组件

/** 入参：凭证与实时权限码 */
interface Props {
  // 当前会话凭证：随接口请求带上鉴权信息
  credential: Credential;
  // 实时权限码列表：本视图只读，不做按钮级门禁
  permissions: string[];
  // 视图跳转：直达发货与售后工作台
  onNavigate?: (view: 'shipments') => void;
}

/** 订单状态中文口径：与 shop_orders.status 一一对应 */
const STATUS_LABEL: Record<string, string> = {
  pending: '待支付', // 待支付：用户尚未完成付款
  paid: '已支付', // 已支付：付款成功，待发货或已发货
  delivered: '已签收', // 已签收：物流履约完成
  refunded: '已退款', // 已退款：售后退款闭环
  cancelled: '已取消', // 已取消：订单作废不再履约
};

/** 服务端状态筛选选项：与后端 /admin/shop/orders 的 status 枚举对齐，all 为全量 */
const STATUS_FILTERS: Array<{ value: ShipmentFilter; label: string }> = [
  { value: 'all', label: '全部状态' },
  { value: 'to_ship', label: '待发货' },
  { value: 'shipped', label: '已发货' },
  { value: 'delivered', label: '已签收' },
  { value: 'pending_payment', label: '待支付' },
  { value: 'refunded', label: '已退款' },
];

/** 每页条数：与后台其他列表分页口径一致 */
const PAGE_SIZE = 20;

/** 分转元，保留两位小数 */
function formatYuan(cents: number): string {
  // 后端金额以分存储，展示时除以 100 并补齐两位小数
  return `¥${(cents / 100).toFixed(2)}`;
}

/** 订单管理主视图 */
export function Orders({ credential, onNavigate }: Props) {
  // 服务端状态筛选：默认全部，切换时回到第一页
  const [status, setStatus] = useState<ShipmentFilter>('all');
  // 当前分页偏移量
  const [offset, setOffset] = useState(0);
  // 搜索关键词状态：受控输入框，在当前页本地过滤
  const [keyword, setKeyword] = useState('');

  // 异步拉取订单列表：状态 / 偏移变化时重新请求，回读真实 total
  const state = useAsync(
    () => listShipmentOrders(credential, status, { limit: PAGE_SIZE, offset }),
    [credential, status, offset],
  );

  // 当前页行：数据未就绪时用空数组
  const pageRows = state.data?.items ?? [];
  // 同条件匹配总数：用于分页器与页头计数
  const total = state.data?.total ?? 0;

  // 本地关键词过滤：对订单号、商品名、商品编码、昵称做大小写不敏感包含匹配（仅当前页）
  const rows = pageRows.filter((row) => {
    // 归一化查询词：去首尾空白并转小写，匹配不区分大小写
    const q = keyword.trim().toLowerCase();
    // 空关键词直接保留当前页全部行
    if (!q) return true;
    // 任一字段命中即保留该行：订单号 / 商品名 / 商品编码 / 用户昵称
    return (
      row.id.toLowerCase().includes(q) ||
      row.product_name.toLowerCase().includes(q) ||
      row.product_code.toLowerCase().includes(q) ||
      (row.user_nickname ?? '').toLowerCase().includes(q)
    );
  });

  /** 切换服务端状态：重置关键词与分页到第一页 */
  function changeStatus(next: ShipmentFilter): void {
    setStatus(next);
    setOffset(0);
    setKeyword('');
  } // changeStatus 结束

  return (
    <div className="page">
      {/* 页头：标题与视图说明，提示发货售后在另一视图处理 */}
      <header className="page-head">
        <h1>订单管理</h1>
        <p className="page-desc">这里按时间倒序查看全部商城订单与支付状态；发货、签收与售后处理请进入「发货与售后」。</p>
      </header>

      <div className="panel">
        {/* 面板头：标题与匹配总数 */}
        <div className="panel-head">
          <h3>订单总览</h3>
          <span className="muted">共 {total} 条</span>
        </div>

        {/* 状态筛选 + 搜索框：状态走服务端，关键词在当前页本地过滤 */}
        <div className="row">
          <select aria-label="按状态筛选" value={status} onChange={(event) => changeStatus(event.target.value as ShipmentFilter)}>
            {STATUS_FILTERS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
          <input
            aria-label="搜索订单"
            placeholder="搜索订单号 / 商品 / 用户"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
          />
        </div>

        {/* 加载中提示：异步请求未返回前展示骨架占位 */}
        {state.loading ? <AdminSkeleton variant="row" count={3} /> : null}
        {/* 错误提示：请求失败时展示翻译后的错误文案，可重试 */}
        {state.error ? <AdminErrorBar message={describeError(state.error)} onRetry={state.reload} /> : null}
        {/* 空态分流：服务端结果为空与当前页搜索无匹配给出不同说明文案 */}
        {!state.loading && !state.error && rows.length === 0 ? (
          pageRows.length === 0 ? (
            <AdminEmptyState kind="data" title="当前状态下没有订单" hint="调整状态筛选后重新查询；可先到「商品管理」确认商品已上架。" />
          ) : (
            <AdminEmptyState kind="search" title="当前页没有匹配的订单" hint="换个关键词试试，或翻到其他页。" />
          )
        ) : null}

        {/* 列表区：存在匹配行时才渲染订单表格 */}
        {rows.length > 0 ? (
          <table className="table">
            <thead>
              <tr>
                <th>订单</th>
                <th>商品</th>
                <th>用户</th>
                <th>实付</th>
                <th>状态</th>
                <th>下单时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row: AdminShipmentOrderRow) => (
                <tr key={row.id}>
                  <td>
                    <code>{row.id.slice(0, 12)}</code>
                  </td>
                  <td>
                    {row.product_name}
                    <div className="muted">{row.product_code}</div>
                  </td>
                  <td>{row.user_nickname ?? row.user_id}</td>
                  <td>
                    {formatYuan(row.payable_cents)} × {row.quantity}
                  </td>
                  <td>
                    <span className={row.status === 'paid' ? 'badge' : 'badge draft'}>
                      {STATUS_LABEL[row.status] ?? row.status}
                    </span>
                  </td>
                  <td className="muted">{row.created_at}</td>
                  <td>
                    {onNavigate ? (
                      <button className="btn ghost small" type="button" onClick={() => onNavigate('shipments')}>
                        发货 / 售后
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}

        {/* 分页条：上一页 / 当前区间 / 下一页，按 PAGE_SIZE 翻页 */}
        <div className="pager">
          <button className="btn ghost" type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>上一页</button>
          <span className="muted">{total === 0 ? '0 / 0' : `${offset + 1}-${Math.min(offset + PAGE_SIZE, total)} / ${total}`}</span>
          <button className="btn ghost" type="button" disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>下一页</button>
        </div>
      </div>
    </div>
  );
}
