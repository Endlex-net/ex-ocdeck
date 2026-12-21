// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { EditorView } from '@codemirror/view';
import ReadOnlyFileView from '../components/editor/ReadOnlyFileView';
import { flushUI, mount } from './cm-test-env';

/* 只读视图落点定位：光标落到 0-based 行列并滚动，行高亮约 1.5s 后移除。 */

async function until(cond: () => boolean, timeoutMs = 4000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition timeout');
    // eslint-disable-next-line no-await-in-loop
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

describe('ReadOnlyFileView 落点定位', () => {
  it('locate 落到目标行列并闪烁该行，随后移除高亮', async () => {
    const content = 'x\nfoo bar\nz\n';
    const { container, unmount } = mount(
      <ReadOnlyFileView path="a.ts" content={content} locate={{ line: 1, character: 4, seq: 1 }} />,
    );
    await until(() => container.querySelector('.cm-content') !== null);
    const view = EditorView.findFromDOM(container.querySelector('.cm-content') as HTMLElement);
    expect(view).not.toBeNull();
    await until(() => view!.state.selection.main.head === 'x\n'.length + 4);
    expect(container.querySelector('.cm-navFlashLine')).not.toBeNull();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1700));
    });
    expect(container.querySelector('.cm-navFlashLine')).toBeNull();
    await flushUI();
    unmount();
  });

  it('无 locate 时不定位、不闪烁', async () => {
    const { container, unmount } = mount(<ReadOnlyFileView path="a.ts" content={'x\ny\n'} />);
    await until(() => container.querySelector('.cm-content') !== null);
    const view = EditorView.findFromDOM(container.querySelector('.cm-content') as HTMLElement);
    expect(view!.state.selection.main.head).toBe(0);
    expect(container.querySelector('.cm-navFlashLine')).toBeNull();
    unmount();
  });
});
