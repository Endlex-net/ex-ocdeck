import { useMemo, useState, type KeyboardEvent } from 'react';
import type { LspNavLocation, LspNavSymbolKind, LspNavUsageKind } from '../../types';

export interface NavUsagesPopupProps {
  references: LspNavLocation[];
  symbolName?: string;
  symbolKind?: LspNavSymbolKind;
  includeTests: boolean;
  includeGenerated: boolean;
  excludedTestCount: number;
  excludedGeneratedCount: number;
  truncated: boolean;
  /** toggle 切换的重新请求在途：禁用 toggle，展示加载态。 */
  loading: boolean;
  onToggleTests: () => void;
  onToggleGenerated: () => void;
  onPick: (loc: LspNavLocation) => void;
  onClose: () => void;
}

type UsageGroupKey = LspNavUsageKind | 'other' | 'tests' | 'generated';
type IndexedLocation = { loc: LspNavLocation; index: number };
type UsageFile = { path: string; locations: IndexedLocation[] };
type UsageGroup = { key: UsageGroupKey; label: string; files: UsageFile[]; auxiliary: boolean };

const primaryGroupOrder = (symbolKind?: LspNavSymbolKind): UsageGroupKey[] => {
  if (symbolKind === 'field' || symbolKind === 'var' || symbolKind === 'const') {
    return ['write', 'read', 'decl', 'impl', 'call', 'other'];
  }
  if (symbolKind === 'type' || symbolKind === 'interface') {
    return ['impl', 'read', 'decl', 'call', 'write', 'other'];
  }
  if (symbolKind === 'func' || symbolKind === 'method') {
    return ['call', 'impl', 'decl', 'read', 'write', 'other'];
  }
  return ['call', 'write', 'read', 'impl', 'decl', 'other'];
};

const groupLabel = (key: UsageGroupKey, symbolKind?: LspNavSymbolKind) => {
  if (key === 'read' && (symbolKind === 'func' || symbolKind === 'method')) return '值引用';
  if (key === 'read' && (symbolKind === 'type' || symbolKind === 'interface')) return '引用';
  if (key === 'decl' && (symbolKind === 'func' || symbolKind === 'method')) return '接口声明';
  const labels: Record<UsageGroupKey, string> = {
    call: '调用',
    write: '写入',
    read: '读取',
    impl: '实现',
    decl: '声明',
    other: '其他',
    tests: '测试引用',
    generated: '生成代码',
  };
  return labels[key];
};

const referencePath = (loc: LspNavLocation) => (loc.external ? loc.externalPath ?? '' : loc.path);
const baseName = (path: string) => path.split(/[\\/]/).pop() || path;
const dirName = (path: string) => {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return index >= 0 ? path.slice(0, index) : '';
};
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function buildUsageGroups(references: LspNavLocation[], symbolKind?: LspNavSymbolKind): UsageGroup[] {
  const grouped = new Map<UsageGroupKey, IndexedLocation[]>();
  references.forEach((loc, index) => {
    const path = referencePath(loc);
    const key: UsageGroupKey = loc.generated
      ? 'generated'
      : !loc.external && baseName(path).endsWith('_test.go')
        ? 'tests'
        : loc.external || !loc.usageKind
          ? 'other'
          : loc.usageKind;
    const items = grouped.get(key) ?? [];
    items.push({ loc, index });
    grouped.set(key, items);
  });

  const order = [...primaryGroupOrder(symbolKind), 'tests', 'generated'];
  return [...grouped.entries()]
    .sort(([a], [b]) => order.indexOf(a) - order.indexOf(b))
    .map(([key, locations]) => {
      const files = new Map<string, IndexedLocation[]>();
      locations.forEach((item) => {
        const path = referencePath(item.loc);
        const items = files.get(path) ?? [];
        items.push(item);
        files.set(path, items);
      });
      return {
        key,
        label: groupLabel(key, symbolKind),
        auxiliary: key === 'tests' || key === 'generated',
        files: [...files.entries()]
          .sort(([a], [b]) => compareText(a, b))
          .map(([path, items]) => ({
            path,
            locations: items.sort(
              (a, b) => a.loc.line - b.loc.line || a.loc.character - b.loc.character || a.index - b.index,
            ),
          })),
      };
    });
}

function FilterToggle({
  label,
  count,
  active,
  loading,
  onToggle,
}: {
  label: '测试' | '生成';
  count: number;
  active: boolean;
  loading: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className="nav-usages-filter"
      aria-pressed={active}
      disabled={loading}
      onClick={onToggle}
    >
      <span className="nav-usages-switch" aria-hidden="true"><span /></span>
      <span>{active ? `已含${label}` : `含${label}${count > 0 ? ` ${count}` : ''}`}</span>
    </button>
  );
}

/** 用法列表弹窗：按用途和文件分组，条目点击跳库内文件行或交由外部 IDE 唤起。 */
export function NavUsagesPopup({
  references,
  symbolName,
  symbolKind,
  includeTests,
  includeGenerated,
  excludedTestCount,
  excludedGeneratedCount,
  truncated,
  loading,
  onToggleTests,
  onToggleGenerated,
  onPick,
  onClose,
}: NavUsagesPopupProps) {
  const [collapsed, setCollapsed] = useState<Set<UsageGroupKey>>(() => new Set());
  const groups = useMemo(() => buildUsageGroups(references, symbolKind), [references, symbolKind]);
  const groupCount = (group: UsageGroup) => group.files.reduce((sum, file) => sum + file.locations.length, 0);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') onClose();
  };
  const toggleGroup = (key: UsageGroupKey) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <div className="modal-backdrop nav-usages-backdrop" onClick={onClose}>
      <div
        className="modal nav-usages"
        role="dialog"
        aria-label="用法"
        aria-busy={loading}
        onKeyDown={onKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-title nav-usages-head">
          <div className="nav-usages-heading">
            <span className="nav-usages-kicker">符号用法</span>
            <h2 title={symbolName}>
              <span className="nav-usages-symbol">{symbolName || '用法'}</span>
              <span className="nav-usages-total">· {references.length}</span>
            </h2>
          </div>
          <div className="nav-usages-actions">
            <div className="nav-usages-filters" aria-label="引用筛选">
              <FilterToggle label="测试" count={excludedTestCount} active={includeTests} loading={loading} onToggle={onToggleTests} />
              <FilterToggle label="生成" count={excludedGeneratedCount} active={includeGenerated} loading={loading} onToggle={onToggleGenerated} />
            </div>
            <button type="button" className="nav-usages-close" aria-label="关闭" onClick={onClose}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" /></svg>
            </button>
          </div>
        </div>
        <div className="modal-body">
          {loading && <div className="nav-usages-loading" role="status">正在更新用法…</div>}
          {groups.length === 0 && (
            <div className="nav-usages-empty">
              <strong>当前筛选下没有用法</strong>
              <span>可打开上方开关，查看测试或生成代码中的引用。</span>
            </div>
          )}
          <div className={loading ? 'nav-usages-groups is-loading' : 'nav-usages-groups'}>
            {groups.map((group) => {
              const isCollapsed = collapsed.has(group.key);
              const showGroupHead = groups.length > 1;
              return (
                <section
                  className={group.auxiliary ? `nav-usages-group nav-usages-${group.key}` : `nav-usages-group nav-usages-kind-${group.key}`}
                  key={group.key}
                  aria-label={group.label}
                >
                  {showGroupHead && (
                    <button
                      type="button"
                      className="nav-usages-group-head"
                      aria-expanded={!isCollapsed}
                      aria-controls={`nav-usages-group-${group.key}`}
                      onClick={() => toggleGroup(group.key)}
                    >
                      <svg className={isCollapsed ? 'nav-usages-chevron is-collapsed' : 'nav-usages-chevron'} viewBox="0 0 16 16" aria-hidden="true">
                        <path d="m4 6 4 4 4-4" />
                      </svg>
                      <span className="nav-usages-group-name">{group.label}</span>
                      <span className="nav-usages-group-count">{groupCount(group)}</span>
                    </button>
                  )}
                  {!isCollapsed && (
                    <div className="nav-usages-files" id={`nav-usages-group-${group.key}`}>
                      {group.files.map((file) => (
                        <div className="nav-usages-file" key={file.path}>
                          <div className="nav-usages-file-head" title={file.path}>
                            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 1.75h5l4 4v8.5h-9zM8.5 1.75v4h4" /></svg>
                            <strong>{baseName(file.path)}</strong>
                            {dirName(file.path) && <span className="nav-usages-dir">{dirName(file.path)}</span>}
                            {file.locations.some(({ loc }) => loc.external) && <span className="nav-usages-tag">外部</span>}
                            {group.auxiliary && <span className="nav-usages-tag">{group.key === 'tests' ? '测试' : '生成'}</span>}
                            {file.locations.length > 1 && <span className="nav-usages-file-count">{file.locations.length}</span>}
                          </div>
                          <ul className="nav-usages-list">
                            {file.locations.map(({ loc, index }) => {
                              const text = `${file.path}:${loc.line + 1}`;
                              return (
                                <li key={`${text}:${loc.character}:${index}`}>
                                  <button
                                    type="button"
                                    className={loc.external ? 'nav-usages-item nav-usages-external mono' : 'nav-usages-item mono'}
                                    title={text}
                                    aria-label={text}
                                    onClick={() => onPick(loc)}
                                  >
                                    <span className="nav-usages-loc">{loc.line + 1}</span>
                                    {loc.external
                                      ? <span className="nav-usages-preview nav-usages-open-hint">在外部 IDE 中打开 ↗</span>
                                      : loc.preview
                                        ? <span className="nav-usages-preview">{loc.preview}</span>
                                        : <span className="nav-usages-preview nav-usages-preview-empty" aria-hidden="true" />}
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
          {truncated && <p className="header-meta nav-usages-truncated">结果已截断，仅显示部分用法</p>}
        </div>
      </div>
    </div>
  );
}
