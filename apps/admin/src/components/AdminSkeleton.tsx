/**
 * 后台共享骨架组件（2026-11-29）：列表卡 / 文本行 / 详情三态占位。
 *
 * 纯展示组件：只渲染占位块，不接接口；请求结束后由真实列表或空态原位替换，
 * 骨架尺寸对齐真实卡片 / 行，避免加载完成后布局跳动。
 */

/** 骨架形态：card=面板卡片；row=表格 / 台账文本行；detail=详情区块 */
export type AdminSkeletonVariant = 'card' | 'row' | 'detail';

/** 骨架入参：形态 + 条数（detail 形态忽略条数，固定一组正文行） */
interface AdminSkeletonProps {
  variant?: AdminSkeletonVariant; // 列表形态，缺省 row
  count?: number; // 骨架条数，缺省 3
}

/** 卡片形态骨架：封面占位 + 标题 / 摘要两行 */
function CardSkeleton({ index }: { index: number }) {
  // 返回卡片骨架占位块
  return (
    <div key={index} className="admin-skeleton-card">{/* 与真实卡片同表面同圆角 */}
      <div className="admin-skeleton__block admin-skeleton__cover" />{/* 封面槽位 */}
      <div className="admin-skeleton__block" style={{ height: 14, width: '62%' }} />{/* 标题行 */}
      <div className="admin-skeleton__block" style={{ height: 10, width: '88%' }} />{/* 摘要行 */}
    </div> /* 卡片占位容器闭合 */
  ); /* 卡片骨架返回闭合 */
} // CardSkeleton 结束

/** 文本行形态骨架：标题占位 + 元信息短占位，对齐表格 / 台账行 */
function RowSkeleton({ index }: { index: number }) {
  // 返回文本行骨架占位块
  return (
    <div key={index} className="admin-skeleton-row">{/* 与真实列表行同表面 */}
      <div className="admin-skeleton__block admin-skeleton__title" />{/* 标题占位：占满剩余宽度 */}
      <div className="admin-skeleton__block admin-skeleton__meta" />{/* 元信息占位短行 */}
    </div> /* 行占位容器闭合 */
  ); /* 行骨架返回闭合 */
} // RowSkeleton 结束

/** 详情形态骨架：短分类行 + 大标题 + 多行正文 */
function DetailSkeleton() {
  // 返回详情骨架占位块
  return (
    <div className="admin-skeleton-detail">{/* 详情占位纵向容器 */}
      <div className="admin-skeleton__block admin-skeleton__line admin-skeleton__line--short" />{/* 分类短行 */}
      <div className="admin-skeleton__block admin-skeleton__heading" />{/* 大标题行 */}
      <div className="admin-skeleton__block admin-skeleton__line" />{/* 正文第一行 */}
      <div className="admin-skeleton__block admin-skeleton__line" />{/* 正文第二行 */}
      <div className="admin-skeleton__block admin-skeleton__line admin-skeleton__line--short" />{/* 摘要短行 */}
    </div> /* 详情占位容器闭合 */
  ); /* 详情骨架返回闭合 */
} // DetailSkeleton 结束

/** 骨架入口：按形态渲染 N 条占位；加载结束后调用方用真实内容或空态替换 */
export function AdminSkeleton({ variant = 'row', count = 3 }: AdminSkeletonProps) {
  // 生成 0..count-1 序号数组，供 map 渲染多条占位
  const rows = Array.from({ length: count }, (_, index) => index); // 生成 0..count-1 序号
  // 分支一：卡片网格形态
  if (variant === 'card') { // 卡片网格形态
    // 返回卡片骨架容器
    return (
      <div className="admin-skeleton" role="status" aria-label="loading">{/* status 语义：加载中占位 */}
        {/* 逐条渲染卡片骨架 */}
        {rows.map((index) => <CardSkeleton key={index} index={index} />)}
      </div> /* 卡片容器闭合 */
    ); // 卡片骨架结束
  }
  // 分支二：详情形态，固定一组正文行
  if (variant === 'detail') { // 详情形态：固定一组正文行
    // 返回详情骨架容器
    return (
      <div className="admin-skeleton" role="status" aria-label="loading">{/* 详情骨架 status 语义 */}
        <DetailSkeleton />
      </div> /* 详情容器闭合 */
    ); // 详情骨架结束
  }
  // 默认分支：文本行形态
  return (
    <div className="admin-skeleton" role="status" aria-label="loading">{/* 文本行形态 */}
      {/* 逐条渲染行骨架 */}
      {rows.map((index) => <RowSkeleton key={index} index={index} />)}
    </div> /* 行容器闭合 */
  ); // 行骨架结束
} // AdminSkeleton 结束
