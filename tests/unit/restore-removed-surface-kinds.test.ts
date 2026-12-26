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
