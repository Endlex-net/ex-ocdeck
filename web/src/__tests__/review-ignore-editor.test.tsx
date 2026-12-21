// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import type { Root } from 'react-dom/client';
import { ReviewIgnoreEditor } from '../components/ReviewIgnoreEditor';
import { SettingsPage } from '../pages/SettingsPage';
import { api, ApiError } from '../api';
import { mount, flushUI, stubMatchMedia } from './cm-test-env';

// 屏蔽规则共享编辑器（master-view 契约 M4 修订）：编辑器行为 + 全局设置 Review 子标签。
vi.mock('../api', () => ({
  api: {
    getGlobalReviewIgnore: vi.fn(),
    putGlobalReviewIgnore: vi.fn(),
  },
  ApiError: class ApiError extends Error {
    constructor(
      public readonly status: number,
      public readonly code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));

const GLOBAL_NOTE = '全局生效，应用于所有项目的 review 列表。';

function setTextarea(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function clickButton(container: HTMLElement, text: string) {
  const btn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === text);
  expect(btn, `按钮 ${text}`).toBeTruthy();
  act(() => btn!.click());
}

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

const roots: Root[] = [];

afterEach(async () => {
  while (roots.length) {
    const root = roots.pop()!;
    await act(async () => {
      root.unmount();
    });
  }
  vi.clearAllMocks();
});

function renderEditor(props: Partial<Parameters<typeof ReviewIgnoreEditor>[0]> = {}) {
  const onSave = props.onSave ?? vi.fn(async (list: string[]) => list);
  const utils = mount(
    <ReviewIgnoreEditor patterns={props.patterns ?? []} scopeNote={props.scopeNote ?? GLOBAL_NOTE} onSave={onSave} {...props} />,
  );
  roots.push(utils.root);
  return { ...utils, onSave };
}

describe('ReviewIgnoreEditor：编辑器行为', () => {
  beforeEach(() => stubMatchMedia(false));

  it('常驻作用域文案与三类示例；草稿预填现有规则；counter 反映生效条数', () => {
    const { container } = renderEditor({ patterns: ['*.snap'] });
    const text = container.textContent ?? '';
    expect(text).toContain(GLOBAL_NOTE);
    expect(text).toContain('文件类型：');
    expect(text).toContain('*_test.go');
    expect(text).toContain('文件夹：');
    expect(text).toContain('docs/**');
    expect(text).toContain('vendor/**');
    expect(text).toContain('**/fixtures/**');
    expect(text).toContain('根锚定（仅仓库根）：');
    expect(text).toContain('/go.sum');
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('*.snap');
    expect(text).toContain('当前生效 1 条规则');
  });

  it('prefill 追加到草稿末尾；已存在则不重复', () => {
    const appended = renderEditor({ patterns: ['*.snap'], prefill: '*_test.go' });
    expect((appended.container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('*.snap\n*_test.go');
    const deduped = renderEditor({ patterns: ['*.snap'], prefill: '*.snap' });
    expect((deduped.container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('*.snap');
  });

  it('保存：去首尾空白与空行后整体提交；成功展示生效条数', async () => {
    const { container, onSave } = renderEditor();
    setTextarea(container.querySelector('textarea')!, '  *_test.go  \n\n docs/** \n');
    clickButton(container, '保存');
    await until(() => container.textContent?.includes('已保存，当前生效 2 条规则') ?? false);
    expect(onSave).toHaveBeenCalledWith(['*_test.go', 'docs/**']);
  });

  it('保存失败：展示错误原因并保留草稿，不误报成功', async () => {
    const onSave = vi.fn(async () => {
      throw new ApiError(422, 'invalid_input', '规则非法：[');
    });
    const { container } = renderEditor({ onSave });
    setTextarea(container.querySelector('textarea')!, '[');
    clickButton(container, '保存');
    await until(() => container.textContent?.includes('规则非法') ?? false);
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('[');
    expect(container.textContent).not.toContain('已保存');
  });

  it('提供 onCancel 时渲染取消按钮并回调', () => {
    const onCancel = vi.fn();
    const { container } = renderEditor({ onCancel });
    clickButton(container, '取消');
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

describe('SettingsPage Review 子标签：全局屏蔽规则（M4 修订）', () => {
  beforeEach(() => {
    stubMatchMedia(false);
    vi.mocked(api.getGlobalReviewIgnore).mockResolvedValue({ patterns: ['*.snap'] });
  });

  const settingsProps: ComponentProps<typeof SettingsPage> = {
    tab: 'review',
    paletteConfig: {
      hotkey: 'mod+k',
      workbenchFullscreenHotkey: 'mod+shift+f',
      triggerWord: 'new',
      matchMode: 'exact',
      commandTriggers: {} as never,
    },
    paletteLoadState: 'ready',
    paletteLoadError: '',
  };

  it('渲染 Review 子标签：全局生效文案、三类示例与已加载规则', async () => {
    const utils = mount(<SettingsPage {...settingsProps} />);
    roots.push(utils.root);
    await until(() => (utils.container.querySelector('textarea') as HTMLTextAreaElement | null)?.value === '*.snap');
    expect(utils.container.querySelector('#panel-review')).not.toBeNull();
    expect(utils.container.textContent).toContain('Review');
    expect(utils.container.textContent).toContain(GLOBAL_NOTE);
    expect(utils.container.textContent).toContain('*_test.go');
    expect(utils.container.textContent).toContain('/go.sum');
    expect(api.getGlobalReviewIgnore).toHaveBeenCalledTimes(1);
  });

  it('保存：PUT 全局规则整体替换，展示服务端返回的生效条数', async () => {
    vi.mocked(api.putGlobalReviewIgnore).mockImplementation(async (patterns) => ({ patterns }));
    const utils = mount(<SettingsPage {...settingsProps} />);
    roots.push(utils.root);
    await until(() => utils.container.querySelector('textarea') !== null);
    await flushUI();
    setTextarea(utils.container.querySelector('textarea')!, '*_test.go\nvendor/**');
    clickButton(utils.container, '保存');
    await until(() => utils.container.textContent?.includes('已保存，当前生效 2 条规则') ?? false);
    expect(api.putGlobalReviewIgnore).toHaveBeenCalledWith(['*_test.go', 'vendor/**']);
  });

  it('加载失败：展示错误而不是空编辑器', async () => {
    vi.mocked(api.getGlobalReviewIgnore).mockRejectedValueOnce(new ApiError(500, 'internal', '读取失败'));
    const utils = mount(<SettingsPage {...settingsProps} />);
    roots.push(utils.root);
    await until(() => utils.container.textContent?.includes('读取失败') ?? false);
    expect(utils.container.querySelector('textarea')).toBeNull();
  });
});
