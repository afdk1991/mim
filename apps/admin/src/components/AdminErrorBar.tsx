/**
 * 后台共享错误条组件（2026-11-29）：统一各视图内联错误文案的类名与配色，
 * 配色走 --danger / --danger-soft / --danger-border 令牌，暗色自动适配。
 *
 * 纯展示组件：错误文案由调用方用 describeError() 转好后传入；
 * 可选重试槽接调用方的 reload 回调，不自带请求逻辑。
 */

/** 错误条入参：文案必填，重试回调与按钮文案可选 */
interface AdminErrorBarProps {
  message: string; // 已本地化的错误展示文案
  onRetry?: () => void; // 重试回调：传入后渲染重试按钮，缺省纯展示错误条
  retryLabel?: string; // 重试按钮文案，缺省「重试」
}

/** 错误条渲染：危险软底 + 危险描边 + 危险文字，右侧可选重试按钮 */
export function AdminErrorBar({ message, onRetry, retryLabel = '重试' }: AdminErrorBarProps) {
  // 返回错误条结构：文案 + 可选重试按钮
  return (
    <div className="admin-error-bar" role="alert">{/* alert 语义：屏幕阅读器即时播报错误 */}
      <span>{message}</span>{/* 错误文案：长错误码由样式层换行 */}
      {/* 有重试回调才渲染重试按钮，否则占位 null */}
      {onRetry ? (
        /* 重试按钮：样式复用既有 ghost small 按钮 */
        <button type="button" className="btn ghost small admin-error-bar__action" onClick={onRetry}>
          {retryLabel}{/* 重试按钮：样式复用既有 ghost small 按钮 */}
        </button> /* 重试按钮闭合 */
      ) : null} /* 无回调分支结束 */
    </div> /* 错误条容器闭合 */
  ); /* 返回闭合 */
} // AdminErrorBar 结束
