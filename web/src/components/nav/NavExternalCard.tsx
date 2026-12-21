import { useState } from 'react';
import { writeTextToClipboard } from '../../clipboard';

/** 文档正文超过该长度即截断（防御超长注释撑爆 DOM）。 */
const HOVER_DOC_MAX = 1200;

/** 拆分 gopls hover：首个代码块为签名（无代码块取首行），其余为正文；不做完整 markdown 渲染。 */
function splitHover(contents: string): { signature: string; doc: string } {
  const fenced = /```[^\n]*\n([\s\S]*?)```/.exec(contents);
  let signature: string;
  let doc: string;
  if (fenced) {
    signature = fenced[1].trim();
    doc = (contents.slice(0, fenced.index) + contents.slice(fenced.index + fenced[0].length)).trim();
  } else {
    const [first = '', ...rest] = contents.trim().split('\n');
    signature = first.trim();
    doc = rest.join('\n').trim();
  }
  return { signature, doc: doc.length > HOVER_DOC_MAX ? `${doc.slice(0, HOVER_DOC_MAX)}…` : doc };
}

/** 仓库外目标提示卡片：路径末段 + 复制路径 + 外部 IDE 打开（无可用工具时不显示打开按钮）。
 *  hoverContents 为 navigate 响应的 hover.contents：有值时展示签名与文档，无值保持纯路径卡片。 */
export function NavExternalCard({
  externalPath,
  canOpen,
  hoverContents,
  onOpen,
  onClose,
}: {
  externalPath: string;
  canOpen: boolean;
  hoverContents?: string;
  onOpen: () => void;
  onClose: () => void;
}) {
  const [copyHint, setCopyHint] = useState('');
  const name = externalPath.split(/[\\/]/).filter(Boolean).pop() ?? externalPath;
  const hover = hoverContents?.trim() ? splitHover(hoverContents) : null;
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
          {hover && (
            <div className="nav-external-hover">
              {hover.signature && <pre className="mono nav-external-sig">{hover.signature}</pre>}
              {hover.doc && (
                <div className="nav-external-doc">
                  {hover.doc.split(/\n{2,}/).map((para, i) => (
                    <p key={i}>{para}</p>
                  ))}
                </div>
              )}
            </div>
          )}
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
