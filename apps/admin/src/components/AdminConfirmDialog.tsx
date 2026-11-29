/**
 * 后台共享确认弹窗（2026-11-29）：替代各视图里的原生 `window.confirm`。
 *
 * 纯展示 + 确认 / 取消回调，零第三方依赖：
 *   - 打开时焦点进入弹层，面板自身可承接初始焦点；
 *   - Tab / Shift+Tab 在弹窗首尾按钮间循环，焦点不落到背后页面；
 *   - Esc 触发取消；关闭后焦点归还给打开弹窗前的触发元素。
 * 焦点口径与前台 `useDialogTrap` 保持一致，仅按后台外壳裁剪。
 */

import { useEffect, useRef } from 'react'; // 副作用与元素引用
// 可聚焦元素选择器：链接、按钮、表单控件与显式 tabindex≥0
const FOCUSABLE_SELECTOR = [
  'a[href]', // 带地址的链接
  'button:not([disabled])', // 可用按钮
  'input:not([disabled])', // 可用输入框
  'select:not([disabled])', // 可用下拉
  'textarea:not([disabled])', // 可用多行输入
  '[tabindex]:not([tabindex="-1"])', // 显式可聚焦元素
].join(', '); // 合并为复合选择器

/** 弹窗入参 */
interface AdminConfirmDialogProps {
  /** 是否打开；false 时不渲染任何节点 */
  open: boolean;
  /** 弹窗标题 */
  title: string;
  /** 正文说明：通常描述操作后果与影响范围 */
  message?: string;
  /** 确认按钮文案，默认「确认」 */
  confirmText?: string;
  /** 取消按钮文案，默认「取消」 */
  cancelText?: string;
  /** 危险操作样式：确认按钮走危险色，用于删除 / 作废 / 撤销等不可逆动作 */
  danger?: boolean;
  /** 点确认回调；由调用方在内部执行实际写操作 */
  onConfirm: () => void;
  /** 点取消 / Esc / 遮罩回调；只关闭弹窗，不触发写操作 */
  onCancel: () => void;
} // AdminConfirmDialogProps 结束

/** 共享确认弹窗组件 */
export function AdminConfirmDialog({
  open, // 是否打开
  title, // 弹窗标题
  message, // 正文说明
  confirmText = '确认', // 确认按钮文案，缺省「确认」
  cancelText = '取消', // 取消按钮文案，缺省「取消」
  danger = false, // 是否危险操作样式
  onConfirm, // 确认回调
  onCancel, // 取消回调
}: AdminConfirmDialogProps) {
  // 弹层节点引用：用于焦点进入与 Tab 循环
  const panelRef = useRef<HTMLDivElement | null>(null);
  // 关闭前持有的焦点元素：关闭后归还
  const restoreRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    // 未打开不绑定任何监听
    if (!open) return;
    // 记录触发元素，便于关闭后归还焦点
    restoreRef.current = document.activeElement as HTMLElement | null;
    const panel = panelRef.current; // 弹层节点引用
    if (panel) panel.focus(); // 焦点进入弹层

    // 键盘处理：Esc 取消，Tab 在首尾按钮间循环
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') { // Esc 分支：等同取消
        event.preventDefault(); // 阻止冒泡到页面级快捷键
        onCancel(); // Esc 等同取消
        return; // 不再处理后续按键
      }
      if (event.key !== 'Tab' || !panel) return; // 只拦截 Tab 键
      const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)); // 收集可聚焦项
      if (items.length === 0) { // 无可聚焦项
        event.preventDefault(); // 无可聚焦项时拦截 Tab，避免焦点外泄
        return;
      }
      const first = items[0]; // 首项
      const last = items[items.length - 1]; // 末项
      const active = document.activeElement; // 当前焦点元素
      if (event.shiftKey && active === first) { // Shift+Tab 离开首项
        event.preventDefault(); // 阻止默认移出
        last.focus(); // 循环到末项
      } else if (!event.shiftKey && active === last) { // Tab 离开末项
        event.preventDefault(); // 阻止默认移出
        first.focus(); // 循环回首项
      }
    }; // 键盘处理结束

    window.addEventListener('keydown', onKeyDown); // 绑定全局键盘监听
    return () => { // 卸载清理
      window.removeEventListener('keydown', onKeyDown); // 卸载时解绑
      restoreRef.current?.focus?.(); // 焦点归还触发元素
    };
  }, [open, onCancel]); // 依赖：打开态与取消回调

  // 未打开不渲染遮罩与弹窗，避免占位节点遮挡后台列表
  if (!open) return null;

  return (
    // 遮罩层：点击空白处等同取消
    <div className="confirm-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      {/* 弹层面板：承接初始焦点与 Tab 循环 */}
      <div
        ref={panelRef} // 面板节点引用
        className="confirm-dialog" // 弹层样式类
        role="alertdialog" // 可访问性角色：告警对话框
        aria-modal="true" // 声明模态
        aria-label={title} // 可读标题
        tabIndex={-1} // 允许面板自身聚焦
      >
        {/* 标题行 */}
        <h3 className="confirm-dialog-title">{title}</h3>
        {/* 正文说明：缺省不渲染段落 */}
        {message ? <p className="confirm-dialog-message">{message}</p> : null}
        {/* 操作按钮行：取消 + 确认 */}
        <div className="confirm-dialog-actions">
          {/* 取消按钮：触发 onCancel */}
          <button className="btn ghost" type="button" onClick={onCancel}>
            {cancelText}
          </button>
          {/* 确认按钮：危险操作走危险色，默认自动聚焦 */}
          <button
            className={danger ? 'btn danger' : 'btn primary'} // 按 danger 切换色档
            type="button"
            onClick={onConfirm} // 触发 onConfirm
            autoFocus // 进入即聚焦确认按钮
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  );
} // AdminConfirmDialog 结束
