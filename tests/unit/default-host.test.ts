/**
 * The default host is the `remote:<id>` stored in `workspacePrefs.defaultShell`.
 * An empty default means "no host", and every reader of the default has to
 * agree on that: the close routing, the report sync sends to main and the
 * first-launch check each parse it on their own.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '../../src/renderer/store';
import { remoteHostOf } from '../../src/renderer/store/remote-close';
import { buildLocalIndex } from '../../src/renderer/remote-sessions/sync';
import { remoteSessionsWillPopulate } from '../../src/renderer/remote-sessions/startup';
import { refreshRemoteHosts } from '../../src/renderer/remote-sessions/status';
import type { SplitNode, SurfaceRef, WorkspaceInfo } from '../../src/shared/types';

const WORKSPACE_PREFS_KEY = 'remotea-workspace-prefs';

const bareTab = { id: 'surf-bare', type: 'terminal' } as SurfaceRef;
const leaf = (surfaces: SurfaceRef[]): SplitNode =>
  ({ type: 'leaf', paneId: 'pane-1', surfaces, activeSurfaceIndex: 0 }) as SplitNode;

const host = (id: string) => ({ id, name: id, url: `wss://${id}.example`, enabled: true, hasToken: true, status: { hostId: id, state: 'ready' } });

/** The preload bridge the renderer learns its hosts from. */
function installHosts(list: () => Promise<unknown[]>, views: unknown[] = []): void {
  (window as unknown as { remotea: unknown }).remotea = {
    remoteHosts: { list },
    remoteSessions: { views: () => Promise.resolve(views) },
  };
}

const defaultShell = () => useStore.getState().workspacePrefs.defaultShell;

beforeEach(() => {
  useStore.setState({ workspaces: [], activeWorkspaceId: null });
  useStore.getState().setWorkspacePrefs({ defaultShell: '' });
});

afterEach(() => {
  delete (window as unknown as { remotea?: unknown }).remotea;
});

describe('readers of the default host', () => {
  it('with an empty default, a tab that names no host is local to all three', async () => {
    installHosts(() => Promise.resolve([host('k7')]), [{ hostId: 'k7', deviceId: 'dev-1', connected: true, sessions: [{ id: 'surf-x', hiddenBy: [] }] }]);
    // Put in the state directly: with no default host the store would not add
    // this tab. It is what is left on screen when the last host is removed.
    const left = { id: 'ws-left', title: 'W', pinned: false, shell: '', unreadCount: 0, splitTree: leaf([bareTab]) } as WorkspaceInfo;
    useStore.setState({ workspaces: [left], activeWorkspaceId: left.id });

    expect(remoteHostOf(bareTab, '', defaultShell())).toBeNull();
    expect(buildLocalIndex().surfaces).toEqual([]);
    expect(await remoteSessionsWillPopulate(50)).toBe(false);
  });

  it('with the default set to a host, the same tab is on that host for all three', async () => {
    installHosts(() => Promise.resolve([host('k7')]), [{ hostId: 'k7', deviceId: 'dev-1', connected: true, sessions: [{ id: 'surf-x', hiddenBy: [] }] }]);
    useStore.getState().setWorkspacePrefs({ defaultShell: 'remote:k7' });
    useStore.getState().createWorkspace({ title: 'W', splitTree: leaf([bareTab]) });

    expect(remoteHostOf(bareTab, '', defaultShell())).toBe('k7');
    expect(buildLocalIndex().surfaces.map((s) => [s.id, s.hostId])).toEqual([['surf-bare', 'k7']]);
    expect(await remoteSessionsWillPopulate(50)).toBe(true);
  });
});

describe('the default host follows the host list', () => {
  it('the first host becomes the default when none is set', async () => {
    installHosts(() => Promise.resolve([host('k7')]));
    await refreshRemoteHosts();
    expect(defaultShell()).toBe('remote:k7');
  });

  it('a stored local shell is replaced by the first host', async () => {
    useStore.getState().setWorkspacePrefs({ defaultShell: 'pwsh.exe' });
    installHosts(() => Promise.resolve([host('k7'), host('desk')]));
    await refreshRemoteHosts();
    expect(defaultShell()).toBe('remote:k7');
  });

  it('a second host leaves the default where it is, command included', async () => {
    useStore.getState().setWorkspacePrefs({ defaultShell: 'remote:k7 claude' });
    installHosts(() => Promise.resolve([host('desk'), host('k7')]));
    await refreshRemoteHosts();
    expect(defaultShell()).toBe('remote:k7 claude');
  });

  it('removing the default host promotes another one', async () => {
    useStore.getState().setWorkspacePrefs({ defaultShell: 'remote:k7' });
    installHosts(() => Promise.resolve([host('desk')]));
    await refreshRemoteHosts();
    expect(defaultShell()).toBe('remote:desk');
  });

  it('a host that is switched off is passed over for one that is on', async () => {
    installHosts(() => Promise.resolve([{ ...host('old'), enabled: false }, host('k7')]));
    await refreshRemoteHosts();
    expect(defaultShell()).toBe('remote:k7');
  });

  it('a host that is switched off becomes the default when no host is on', async () => {
    installHosts(() => Promise.resolve([{ ...host('old'), enabled: false }]));
    await refreshRemoteHosts();
    expect(defaultShell()).toBe('remote:old');
  });

  it('a default that names a host switched off is left where it is', async () => {
    useStore.getState().setWorkspacePrefs({ defaultShell: 'remote:old' });
    installHosts(() => Promise.resolve([{ ...host('old'), enabled: false }, host('k7')]));
    await refreshRemoteHosts();
    expect(defaultShell()).toBe('remote:old');
  });

  it('removing the last host clears the default', async () => {
    useStore.getState().setWorkspacePrefs({ defaultShell: 'remote:k7' });
    installHosts(() => Promise.resolve([]));
    await refreshRemoteHosts();
    expect(defaultShell()).toBe('');
  });

  it('a host list that could not be read changes nothing', async () => {
    useStore.getState().setWorkspacePrefs({ defaultShell: 'remote:k7' });
    installHosts(() => Promise.reject(new Error('main is busy')));
    await refreshRemoteHosts();
    expect(defaultShell()).toBe('remote:k7');
  });
});

describe('stored defaults written for this computer', () => {
  // The settings file is read once at module load, so stored state is injected
  // by stubbing window before a fresh import of the slice.
  async function loadPrefs(stored: Record<string, unknown>) {
    vi.resetModules();
    vi.stubGlobal('window', {
      remotea: { settings: { getAllSync: () => ({ [WORKSPACE_PREFS_KEY]: { newWorkspaceDefaultsRev: 1, ...stored } }), set: () => {} } },
    });
    try {
      const mod = await import('../../src/renderer/store/settings-slice');
      return mod.loadWorkspacePrefs();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  }

  it('a default shell that is not a host is cleared at load', async () => {
    expect((await loadPrefs({ defaultShell: 'pwsh.exe' })).defaultShell).toBe('');
    expect((await loadPrefs({ defaultShell: 'local:' })).defaultShell).toBe('');
  });

  it('a default host is kept as stored', async () => {
    expect((await loadPrefs({ defaultShell: 'remote:k7 claude' })).defaultShell).toBe('remote:k7 claude');
  });

  it('a default working directory on this computer is cleared, a host path is kept', async () => {
    expect((await loadPrefs({ defaultCwd: 'C:\\Users\\x' })).defaultCwd).toBe('');
    expect((await loadPrefs({ defaultCwd: '~\\projects' })).defaultCwd).toBe('');
    expect((await loadPrefs({ defaultCwd: '~/src' })).defaultCwd).toBe('~/src');
    expect((await loadPrefs({ defaultCwd: '/srv/app' })).defaultCwd).toBe('/srv/app');
  });
});
