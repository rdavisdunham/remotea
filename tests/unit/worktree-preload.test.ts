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

describe('worktree preload bridge', () => {
  it('exposes worktree namespace on window.remotea', () => {
    expect(bridge).toBeDefined();
    expect(bridge.worktree).toBeDefined();
  });

  it('forwards create without destination path (D1)', async () => {
    electron.invoke.mockResolvedValue({ ok: true });
    await bridge.worktree.create('C:\\repo', 'feature-branch', 'main');

    expect(electron.invoke).toHaveBeenCalledWith(
      IPC_CHANNELS.GIT_WORKTREE_CREATE,
      'C:\\repo',
      'feature-branch',
      'main',
    );
  });

  it('forwards remove with the path AND the explicit mode (Discard is wired through)', async () => {
    electron.invoke.mockResolvedValue({ outcome: 'removed' });
    await bridge.worktree.remove('C:\\wt\\repo\\slug', 'discard');
    expect(electron.invoke).toHaveBeenCalledWith(IPC_CHANNELS.GIT_WORKTREE_REMOVE, 'C:\\wt\\repo\\slug', 'discard');
    await bridge.worktree.remove('C:\\wt\\repo\\slug', 'keep');
    expect(electron.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.GIT_WORKTREE_REMOVE, 'C:\\wt\\repo\\slug', 'keep');
  });

  it('forwards inspect with the path', async () => {
    electron.invoke.mockResolvedValue({ outcome: 'clean' });
    await bridge.worktree.inspect('C:\\wt\\repo\\slug');
    expect(electron.invoke).toHaveBeenCalledWith(IPC_CHANNELS.GIT_WORKTREE_INSPECT, 'C:\\wt\\repo\\slug');
  });

  it('exposes no branch-deletion call', () => {
    expect(bridge.worktree.deleteBranch).toBeUndefined();
  });

  it('forwards probe with directory', async () => {
    electron.invoke.mockResolvedValue({ repoRoot: 'C:\\repo', currentBranch: 'main' });
    const result = await bridge.worktree.probe('C:\\repo\\sub');

    expect(electron.invoke).toHaveBeenCalledWith(
      IPC_CHANNELS.GIT_WORKTREE_PROBE,
      'C:\\repo\\sub',
    );
    expect(result).toEqual({ repoRoot: 'C:\\repo', currentBranch: 'main' });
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
