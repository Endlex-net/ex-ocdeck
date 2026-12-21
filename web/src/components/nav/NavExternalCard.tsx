import { useState } from 'react';
import { writeTextToClipboard } from '../../clipboard';

/** 仓库外目标提示卡片：路径末段 + 复制路径 + 外部 IDE 打开（无可用工具时不显示打开按钮）。 */
export function NavExternalCard({
  externalPath,
  canOpen,
  onOpen,
  onClose,
}: {
  externalPath: string;
  canOpen: boolean;
  onOpen: () => void;
  onClose: () => void;
}) {
  const [copyHint, setCopyHint] = useState('');
  const name = externalPath.split(/[\\/]/).filter(Boolean).pop() ?? externalPath;
  const copy = () => {
    void writeTextToClipboard(externalPath).then(
      () => setCopyHint('已复制'),
      () => setCopyHint('复制失败'),
    );
  };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal nav-external-card" role="dialog" aria-label="仓库外目标" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">目标在仓库外：{name}</div>
        <div className="modal-body">
          <p className="mono nav-external-path">{externalPath}</p>
        </div>
        <div className="modal-actions">
          {copyHint && <span className="header-meta">{copyHint}</span>}
          <button type="button" className="btn btn-small btn-ghost" onClick={copy}>
            复制路径
          </button>
          {canOpen && (
            <button type="button" className="btn btn-small btn-primary" onClick={onOpen}>
              外部 IDE 打开
            </button>
          )}
          <button type="button" className="btn btn-small btn-ghost" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
