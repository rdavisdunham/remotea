import { describe, it, expect, beforeEach } from 'vitest';
import { create } from 'zustand';
import { createWorkspaceSlice, WorkspaceSlice } from '../../src/renderer/store/workspace-slice';
import { SplitNode, WorkspaceId } from '../../src/shared/types';

/**
 * Close-session guard (issue #90). requestCloseWorkspace is the path behind
 * every USER close gesture (sidebar ×, context menu, Ctrl+Shift+W): with the
 * opt-in pref off it must behave exactly like closeWorkspace (no behaviour
 * change for existing users); with it on, nothing closes until the dialog's
 * confirm action runs. Programmatic closes (pipe-bridge) call closeWorkspace
 * directly and are out of scope here by design.
 */

// The pref lives in the settings slice; the composed production store carries
// both. Tests fake just the field requestCloseWorkspace reads.
type TestStore = WorkspaceSlice & {
  workspacePrefs: { confirmWorkspaceClose: boolean };
};

/**
 * A workspace with no terminal: this guard is for closes that end nothing on
 * a host, and every terminal is on one (those go to the remote close dialog).
 */
let notesTabs = 0;
function notes(): SplitNode {
  const n = ++notesTabs;
  return { type: 'leaf', paneId: `pane-n${n}`, surfaces: [{ id: `surf-n${n}`, type: 'markdown' }], activeSurfaceIndex: 0 } as SplitNode;
}

function makeStore(confirmWorkspaceClose: boolean) {
  return create<TestStore>()((set, get, api) => ({
    ...createWorkspaceSlice(
      set as never,
      get as never,
      api as never,
    ),
    workspacePrefs: { confirmWorkspaceClose },
  }));
}

describe('workspace close guard (issue #90)', () => {
  describe('pref off (default)', () => {
    let useStore: ReturnType<typeof makeStore>;
    let wsId: WorkspaceId;

    beforeEach(() => {
      useStore = makeStore(false);
      wsId = useStore.getState().createWorkspace({ title: 'A', splitTree: notes() })!;
    });

    it('requestCloseWorkspace closes immediately, no pending state', () => {
      useStore.getState().requestCloseWorkspace(wsId);
      expect(useStore.getState().workspaces).toHaveLength(0);
      expect(useStore.getState().pendingCloseWorkspaceIds).toEqual([]);
    });
  });

  describe('pref on', () => {
    let useStore: ReturnType<typeof makeStore>;
    let wsId: WorkspaceId;

    beforeEach(() => {
      useStore = makeStore(true);
      wsId = useStore.getState().createWorkspace({ title: 'A', splitTree: notes() })!;
    });

    it('parks the id instead of closing', () => {
      useStore.getState().requestCloseWorkspace(wsId);
      expect(useStore.getState().workspaces).toHaveLength(1);
      expect(useStore.getState().pendingCloseWorkspaceIds).toEqual([wsId]);
    });

    it('confirmPendingClose closes everything queued and clears the queue', () => {
      const wsB = useStore.getState().createWorkspace({ title: 'B', splitTree: notes() })!;
      useStore.getState().requestCloseWorkspace(wsId);
      useStore.getState().requestCloseWorkspace(wsB);
      useStore.getState().confirmPendingClose();
      expect(useStore.getState().workspaces).toHaveLength(0);
      expect(useStore.getState().pendingCloseWorkspaceIds).toEqual([]);
    });

    it('cancelPendingClose closes nothing', () => {
      useStore.getState().requestCloseWorkspace(wsId);
      useStore.getState().cancelPendingClose();
      expect(useStore.getState().workspaces).toHaveLength(1);
      expect(useStore.getState().pendingCloseWorkspaceIds).toEqual([]);
    });

    it('deduplicates repeat requests for the same workspace', () => {
      useStore.getState().requestCloseWorkspace(wsId);
      useStore.getState().requestCloseWorkspace(wsId);
      expect(useStore.getState().pendingCloseWorkspaceIds).toEqual([wsId]);
    });

    it('"close others" style batch queues every victim for one dialog', () => {
      const wsB = useStore.getState().createWorkspace({ title: 'B', splitTree: notes() })!;
      const wsC = useStore.getState().createWorkspace({ title: 'C', splitTree: notes() })!;
      [wsB, wsC].forEach((id) => useStore.getState().requestCloseWorkspace(id));
      expect(useStore.getState().pendingCloseWorkspaceIds).toEqual([wsB, wsC]);
      useStore.getState().confirmPendingClose();
      expect(useStore.getState().workspaces.map((w) => w.id)).toEqual([wsId]);
    });
  });

  describe('without a settings slice (CLI-style composition)', () => {
    it('treats a missing pref as guard off', () => {
      const useStore = create<WorkspaceSlice>()((...args) => ({
        ...createWorkspaceSlice(...args),
      }));
      const wsId = useStore.getState().createWorkspace({ title: 'A', splitTree: notes() })!;
      useStore.getState().requestCloseWorkspace(wsId);
      expect(useStore.getState().workspaces).toHaveLength(0);
    });
  });
});
