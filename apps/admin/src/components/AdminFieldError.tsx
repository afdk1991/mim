/**
 * 后台字段级错误提示（2026-11-29）：紧跟输入框的就地红字，
 * 统一替换四个视图里重复的内联 `style={{ color: 'var(--danger)', fontSize: 'var(--fs-xs)' }}` 片段。
 *
 * 纯展示组件：无错误时不占位；文案由调用方校验后传入。
 */

/** 字段错误入参：错误文案可选，缺省不渲染节点 */
interface AdminFieldErrorProps {
  text?: string; // 字段校验错误文案
}

/** 字段错误渲染：危险文字令牌 + 最小字号档 */
export function AdminFieldError({ text }: AdminFieldErrorProps) {
  if (!text) return null; // 无错误不占位
  return <span className="admin-field-error">{text}</span>;
} // AdminFieldError 结束
