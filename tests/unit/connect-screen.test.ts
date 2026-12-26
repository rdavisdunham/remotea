/**
 * With no default host there is nowhere to open a terminal. Every way of
 * asking for one then shows the connect screen and changes no layout, and the
 * pipe answers with an error. Once a host is added the screen closes and a
 * terminal opens on it.
 */
// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '../../src/renderer/store';
import { initPipeBridge } from '../../src/renderer/pipe-bridge';
import { openWhenNothingRestored } from '../../src/renderer/remote-sessions/startup';
import { refreshRemoteHosts, startRemoteHostStatus, useRemoteHosts } from '../../src/renderer/remote-sessions/status';
import ConnectScreen from '../../src/renderer/components/Connections/ConnectScreen';
import type { PaneId, SplitNode, SurfaceRef, WorkspaceId, WorkspaceInfo } from '../../src/shared/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Win = Record<string, any>;
const win = window as unknown as Win;

const state = () => useStore.getState();
const hostRow = (id: string) => ({ id, name: id, url: `wss://${id}.example`, enabled: true, hasToken: true, status: { hostId: id, state: 'ready' } });
/** A connected host with no session of its own: nothing for sync to place. */
const emptyView = (hostId: string) => ({ hostId, deviceId: 'dev-1', connected: true, sessions: [] });

function installBridge(hosts: unknown[], extra: Record<string, unknown> = {}): void {
  win.remotea = {
    remoteHosts: { list: () => Promise.resolve(hosts), onStatus: () => () => {}, reconnect: () => {}, ...extra },
    remoteSessions: { views: () => Promise.resolve(hosts.map((h) => emptyView((h as { id: string }).id))) },
  };
}

/** A workspace already on screen: a notes tab, so it names no host at all. */
function seedWorkspace(): WorkspaceId {
  const ws = {
    id: 'ws-seed', title: 'Notes', pinned: false, shell: '', unreadCount: 0,
    splitTree: { type: 'leaf', paneId: 'pane-1', surfaces: [{ id: 'surf-notes', type: 'markdown' } as SurfaceRef], activeSurfaceIndex: 0 } as SplitNode,
  } as WorkspaceInfo;
  useStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
  return ws.id;
}

const treeOf = (id: WorkspaceId) => state().workspaces.find((w) => w.id === id)!.splitTree;
const terminalsOf = (ws: WorkspaceInfo): SurfaceRef[] => {
  const out: SurfaceRef[] = [];
  const walk = (n: SplitNode): void => {
    if (n.type === 'leaf') out.push(...n.surfaces.filter((s) => s.type === 'terminal'));
    else n.children.forEach(walk);
  };
  walk(ws.splitTree);
  return out;
};

beforeEach(() => {
  useStore.setState({ workspaces: [], activeWorkspaceId: null, connectScreenOpen: false, language: 'en' });
  state().setWorkspacePrefs({ defaultShell: '', defaultLayoutId: null, newWorkspacePanes: 1 });
  useRemoteHosts.setState({ loaded: false, loadError: false, hosts: {}, status: {} });
  initPipeBridge();
});

afterEach(() => {
  delete win.remotea;
});

describe('a window that restored nothing', () => {
  it('with no host shows the connect screen and opens no workspace', async () => {
    installBridge([]);
    await refreshRemoteHosts();
    await openWhenNothingRestored(undefined, false);
    expect(state().connectScreenOpen).toBe(true);
    expect(state().workspaces).toEqual([]);
  });

  it('with a default host opens a workspace on it and no connect screen', async () => {
    installBridge([hostRow('k7')]);
    await refreshRemoteHosts();
    await openWhenNothingRestored(undefined, false);
    expect(state().connectScreenOpen).toBe(false);
    expect(state().workspaces).toHaveLength(1);
    expect(state().workspaces[0].shell).toBe('');
    expect(state().workspacePrefs.defaultShell).toBe('remote:k7');
  });
});

describe('asking for a terminal with no default host', () => {
  it('new workspace shows the connect screen and adds none', () => {
    expect(state().createWorkspace()).toBeNull();
    expect(state().connectScreenOpen).toBe(true);
    expect(state().workspaces).toEqual([]);
  });

  it('new tab shows the connect screen and leaves the pane as it was', () => {
    const ws = seedWorkspace();
    const before = treeOf(ws);
    expect(state().addSurface(ws, 'pane-1' as PaneId, 'terminal')).toBeNull();
    expect(state().connectScreenOpen).toBe(true);
    expect(treeOf(ws)).toBe(before);
  });

  it('split right shows the connect screen and leaves the layout as it was', () => {
    const ws = seedWorkspace();
    const before = treeOf(ws);
    expect(state().splitPane(ws, 'pane-1' as PaneId, 'horizontal')).toBeNull();
    expect(state().connectScreenOpen).toBe(true);
    expect(treeOf(ws)).toBe(before);
  });

  it('a new workspace from a saved layout is refused the same way', () => {
    state().setSavedLayouts([{ id: 'lay-1', name: 'Work', splitTree: { type: 'leaf', paneId: 'p', surfaces: [{ id: 's', type: 'terminal' }], activeSurfaceIndex: 0 } as SplitNode }]);
    expect(state().createWorkspaceFromLayout('lay-1')).toBeNull();
    expect(state().connectScreenOpen).toBe(true);
    expect(state().workspaces).toEqual([]);
    state().setSavedLayouts([]);
  });

  it('the pipe gets an error from new-workspace, new-surface and split, and nothing is added', async () => {
    await expect(win.__remotea_createWorkspace({ cwd: '/home/u/proj' })).rejects.toThrow(/No remote host is set up/);
    expect(state().workspaces).toEqual([]);
    expect(state().connectScreenOpen).toBe(true);

    const ws = seedWorkspace();
    const before = treeOf(ws);
    expect(() => win.__remotea_createSurface({ workspaceId: ws })).toThrow(/No remote host is set up/);
    expect(() => win.__remotea_splitPane({ workspaceId: ws })).toThrow(/No remote host is set up/);
    expect(() => win.__remotea_layoutGrid({ count: 4, workspaceId: ws })).toThrow(/No remote host is set up/);
    expect(treeOf(ws)).toBe(before);
  });

  it('a tab that is not a terminal is still added, with no connect screen', () => {
    const ws = seedWorkspace();
    expect(state().addSurface(ws, 'pane-1' as PaneId, 'markdown')).not.toBeNull();
    expect(state().connectScreenOpen).toBe(false);
  });

  it('tabs a host placed here are added: they name their host', () => {
    const ws = seedWorkspace();
    state().insertRemoteSurfaces(ws, 'pane-1' as PaneId, [{ id: 'surf-r' as SurfaceRef['id'], shell: 'remote:gone' }]);
    expect(terminalsOf(state().workspaces[0]).map((s) => s.id)).toEqual(['surf-r']);
    expect(state().connectScreenOpen).toBe(false);
  });
});

describe('a shell on this computer named over the pipe', () => {
  it('new-workspace --shell pwsh.exe fails and creates nothing, with or without a host', async () => {
    await expect(win.__remotea_createWorkspace({ shell: 'pwsh.exe' })).rejects.toThrow();
    expect(state().workspaces).toEqual([]);

    state().setWorkspacePrefs({ defaultShell: 'remote:k7' });
    useStore.setState({ connectScreenOpen: false });
    await expect(win.__remotea_createWorkspace({ shell: 'pwsh.exe' })).rejects.toThrow(/remote hosts only/);
    await expect(win.__remotea_createWorkspace({ shell: 'local:' })).rejects.toThrow(/remote hosts only/);
    expect(state().workspaces).toEqual([]);
    // A host exists, so the answer is the error, not the connect screen.
    expect(state().connectScreenOpen).toBe(false);
  });
});

describe('adding a host while the connect screen is open', () => {
  it('makes it the default, closes the screen and opens a terminal on it', async () => {
    installBridge([]);
    await refreshRemoteHosts();
    state().createWorkspace();
    expect(state().connectScreenOpen).toBe(true);

    installBridge([hostRow('k7')]);
    await refreshRemoteHosts();
    expect(state().workspacePrefs.defaultShell).toBe('remote:k7');
    expect(state().connectScreenOpen).toBe(false);
    await vi.waitFor(() => expect(state().workspaces).toHaveLength(1));
    const opened = state().workspaces[0];
    expect(state().activeWorkspaceId).toBe(opened.id);
    expect(terminalsOf(opened)).toHaveLength(1);
    expect(terminalsOf(opened)[0].shell || opened.shell || state().workspacePrefs.defaultShell).toBe('remote:k7');
  });

  it('a host main adds on its own (Eridani sign-in) is picked up from its first status', async () => {
    let onStatus: (s: { hostId: string; state: string }) => void = () => {};
    let hosts: unknown[] = [];
    win.remotea = {
      remoteHosts: { list: () => Promise.resolve(hosts), onStatus: (cb: typeof onStatus) => { onStatus = cb; return () => {}; }, reconnect: () => {} },
      remoteSessions: { views: () => Promise.resolve([emptyView('desk')]) },
    };
    startRemoteHostStatus();
    await vi.waitFor(() => expect(useRemoteHosts.getState().loaded).toBe(true));
    state().createWorkspace();
    expect(state().connectScreenOpen).toBe(true);

    hosts = [hostRow('desk')];
    onStatus({ hostId: 'desk', state: 'connecting' });
    await vi.waitFor(() => expect(state().workspaces).toHaveLength(1));
    expect(state().workspacePrefs.defaultShell).toBe('remote:desk');
    expect(state().connectScreenOpen).toBe(false);
  });

  it('opens no second workspace when one was opened while the host was still being asked for its sessions', async () => {
    installBridge([]);
    await refreshRemoteHosts();
    state().createWorkspace();
    expect(state().connectScreenOpen).toBe(true);

    // The host answers only when the test lets it: the app is waiting on it.
    let answer: (views: unknown[]) => void = () => {};
    const asked = vi.fn(() => new Promise<unknown[]>((resolve) => { answer = resolve; }));
    win.remotea = {
      remoteHosts: { list: () => Promise.resolve([hostRow('k7')]), onStatus: () => () => {}, reconnect: () => {} },
      remoteSessions: { views: asked },
    };
    await refreshRemoteHosts();
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    expect(state().workspaces).toEqual([]);

    const mine = state().createWorkspace({ title: 'Mine' });
    expect(mine).toBeTruthy();
    answer([emptyView('k7')]);
    await new Promise((r) => setTimeout(r, 20));

    expect(state().workspaces.map((w) => w.title)).toEqual(['Mine']);
    expect(state().activeWorkspaceId).toBe(mine);
  });

  it('adding a host with the screen closed opens nothing by itself', async () => {
    installBridge([hostRow('k7')]);
    await refreshRemoteHosts();
    await new Promise((r) => setTimeout(r, 20));
    expect(state().workspaces).toEqual([]);
  });
});

describe('the connect screen', () => {
  let root: Root;
  let container: HTMLDivElement;
  const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('offers Eridani sign-in and adding a host', async () => {
    installBridge([]);
    const onOpenHosts = vi.fn();
    await act(async () => root.render(createElement(ConnectScreen, { onOpenHosts })));
    expect(button('Sign in with Eridani')).toBeTruthy();
    await act(async () => button('Add a host').click());
    expect(onOpenHosts).toHaveBeenCalledTimes(1);
  });

  it('starts the Eridani sign-in, then shows the hosts settings where its code appears', async () => {
    const eridaniStartSignIn = vi.fn().mockResolvedValue({ ok: true });
    installBridge([], { eridaniStartSignIn });
    const onOpenHosts = vi.fn();
    await act(async () => root.render(createElement(ConnectScreen, { onOpenHosts })));
    await act(async () => button('Sign in with Eridani').click());
    expect(eridaniStartSignIn).toHaveBeenCalledTimes(1);
    expect(onOpenHosts).toHaveBeenCalledTimes(1);
  });

  it('says why a sign-in could not start and stays where it is', async () => {
    installBridge([], { eridaniStartSignIn: vi.fn().mockResolvedValue({ ok: false, error: 'Eridani is unreachable' }) });
    const onOpenHosts = vi.fn();
    await act(async () => root.render(createElement(ConnectScreen, { onOpenHosts })));
    await act(async () => button('Sign in with Eridani').click());
    expect(container.textContent).toContain('Eridani is unreachable');
    expect(onOpenHosts).not.toHaveBeenCalled();
  });

  it('can be put away only when there is something behind it', async () => {
    installBridge([]);
    await act(async () => root.render(createElement(ConnectScreen, { onOpenHosts: () => {} })));
    expect(button('Not now')).toBeUndefined();
    const onClose = vi.fn();
    await act(async () => root.render(createElement(ConnectScreen, { onOpenHosts: () => {}, onClose })));
    await act(async () => button('Not now').click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('launching the app again with a folder', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/main/index.ts'), 'utf8');
  const secondInstance = main.slice(main.indexOf("app.on('second-instance'"), main.indexOf('// ─── Navigation hardening'));

  it('raises the window and opens no terminal', () => {
    expect(secondInstance).toContain('win.focus()');
    expect(secondInstance).toContain('showHiddenWindows()');
    // Main has no path left that turns a folder argument into a workspace.
    expect(main).not.toContain('__remotea_createWorkspace');
    expect(main).not.toContain('directoryFromArgv');
  });
});
