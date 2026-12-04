/**
 * 社区列表骨架屏（2026-11-25 由 Community.tsx 拆分）：
 * 结构与 .community-card 一致（10:7 封面 + 元信息 / 两行标题 / 摘要 / 数据行），
 * 加载完成后原位替换不跳动。
 */

/** 列表骨架：6 张占位卡片，纯展示无状态 */
export function ThreadSkeleton() {
  return (
    <>
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} className="community-skeleton-card">
          <div className="skeleton community-skeleton-cover" /> {/* 封面占位：与真实卡片同比例，避免加载后跳动 */}
          <div className="community-skeleton-body">
            <span className="skeleton skeleton-line short" /> {/* 元信息行：作者 / 时间 */}
            <span className="skeleton skeleton-line tall" /> {/* 标题首行 */}
            <span className="skeleton skeleton-line tall mid" /> {/* 标题次行，稍短以模拟折行 */}
            <span className="skeleton skeleton-line thin" /> {/* 摘要首行 */}
            <span className="skeleton skeleton-line thin mid" /> {/* 摘要次行 */}
            <span className="skeleton skeleton-line short" /> {/* 数据行：浏览 / 点赞 */}
          </div>
        </div>
      ))}
    </>
  );
}
