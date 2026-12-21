import {
  buildCustomEditorUri,
  buildEditorUri,
  isHttpUri,
  loadCustomEditorTools,
  loadDefaultTool,
  loadEditorTools,
  loadEditorUriTemplate,
  resolveDefaultTool,
} from '../../editor-tools';

/** 仓库外目标的唤起 URI（沿用默认编辑器解析）；无可用工具返回 null。
 *  内置工具带 1-based 行号；自定义模板只有 {path} 占位符，仅打开文件。 */
export function resolveExternalOpenUri(externalPath: string, line1: number): string | null {
  const resolved = resolveDefaultTool(loadEditorTools(), loadCustomEditorTools(), loadDefaultTool());
  if (!resolved) return null;
  const uri =
    resolved.kind === 'builtin'
      ? buildEditorUri(resolved.tool, externalPath, loadEditorUriTemplate(resolved.tool), line1)
      : buildCustomEditorUri(resolved.tool, externalPath);
  return uri === '' ? null : uri;
}

/** 唤起：http(s) 自定义工具以新标签页打开，其余 scheme 同标签导航（与 OpenInEditorMenu 同一规则）。 */
export function openExternalUri(uri: string): void {
  if (isHttpUri(uri)) window.open(uri, '_blank', 'noopener,noreferrer');
  else window.location.assign(uri);
}
