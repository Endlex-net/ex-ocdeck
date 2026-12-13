import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * 真实可用的程序焦点目标：已连接、未 disabled，且自身与所有祖先均未 display:none / visibility:hidden。
 * 不依赖业务计数推断隐藏状态；供弹层恢复与工作区焦点回退共用。
 */
export function isUsableFocusTarget(element: HTMLElement | null | undefined): boolean {
  if (!element?.isConnected) return false;
  if ((element as { disabled?: boolean }).disabled) return false;
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}

/**
 * 并行工作区弹层（添加栏位 / 栏位更多菜单）共用的非模态 disclosure 行为：
 * - 打开时聚焦首个可用控件（调用方保证打开时必有可用控件）；
 * - Escape 与完成操作请求归还焦点：在提交后依次取原触发器、调用方兜底目标中首个可用者，
 *   避免同栏排序移动 DOM 时丢焦，也避免完成加入后触发器已禁用导致焦点落到 body；
 * - 外部 pointerdown / focusin 仅关闭，不归还焦点，不抢用户明确点击的新焦点。
 */
export function useParallelPopover(
  initialFocusSelector: string,
  onOpen?: () => void,
  fallbackFocus?: () => HTMLElement | undefined,
) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const restoreRef = useRef(false);

  const dismiss = useCallback((restoreFocus: boolean) => {
    restoreRef.current = restoreFocus;
    setOpen(false);
  }, []);

  const toggle = () => {
    if (open) {
      dismiss(true);
      return;
    }
    onOpen?.();
    setOpen(true);
  };

  useLayoutEffect(() => {
    if (!open) return;
    popoverRef.current?.querySelector<HTMLElement>(initialFocusSelector)?.focus();
  }, [open, initialFocusSelector]);

  useLayoutEffect(() => {
    if (!restoreRef.current) return;
    restoreRef.current = false;
    [triggerRef.current, fallbackFocus?.()].find((el) => isUsableFocusTarget(el))?.focus();
  });

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: Event) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismiss(true);
    };
    document.addEventListener('pointerdown', onOutside);
    document.addEventListener('focusin', onOutside);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onOutside);
      document.removeEventListener('focusin', onOutside);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, dismiss]);

  return { open, wrapRef, triggerRef, popoverRef, toggle, dismiss };
}
