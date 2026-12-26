import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '../../src/shared/types';

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(),
  send: vi.fn(),
  sendSync: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  getPathForFile: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: {
    invoke: electron.invoke,
    send: electron.send,
    sendSync: electron.sendSync,
    on: electron.on,
    removeListener: electron.removeListener,
  },
  webUtils: { getPathForFile: electron.getPathForFile },
}));

let bridge: any;

beforeAll(async () => {
  await import('../../src/preload/index');
  bridge = electron.exposeInMainWorld.mock.calls.find(([name]) => name === 'remotea')?.[1];
});

beforeEach(() => {
  electron.invoke.mockReset();
});

describe('Git, Diff and worktree preload bridge', () => {
  it('has no member for the removed Git view, Diff view or worktree workspaces', () => {
    expect(bridge).toBeDefined();
    for (const member of ['git', 'diff', 'worktree']) expect(bridge, member).not.toHaveProperty(member);
  });

  it('has no channel for them, and keeps the explorer change counts', () => {
    const channels = Object.values(IPC_CHANNELS) as string[];
    expect(channels.filter((c) => /^(git:|git-worktree:|diff:)/.test(c))).toEqual([]);
    expect(channels).toContain('explorer:diff-stats');
    bridge.explorer.diffStats('surf-1');
    expect(electron.invoke).toHaveBeenCalledWith('explorer:diff-stats', 'surf-1');
  });
});

describe('browser preload bridge', () => {
  it('has no channel for switching a browser pane to another engine', () => {
    expect(Object.keys(IPC_CHANNELS).filter((key) => key.startsWith('AGENT_BROWSER_'))).toEqual([]);
  });

  it('has no member for switching a browser pane to another engine', () => {
    expect(bridge).toBeDefined();
    expect(bridge).not.toHaveProperty('agentBrowser');
  });
});
