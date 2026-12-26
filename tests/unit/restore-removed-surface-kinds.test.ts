import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { create } from 'zustand';
import { createWorkspaceSlice, WorkspaceSlice } from '../../src/renderer/store/workspace-slice';
import { createNotificationSlice, NotificationSlice } from '../../src/renderer/store/notification-slice';
import type { PaneId, SplitNode, SurfaceId, SurfaceRef } from '../../src/shared/types';

// A session saved by an older build can hold tabs of a kind this build no
// longer has. Restore goes through replaceAllWorkspaces, which has to leave
// them out (no empty tab, no failed pane) and say once how many it left out.

const term = (id: string): SurfaceRef => ({ id: id as SurfaceId, type: 'terminal' });
const legacy = (id: string): SurfaceRef => ({ id: id as SurfaceId, type: 'legacy-kind' } as unknown as SurfaceRef);
const leaf = (paneId: string, surfaces: SurfaceRef[], activeSurfaceIndex = 0): SplitNode => ({
  type: 'leaf',
  paneId: paneId as PaneId,
  surfaces,
  activeSurfaceIndex,
});

function makeStore() {
  return create<WorkspaceSlice>()((...args) => ({ ...createWorkspaceSlice(...args) }));
}

describe('replaceAllWorkspaces leaves out tabs of a kind the app no longer has', () => {
  let fire: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fire = vi.fn();
    vi.stubGlobal('window', { remotea: { notification: { fire } } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('restores a leaf holding such a tab and a terminal with the terminal only, and active', () => {
    const store = makeStore();
    store.getState().replaceAllWorkspaces([
      { title: 'mixed', splitTree: leaf('pane-a', [legacy('surf-old'), term('surf-term')], 0) },
    ]);
    const tree = store.getState().workspaces[0].splitTree as SplitNode & { type: 'leaf' };
    expect(tree.surfaces).toEqual([term('surf-term')]);
    expect(tree.activeSurfaceIndex).toBe(0);
  });

  it('restores a session saved with an embedded browser tab without that tab', () => {
    const store = makeStore();
    const browserTab = { id: 'surf-web', type: 'browser', url: 'https://example.com/' } as unknown as SurfaceRef;
    store.getState().replaceAllWorkspaces([
      { title: 'docs', splitTree: leaf('pane-a', [term('surf-term'), browserTab], 1) },
    ]);
    const tree = store.getState().workspaces[0].splitTree as SplitNode & { type: 'leaf' };
    expect(tree.surfaces).toEqual([term('surf-term')]);
    expect(tree.activeSurfaceIndex).toBe(0);
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it('removes a workspace whose every tab is left out and says once how many tabs that was', () => {
    const store = makeStore();
    store.getState().replaceAllWorkspaces([
      { title: 'all old', splitTree: leaf('pane-a', [legacy('surf-1'), legacy('surf-2')]) },
      { title: 'kept', splitTree: leaf('pane-b', [term('surf-term'), legacy('surf-3')]) },
    ], 1);

    const state = store.getState();
    expect(state.workspaces.map((w) => w.title)).toEqual(['kept']);
    expect(state.activeWorkspaceId).toBe(state.workspaces[0].id);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(fire.mock.calls[0][0].text).toContain('3');
  });

  it('lists the notice once, with the count, under the workspace that is active after the restore', () => {
    const store = create<WorkspaceSlice & NotificationSlice>()((...args) => ({
      ...createWorkspaceSlice(...args),
      ...createNotificationSlice(...args),
    }));
    store.getState().replaceAllWorkspaces([
      { title: 'first', splitTree: leaf('pane-a', [term('surf-a'), legacy('surf-1')]) },
      { title: 'second', splitTree: leaf('pane-b', [legacy('surf-2'), term('surf-b')]) },
    ], 1);

    const state = store.getState();
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0].text).toContain('2');
    expect(state.notifications[0].workspaceId).toBe(state.workspaces[1].id);
  });

  it('says nothing when every saved tab is restored', () => {
    const store = makeStore();
    store.getState().replaceAllWorkspaces([
      { title: 'plain', splitTree: leaf('pane-a', [term('surf-term')]) },
    ]);
    expect(store.getState().workspaces).toHaveLength(1);
    expect(fire).not.toHaveBeenCalled();
  });
});

// The app opens terminals on remote hosts only. A terminal saved while it ran
// on this computer cannot be restored, and is not moved to a host: its saved
// startup commands were written for Windows.
describe('replaceAllWorkspaces leaves out terminals saved on this computer', () => {
  let fire: ReturnType<typeof vi.fn>;
  const hostTerm = (id: string, extra: Partial<SurfaceRef> = {}): SurfaceRef =>
    ({ id: id as SurfaceId, type: 'terminal', shell: 'remote:k7', ...extra });

  beforeEach(() => {
    fire = vi.fn();
    vi.stubGlobal('window', { remotea: { notification: { fire } } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('drops a tab saved with a local shell and one saved in a Windows folder, and counts both in one notice', () => {
    const store = makeStore();
    store.getState().replaceAllWorkspaces([
      {
        title: 'mixed',
        splitTree: leaf('pane-a', [
          { id: 'surf-pwsh' as SurfaceId, type: 'terminal', shell: 'pwsh.exe' },
          { id: 'surf-win' as SurfaceId, type: 'terminal', cwd: 'C:\\Users\\x\\repo' },
          hostTerm('surf-host', { cwd: '/home/x/repo' }),
          { id: 'surf-posix' as SurfaceId, type: 'terminal', cwd: '/home/x/other' },
        ], 2),
      },
    ]);
    const tree = store.getState().workspaces[0].splitTree as SplitNode & { type: 'leaf' };
    expect(tree.surfaces).toEqual([
      hostTerm('surf-host', { cwd: '/home/x/repo' }),
      { id: 'surf-posix', type: 'terminal', cwd: '/home/x/other' },
    ]);
    expect(tree.activeSurfaceIndex).toBe(0);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(fire.mock.calls[0][0].text).toContain('2');
  });

  it('keeps a host tab saved with a Windows folder, without the folder', () => {
    const store = makeStore();
    store.getState().replaceAllWorkspaces([
      { title: 'host', splitTree: leaf('pane-a', [hostTerm('surf-host', { cwd: 'C:\\Users\\x' })]) },
    ]);
    const tree = store.getState().workspaces[0].splitTree as SplitNode & { type: 'leaf' };
    expect(tree.surfaces).toEqual([hostTerm('surf-host')]);
    expect(fire).not.toHaveBeenCalled();
  });

  it('judges a tab with no shell of its own by the shell its workspace was saved with, then clears that shell', () => {
    const store = makeStore();
    store.getState().replaceAllWorkspaces([
      {
        title: 'was local',
        shell: 'pwsh.exe',
        splitTree: leaf('pane-a', [{ id: 'surf-inherit' as SurfaceId, type: 'terminal', cwd: '/home/x' }, hostTerm('surf-host')]),
      },
      { title: 'on host', shell: 'remote:k7 claude', splitTree: leaf('pane-b', [term('surf-b')]) },
    ]);
    const [wasLocal, onHost] = store.getState().workspaces;
    expect((wasLocal.splitTree as SplitNode & { type: 'leaf' }).surfaces).toEqual([hostTerm('surf-host')]);
    // New tabs in this workspace take the default host, not the saved local shell.
    expect(wasLocal.shell).toBe('');
    expect(onHost.shell).toBe('remote:k7 claude');
    expect((onHost.splitTree as SplitNode & { type: 'leaf' }).surfaces).toEqual([term('surf-b')]);
    expect(fire.mock.calls[0][0].text).toContain('1');
  });

  it('restores no workspace when every saved tab ran on this computer', () => {
    const store = makeStore();
    store.getState().replaceAllWorkspaces([
      { title: 'a', shell: 'pwsh.exe', splitTree: leaf('pane-a', [term('surf-1'), term('surf-2')]) },
      { title: 'b', splitTree: leaf('pane-b', [{ id: 'surf-3' as SurfaceId, type: 'terminal', shell: 'cmd.exe' }]) },
    ], 1);
    expect(store.getState().workspaces).toEqual([]);
    expect(store.getState().activeWorkspaceId).toBeNull();
    expect(fire).toHaveBeenCalledTimes(1);
    expect(fire.mock.calls[0][0].text).toContain('3');
  });
});
