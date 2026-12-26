/**
 * The app opens terminals on remote hosts only, so nothing on screen offers
 * something that would run on this computer: no "This computer" launch
 * location, no Git, Diff or worktree action in the command palette, and no
 * Reveal in File Explorer or open-in-a-Windows-app item on a file.
 */
// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '../../src/renderer/store';
import LaunchLocationEditor from '../../src/renderer/components/Settings/LaunchLocationEditor';
import CommandPalette from '../../src/renderer/components/CommandPalette/CommandPalette';
import { refreshRemoteHosts } from '../../src/renderer/remote-sessions/status';
import { IPC_CHANNELS } from '../../src/shared/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const win = window as unknown as Record<string, any>;
const hostRow = (id: string, name: string) => ({ id, name, url: `wss://${id}.example`, enabled: true, hasToken: true, status: { hostId: id, state: 'ready' } });
const source = (rel: string) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf-8');

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  useStore.setState({ language: 'en' });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete win.remotea;
});

describe('the launch-location editor', () => {
  async function renderEditor(props: { shell?: string; inherit?: boolean }) {
    win.remotea = {
      config: {},
      remoteHosts: { list: () => Promise.resolve([hostRow('k7', 'Kay Seven'), hostRow('lab', 'Lab box')]), onStatus: () => () => {} },
    };
    await act(async () => { await refreshRemoteHosts(); });
    await act(async () => root.render(createElement(LaunchLocationEditor, { ...props, onChange: vi.fn() })));
  }
  const options = () => [...container.querySelectorAll('select option')].map((o) => o.textContent);

  it('lists the hosts and nothing else for the default launch', async () => {
    await renderEditor({ shell: 'remote:k7' });
    expect(options()).toEqual(['Kay Seven', 'Lab box']);
    expect((container.querySelector('select') as HTMLSelectElement).value).toBe('k7');
  });

  it('adds only the inherit choice for a profile', async () => {
    await renderEditor({ inherit: true });
    expect(options()).toEqual(['Inherit workspace launch', 'Kay Seven', 'Lab box']);
  });

  it('suggests no Windows shell for the command', async () => {
    await renderEditor({ shell: 'remote:k7' });
    expect(container.querySelector('datalist')).toBeNull();
    expect(container.textContent).not.toMatch(/This computer|powershell|cmd\.exe/i);
  });
});

describe('the command palette', () => {
  it('has no Git, Diff or worktree action', async () => {
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    win.remotea = { config: { getThemeList: vi.fn().mockResolvedValue([]) } };
    await act(async () => root.render(createElement(CommandPalette, { onAction: vi.fn(), onClose: vi.fn() })));
    const labels = [...container.querySelectorAll('.command-palette__item')].map((el) => el.textContent ?? '');
    expect(labels.length).toBeGreaterThan(12);
    expect(labels.filter((label) => /\bgit\b|diff|worktree|workspace file|open folder/i.test(label))).toEqual([]);
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });
});

describe('a file in the explorer or in a markdown tab', () => {
  it('has no reveal or open-in-app channel to main', () => {
    const channels = Object.keys(IPC_CHANNELS);
    expect(channels.filter((name) => /REVEAL|OPEN_IN_APP/.test(name))).toEqual([]);
  });

  it('has no reveal or open-in-app menu item', () => {
    for (const file of ['src/renderer/components/Explorer/ExplorerPanel.tsx', 'src/renderer/components/Markdown/MarkdownPane.tsx']) {
      expect(source(file)).not.toMatch(/reveal'|openInApp/);
    }
    const en = source('src/renderer/i18n/locales/en.ts');
    expect(en).not.toContain('Reveal in File Explorer');
    expect(en).not.toContain('Open in default app');
  });
});
