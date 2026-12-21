import type { KeyboardEvent } from 'react';
import type { LspNavLocation } from '../../types';

export interface NavUsagesPopupProps {
  references: LspNavLocation[];
  includeTests: boolean;
  excludedTestCount: number;
  truncated: boolean;
  /** toggle 切换的重新请求在途：禁用 toggle，展示加载态。 */
  loading: boolean;
  onToggleTests: () => void;
  onPick: (loc: LspNavLocation) => void;
  onClose: () => void;
}

/** 用法列表弹窗（kind=references）：条目点击跳库内文件行，或库外条目交由外部 IDE 唤起；含测试 toggle 触发重新请求（服务端过滤）。 */
export function NavUsagesPopup({
  references,
  includeTests,
  excludedTestCount,
  truncated,
  loading,
  onToggleTests,
  onPick,
  onClose,
}: NavUsagesPopupProps) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') onClose();
  };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal nav-usages"
        role="dialog"
        aria-label="用法"
        onKeyDown={onKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-title nav-usages-head">
          <span>用法 {references.length}</span>
          <button
            type="button"
            className="btn btn-small btn-ghost"
            aria-pressed={includeTests}
            disabled={loading}
            onClick={onToggleTests}
          >
            {includeTests ? '已含测试' : `含测试 ${excludedTestCount}`}
          </button>
        </div>
        <div className="modal-body">
          {loading && <div className="empty">加载中…</div>}
          <ul className="nav-usages-list">
            {references.map((loc, i) => {
              const text = loc.external ? (loc.externalPath ?? '') : loc.path;
              return (
                <li key={`${text}:${loc.line}:${loc.character}:${i}`}>
                  <button
                    type="button"
                    className={loc.external ? 'nav-usages-item nav-usages-external mono' : 'nav-usages-item mono'}
                    title={text}
                    onClick={() => onPick(loc)}
                  >
                    <span className="nav-usages-loc">
                      {text}:{loc.line + 1}
                      {loc.external && <span className="nav-usages-tag">外部</span>}
                    </span>
                    {loc.preview && <span className="nav-usages-preview">{loc.preview}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
          {!includeTests && excludedTestCount > 0 && (
            <p className="header-meta">已过滤 {excludedTestCount} 条测试引用</p>
          )}
          {truncated && <p className="header-meta">结果已截断，仅显示部分用法</p>}
        </div>
      </div>
    </div>
  );
}
