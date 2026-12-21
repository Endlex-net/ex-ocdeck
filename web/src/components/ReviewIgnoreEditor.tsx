import { useState } from 'react';

// 屏蔽规则共享编辑器（master-view 契约 M4 修订）：全局设置页与 Review 面板项目级弹窗共用。
// 数据与保存由调用方注入（作用域不同：全局 / 项目），编辑器只负责逐行编辑、示例与反馈。

function buildDraft(patterns: string[], prefill: string): string {
  const lines = [...patterns];
  if (prefill && !lines.includes(prefill)) lines.push(prefill);
  return lines.join('\n');
}

function parseDraft(draft: string): string[] {
  return draft
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
}

export function ReviewIgnoreEditor({
  patterns,
  prefill = '',
  scopeNote,
  onSave,
  onCancel,
}: {
  /** 当前生效规则（作用域内的服务端列表）。 */
  patterns: string[];
  /** 行级「屏蔽此文件模式…」预填：不在列表中时追加到草稿末尾。 */
  prefill?: string;
  /** 作用域明示文案（全局生效 / 项目级补充）。 */
  scopeNote: string;
  /** 保存整体替换；返回服务端实际落库的规则。失败抛错由编辑器展示。 */
  onSave: (patterns: string[]) => Promise<string[]>;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState(() => buildDraft(patterns, prefill));
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const save = async () => {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const saved = await onSave(parseDraft(draft));
      setSaving(false);
      setNotice(`已保存，当前生效 ${saved.length} 条规则`);
    } catch (err) {
      setSaving(false);
      setError(err instanceof Error ? err.message : '保存屏蔽规则失败');
    }
  };

  return (
    <div className="review-ignore">
      <p className="review-ignore-scope">{scopeNote}</p>
      <p className="review-ignore-hint">
        每行一条规则。命中的文件不出现在 review 列表、进度与批量标记中，已有审阅记录保留。
      </p>
      <ul className="review-ignore-examples">
        <li>
          文件类型：<code>*_test.go</code>、<code>*.snap</code>
        </li>
        <li>
          文件夹：<code>docs/**</code>、<code>vendor/**</code>、<code>**/fixtures/**</code>
        </li>
        <li>
          根锚定（仅仓库根）：<code>/go.sum</code>
        </li>
      </ul>
      <textarea
        className="input review-ignore-input mono"
        rows={6}
        spellCheck={false}
        value={draft}
        placeholder={'*_test.go\ndocs/**\n/go.sum'}
        onChange={(e) => {
          setDraft(e.target.value);
          setNotice('');
          setError('');
        }}
      />
      <div className="review-ignore-footer">
        <span className="review-ignore-status">
          {error ? (
            <span className="error-line" role="alert">
              {error}
            </span>
          ) : (
            notice || `当前生效 ${patterns.length} 条规则`
          )}
        </span>
        {onCancel && (
          <button type="button" className="btn btn-small btn-ghost" onClick={onCancel}>
            取消
          </button>
        )}
        <button type="button" className="btn btn-small btn-primary" disabled={saving} onClick={() => void save()}>
          {saving ? '保存中…' : '保存'}
        </button>
      </div>
    </div>
  );
}
