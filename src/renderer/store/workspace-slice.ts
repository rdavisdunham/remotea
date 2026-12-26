import { StateCreator } from 'zustand';
import { v4 as uuid } from 'uuid';
import { WorkspaceId, WorkspaceInfo, SplitNode, SavedLayout, PaneId, SurfaceId } from '../../shared/types';
import { isPosixPath } from '../../shared/paths';
import { isRemoteShellSpec } from '../../shared/remote-shell-spec';
import { buildWorkspaceTree, WorkspaceLayout, instantiateLayout, freezeSurfaceCwds, dropEphemeralSurfaces, dropCodeContent, dropUnrestorableSurfaces, mergeStartupCommands } from './split-utils';
import { closeRemoteGroups, forgetSurfaceLocally, hideRemoteSessionHere, killDroppedSurfaces, killSurfacePty, killTreeTerminalPtys } from './pty-teardown';
import { allSurfaceIds, forEachSurface, isRemoteWorkspace, remoteHostOf, remoteSurfacesOf, type RemoteCloseRequest } from './remote-close';
import { addsTerminalWithoutHost, surfaceIdsOf } from './launch-guard';
import { latestRemoteViews } from '../remote-sessions/registry-cache';
import { remoteTargetsAllExited } from '../remote-sessions/close-summary';
// The one module that owns every tab-label rule. It is pure (no React), so the
// store importing it pulls in nothing but the label helpers.
import { deriveWorkspaceTitle } from '../components/SplitPane/surface-label';
import type { TranslationKey } from '../i18n/core';

/** Defaults to returning the fallback verbatim so callers that omit `t` still see English. */
type T = (key: TranslationKey, fallback?: string) => string;
const identityT: T = (_key, fallback) => fallback ?? _key;

// Settings live in a sibling slice; this creator is only typed for its own
// slice (same reach-across pattern requestCloseWorkspace already uses below
// for `workspacePrefs`), so pull both out through one cast.
type SettingsReach = {
  workspacePrefs?: {
    defaultLayoutId?: string | null;
    newWorkspacePanes?: number;
    newWorkspaceLayout?: WorkspaceLayout;
  };
  savedLayouts?: SavedLayout[];
  setSavedLayouts?: (layouts: SavedLayout[]) => void;
};

/** The default shell decides whether a tab with no shell of its own is remote. */
function defaultShellOf(get: () => unknown): string | undefined {
  return (get() as { workspacePrefs?: { defaultShell?: string } }).workspacePrefs?.defaultShell;
}

/**
 * One notice for a restore that left tabs out: an entry in the notification
 * list (it needs a workspace to belong to) and a desktop toast, which also
 * covers a restore that left no workspace at all.
 */
function announceDroppedSurfaces(get: () => unknown, count: number, workspaceId: WorkspaceId | null, t: T): void {
  const title = t('notification.tabsNotRestored.title', 'Saved tabs not restored');
  const text = t('notification.tabsNotRestored.text', 'Tabs left out: {n}. remotea can no longer open them.')
    .replace('{n}', String(count));
  const addNotification = (get() as {
    addNotification?: (n: { surfaceId: SurfaceId; workspaceId: WorkspaceId; title: string; text: string }) => unknown;
  }).addNotification;
  if (workspaceId) addNotification?.({ surfaceId: '' as SurfaceId, workspaceId, title, text });
  try {
    const fire = (globalThis as {
      window?: { remotea?: { notification?: { fire?: (data: { surfaceId: string; text: string; title: string }) => void } } };
    }).window?.remotea?.notification?.fire;
    fire?.({ surfaceId: '', text, title });
  } catch {
    /* no preload (unit tests): the notification list entry is the notice */
  }
}

/** Surface-slice actions the remote close dialog carries out for a tab-level close. */
type SurfaceReach = {
  closeSurface?: (workspaceId: WorkspaceId, paneId: PaneId, surfaceId: SurfaceId) => void;
  dropSurfacesLocal?: (surfaceIds: readonly string[]) => void;
};

/**
 * Resolves what a "new workspace" looks like when the caller hasn't supplied
 * an explicit `splitTree`. Two ranked sources, and no third:
 *
 *  1. a saved layout marked default (`workspacePrefs.defaultLayoutId`) — richer,
 *     since it carries each pane's shell, cwd and startup commands;
 *  2. otherwise the configured pane count and arrangement (issue #212).
 *
 * `fallback` used to default to `createLeaf`, and that default was the bug
 * #212 reported. Callers disagreed about what a new workspace was: App.tsx
 * passed `buildDefaultSplitTree` for the sidebar `+`, while `createWorkspace` —
 * the CLI's path — took the parameter default and made one pane. Same function,
 * two answers, neither configurable. The parameter is gone: there is now one
 * answer and it is a setting.
 */
export function resolveDefaultSplitTree(get: () => unknown): SplitNode {
  return resolveDefaultLayout(get).splitTree;
}

/** `resolveDefaultSplitTree`, plus the saved layout it came from, if any. */
function resolveDefaultLayout(get: () => unknown): { splitTree: SplitNode; layout?: SavedLayout } {
  const settings = get() as SettingsReach;
  const saved = settings.savedLayouts?.find((l) => l.id === settings.workspacePrefs?.defaultLayoutId);
  if (saved) return { splitTree: instantiateLayout(saved.splitTree), layout: saved };
  // A store that has no settings slice at all (a unit test building this slice
  // on its own) still gets the shipped shape rather than a crash.
  return {
    splitTree: buildWorkspaceTree(
      settings.workspacePrefs?.newWorkspacePanes ?? 1,
      settings.workspacePrefs?.newWorkspaceLayout ?? 'grid',
    ),
  };
}

/**
 * The title of the next workspace made from a saved layout: its name plus an
 * instance number, `Work-1`, `Work-2`, … The number is one past the highest
 * `Name-N` among the workspaces open NOW, so it never repeats a live title and
 * starts again at 1 once they are all closed. A plain `Work` (the workspace the
 * layout was saved from) does not count — it is not an instance.
 *
 * Returns '' for a blank name; the caller falls back to the tab-derived title.
 */
export function layoutInstanceTitle(layoutName: string, workspaces: Array<{ title: string }>): string {
  const name = layoutName.trim();
  if (!name) return '';
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${escaped}-(\\d+)$`);
  let highest = 0;
  for (const ws of workspaces) {
    const match = pattern.exec(ws.title);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return `${name}-${highest + 1}`;
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface WorkspaceSlice {
  workspaces: WorkspaceInfo[];
  activeWorkspaceId: WorkspaceId | null;
  /**
   * Sessions queued behind the close-confirmation dialog (issue #90). Non-empty
   * only while the dialog is up; "Close others" funnels every victim in here so
   * the user confirms the batch once instead of racing N dialogs. Runtime-only.
   */
  pendingCloseWorkspaceIds: WorkspaceId[];
  /**
   * The open "Save layout preset" naming dialog (#329), or null. `workspaceId`
   * is captured when the dialog OPENS — the workspace right-clicked in the
   * sidebar, or the active one — so switching workspaces while it is up cannot
   * change what gets saved. Runtime-only, like the close queue above.
   */
  pendingLayoutSave: { workspaceId: WorkspaceId; suggestedName: string } | null;
  /**
   * Workspace pending close-confirmation for a Git Worktree (#7).
   * Prompt options: Keep branch (default), Discard (delete branch), Cancel.
   */
  pendingCloseWorktree: WorkspaceInfo | null;
  cancelCloseWorktree(): void;
  /**
   * The connect screen is up: a terminal was asked for while there is no
   * default host to open it on. It offers adding one. Runtime-only.
   */
  connectScreenOpen: boolean;
  closeConnectScreen(): void;

  /**
   * Returns null, adding nothing, when a terminal in the new workspace would
   * name no host (see launch-guard.ts); with no default host that also opens
   * the connect screen.
   */
  createWorkspace(options?: Partial<WorkspaceInfo>, t?: T): WorkspaceId | null;
  /**
   * A workspace from one saved layout, titled `{layout name}-{n}`. Returns null
   * when the layout no longer exists (deleted between a menu render and the
   * click), or when createWorkspace refuses it. Does not select the new
   * workspace.
   */
  createWorkspaceFromLayout(layoutId: string, t?: T): WorkspaceId | null;
  closeWorkspace(id: WorkspaceId): void;
  /**
   * Close a workspace on behalf of a USER gesture (sidebar ×, context menu,
   * Ctrl+Shift+W). Honours the opt-in `confirmWorkspaceClose` pref by parking
   * the id in `pendingCloseWorkspaceIds` for the dialog instead of closing.
   * Programmatic closes (CLI/agents via pipe-bridge) call closeWorkspace()
   * directly and never prompt.
   */
  requestCloseWorkspace(id: WorkspaceId): void;
  /** Dialog "Close" button: close everything queued and dismiss. */
  confirmPendingClose(): void;
  /** Dialog "Cancel" / Escape: drop the queue, close nothing. */
  cancelPendingClose(): void;
  /**
   * remotea: closes the user asked for that would end sessions on a remote
   * host, waiting for the remote close dialog (one at a time, head first).
   * Always asked, whatever `confirmWorkspaceClose` says. Runtime-only.
   */
  pendingRemoteClose: RemoteCloseRequest[];
  /**
   * remotea: the routing every USER close gesture (workspace ×, Ctrl+Shift+W,
   * tab ×, Ctrl+W, pane ×, Close others/to the right) goes through first.
   * Closing `surfaceIds` of the workspace would end remote sessions: park the
   * close for the dialog and answer true — the caller then closes nothing.
   * False: nothing remote is involved (or only sessions that already exited),
   * carry on with the ordinary close. A close that would empty a workspace
   * bound to a server group becomes a whole-workspace request.
   */
  routeRemoteClose(workspaceId: WorkspaceId, surfaceIds: readonly string[]): boolean;
  /**
   * remotea: "Hide on this device" for a whole workspace. Its remote tabs are
   * hidden here (they keep running and stay on other devices), its local
   * tabs close as usual, and the workspace goes away on this device only.
   * Never sends a server close: no group close, no session close.
   */
  hideWorkspaceOnDevice(id: WorkspaceId): void;
  /** The remote close dialog's answer for the request at the head of the queue. */
  resolveRemoteClose(choice: 'hide' | 'end' | 'cancel'): void;
  selectWorkspace(id: WorkspaceId): void;
  renameWorkspace(id: WorkspaceId, title: string): void;
  reorderWorkspaces(ids: WorkspaceId[]): void;
  updateWorkspaceMetadata(id: WorkspaceId, partial: Partial<WorkspaceInfo>): void;
  /**
   * Every layout change of an open workspace. False, changing nothing, when
   * `tree` adds a terminal that names no host (see launch-guard.ts); with no
   * default host that also opens the connect screen.
   */
  updateSplitTree(id: WorkspaceId, tree: SplitNode): boolean;
  replaceAllWorkspaces(workspaces: Array<Partial<WorkspaceInfo>>, activeIndex?: number, t?: T): void;
  /**
   * Snapshot the active workspace's (or `workspaceId`'s) current pane arrangement (geometry, plus
   * whatever shell/cwd/startupCommands each pane's surface already has) as a
   * new named entry in `savedLayouts`. Returns the new layout's id, or null
   * if there's no active workspace.
   */
  saveCurrentLayoutAsPreset(name: string, workspaceId?: WorkspaceId): string | null;
  /**
   * Open the naming dialog for a new preset (#329). Captures `workspaceId`
   * (default: the active workspace) right now; returns false, opening nothing,
   * when there is no such workspace — the caller reports that.
   */
  requestLayoutSave(suggestedName: string, workspaceId?: WorkspaceId): boolean;
  /** Dialog Save: create the preset under `name` (trimmed, non-empty) and close. */
  confirmLayoutSave(name: string): string | null;
  /** Dialog Cancel / Escape: close without creating anything. */
  cancelLayoutSave(): void;
  /**
   * Overwrite an existing `savedLayouts` entry's geometry with the active
   * workspace's current arrangement, keeping its id/name in place.
   * Returns false if there's no active workspace or `id` doesn't exist.
   */
  updateLayoutFromCurrent(id: string): boolean;
}

// ─── Slice creator ───────────────────────────────────────────────────────────

type SliceSet = Parameters<StateCreator<WorkspaceSlice>>[0];
type SliceGet = Parameters<StateCreator<WorkspaceSlice>>[1];

/** Drop one workspace from the list, selecting a neighbour if it was active. Tears nothing down. */
function removeWorkspaceEntry(set: SliceSet, get: SliceGet, id: WorkspaceId): void {
  // Its notifications can no longer be read by focusing a pane, so they
  // would sit in the bell for the life of the window (#385). The notification
  // slice is composed beside this one at runtime; this creator is typed for
  // its own slice only, as with workspacePrefs below.
  (get() as unknown as { clearWorkspaceNotifications?: (wsId: WorkspaceId) => void })
    .clearWorkspaceNotifications?.(id);
  set((state) => {
    const idx = state.workspaces.findIndex((w) => w.id === id);
    if (idx === -1) return state;

    const next = state.workspaces.filter((w) => w.id !== id);

    let nextActiveId = state.activeWorkspaceId;
    if (state.activeWorkspaceId === id) {
      // Pick neighbour: prefer the one after, then before
      if (next.length === 0) {
        nextActiveId = null;
      } else {
        const newIdx = Math.min(idx, next.length - 1);
        nextActiveId = next[newIdx].id;
      }
    }

    return {
      workspaces: next,
      activeWorkspaceId: nextActiveId,
      pendingCloseWorktree: state.pendingCloseWorktree?.id === id ? null : state.pendingCloseWorktree,
    };
  });
}

/**
 * The one check behind every action that adds terminals. True when `tree`
 * would add one that names no host: the caller then adds nothing. With no
 * default host the answer is the connect screen; with one, only a shell on
 * this computer is refused, and the caller reports that.
 */
function refusesTerminals(set: SliceSet, get: SliceGet, tree: SplitNode, workspaceShell: string | undefined): boolean {
  const defaultShell = defaultShellOf(get);
  if (!addsTerminalWithoutHost(tree, workspaceShell, defaultShell, () => surfaceIdsOf(get().workspaces.map((w) => w.splitTree)))) return false;
  if (!defaultShell) set({ connectScreenOpen: true });
  return true;
}

/** Queue a remote close for the dialog; one request per workspace at a time. */
function enqueueRemoteClose(set: SliceSet, req: RemoteCloseRequest): void {
  set((state) => {
    const queue = state.pendingRemoteClose;
    const dup = queue.findIndex((q) => q.workspaceId === req.workspaceId);
    if (dup === -1) return { pendingRemoteClose: [...queue, req] };
    // A whole-workspace request supersedes a tab-level one for the same workspace.
    if (req.scope === 'workspace' && queue[dup].scope !== 'workspace') {
      return { pendingRemoteClose: queue.map((q, i) => (i === dup ? req : q)) };
    }
    return state;
  });
}

export const createWorkspaceSlice: StateCreator<WorkspaceSlice> = (set, get) => ({
  workspaces: [],
  activeWorkspaceId: null,
  pendingCloseWorkspaceIds: [],
  pendingRemoteClose: [],
  pendingLayoutSave: null,
  pendingCloseWorktree: null,

  cancelCloseWorktree(): void {
    set({ pendingCloseWorktree: null });
  },

  connectScreenOpen: false,

  closeConnectScreen(): void {
    set({ connectScreenOpen: false });
  },

  createWorkspace(options = {}, t = identityT): WorkspaceId | null {
    const id: WorkspaceId = `ws-${uuid()}`;
    const resolved = options.splitTree ? { splitTree: options.splitTree } : resolveDefaultLayout(get);
    const splitTree = resolved.splitTree;
    if (refusesTerminals(set, get, splitTree, options.shell)) return null;
    const workspace: WorkspaceInfo = {
      id,
      // `??`, not `||`: an explicit title — even `--title ""` — is kept as given.
      // Without one, a workspace built from the default saved layout is named
      // after that layout (`Work-2`); otherwise after the tabs it opens with;
      // only a workspace with nothing to name it after gets the numbered title.
      // Computed once: later tab changes never rename it.
      title: options.title
        ?? (layoutInstanceTitle(resolved.layout?.name ?? '', get().workspaces)
          || deriveWorkspaceTitle(splitTree, options.cwd, options.shell, t)
          || t('workspace.defaultTitle', 'Workspace {n}').replace('{n}', String(get().workspaces.length + 1))),
      titleIsDefault: options.title === undefined ? true : options.titleIsDefault,
      pinned: options.pinned ?? false,
      shell: options.shell || '',
      splitTree,
      unreadCount: options.unreadCount ?? 0,
      customColor: options.customColor,
      gitBranch: options.gitBranch,
      gitDirty: options.gitDirty,
      cwd: options.cwd,
      // Seed the WSL fallback from the folder the workspace was opened on
      // ("Open in remotea" on a \\wsl.localhost path, `remotea new-workspace --cwd`,
      // a restored session). Without this seed a workspace whose only reporting
      // pane is pwsh would have no POSIX path at all, and its WSL panes would
      // stay on `--cd ~` for the rest of the session.
      posixCwd: options.posixCwd ?? (options.cwd && isPosixPath(options.cwd) ? options.cwd : undefined),
      prNumber: options.prNumber,
      prStatus: options.prStatus,
      prLabel: options.prLabel,
      // No current caller passes PR fields into createWorkspace, so this is
      // latent — but a workspace created WITH a PR and no recorded owner
      // would have a badge nothing could ever clear (clear_pr is only
      // honoured from ws.prSurfaceId; see pr-metadata.ts). Copying it keeps
      // the PR fields internally consistent regardless.
      prSurfaceId: options.prSurfaceId,
      ports: options.ports,
      notificationText: options.notificationText,
      shellState: options.shellState,
      worktree: options.worktree,
      remoteGroups: options.remoteGroups,
      eridaniTask: options.eridaniTask,
    };

    set((state) => {
      const isFirst = state.workspaces.length === 0;
      return {
        workspaces: [...state.workspaces, workspace],
        activeWorkspaceId: isFirst ? id : state.activeWorkspaceId,
      };
    });

    return id;
  },

  createWorkspaceFromLayout(layoutId: string, t = identityT): WorkspaceId | null {
    const layout = (get() as SettingsReach).savedLayouts?.find((l) => l.id === layoutId);
    if (!layout) return null;
    const title = layoutInstanceTitle(layout.name, get().workspaces);
    return get().createWorkspace({
      splitTree: instantiateLayout(layout.splitTree),
      // A blank layout name gives '' and must not become an explicit empty
      // title: leave it undefined so the tab-derived title applies.
      ...(title ? { title, titleIsDefault: true } : {}),
    }, t);
  },

  closeWorkspace(id: WorkspaceId): void {
    // Reap every shell in the workspace before dropping its subtree (issue #65).
    // Closing a workspace (Ctrl+Shift+W, sidebar ×, `remotea close-workspace`) used
    // to discard the entire split tree WITHOUT killing any of its PTYs, orphaning
    // every pane's wrapper shell for the life of the app.
    const closing = get().workspaces.find((w) => w.id === id);
    // remotea: a workspace bound to a shared group closes that group on every
    // device — including sessions some device had hidden. The per-tab kills
    // below then find them already closed (idempotent on the server). This is
    // the programmatic close (CLI, agents) and the dialog's "End sessions on
    // this host"; user gestures on a remote workspace go through
    // requestCloseWorkspace / routeRemoteClose and the dialog first.
    if (closing?.remoteGroups) closeRemoteGroups(closing.remoteGroups);
    if (closing) killTreeTerminalPtys(closing.splitTree);
    removeWorkspaceEntry(set, get, id);
  },

  hideWorkspaceOnDevice(id: WorkspaceId): void {
    const ws = get().workspaces.find((w) => w.id === id);
    if (!ws) return;
    const defaultShell = defaultShellOf(get);
    forEachSurface(ws.splitTree, (s) => {
      const host = remoteHostOf(s, ws.shell, defaultShell);
      if (host) {
        forgetSurfaceLocally(s.id);
        hideRemoteSessionHere(host, s.id);
      } else {
        killSurfacePty(s);
      }
    });
    removeWorkspaceEntry(set, get, id);
  },

  routeRemoteClose(workspaceId: WorkspaceId, surfaceIds: readonly string[]): boolean {
    const ws = get().workspaces.find((w) => w.id === workspaceId);
    if (!ws) return false;
    const defaultShell = defaultShellOf(get);
    const all = allSurfaceIds(ws.splitTree);
    const targets = new Set(surfaceIds);
    const empties = all.every((id) => targets.has(id));
    if (empties && isRemoteWorkspace(ws, defaultShell)) {
      enqueueRemoteClose(set, { workspaceId, scope: 'workspace', surfaceIds: [] });
      return true;
    }
    const remote = remoteSurfacesOf(ws, defaultShell);
    if (!surfaceIds.some((id) => remote.has(id))) return false;
    if (remoteTargetsAllExited(remote, surfaceIds, latestRemoteViews())) return false;
    enqueueRemoteClose(set, { workspaceId, scope: 'surfaces', surfaceIds: [...surfaceIds] });
    return true;
  },

  resolveRemoteClose(choice: 'hide' | 'end' | 'cancel'): void {
    const [head, ...rest] = get().pendingRemoteClose;
    if (!head) return;
    set({ pendingRemoteClose: rest });
    if (choice === 'cancel') return;
    const wsId = head.workspaceId as WorkspaceId;
    const ws = get().workspaces.find((w) => w.id === wsId);
    if (!ws) return;
    if (head.scope === 'workspace') {
      if (choice === 'end') get().closeWorkspace(wsId);
      else get().hideWorkspaceOnDevice(wsId);
      return;
    }
    // The layout may have changed while the dialog was up. If these tabs are
    // now all the workspace holds, closing them would close the workspace —
    // and with it the server group, which this dialog never named.
    const targets = new Set(head.surfaceIds);
    if (allSurfaceIds(ws.splitTree).every((id) => targets.has(id))) {
      if (choice === 'hide') get().hideWorkspaceOnDevice(wsId);
      else enqueueRemoteClose(set, { workspaceId: wsId, scope: 'workspace', surfaceIds: [] });
      return;
    }
    const reach = get() as unknown as SurfaceReach;
    const defaultShell = defaultShellOf(get);
    const remote = remoteSurfacesOf(ws, defaultShell);
    if (choice === 'hide') {
      const hidden: string[] = [];
      for (const id of head.surfaceIds) {
        const host = remote.get(id);
        if (!host) continue;
        hideRemoteSessionHere(host, id);
        hidden.push(id);
      }
      reach.dropSurfacesLocal?.(hidden);
    }
    // Ending closes every targeted tab; hiding still closes the LOCAL ones the gesture named.
    for (const id of head.surfaceIds) {
      if (choice === 'hide' && remote.has(id)) continue;
      const current = get().workspaces.find((w) => w.id === wsId);
      if (!current) return;
      let paneId: string | null = null;
      forEachSurface(current.splitTree, (s, p) => { if (s.id === id) paneId = p; });
      if (paneId) reach.closeSurface?.(wsId, paneId as PaneId, id as SurfaceId);
    }
  },

  requestCloseWorkspace(id: WorkspaceId): void {
    const ws = get().workspaces.find((w) => w.id === id);
    // remotea: a workspace with remote sessions always asks — Hide on this
    // device, or End sessions on this host — whatever confirmWorkspaceClose
    // says. Ending closes its server group on every device, including
    // sessions hidden here and Eridani runs, so it is never done silently.
    if (ws && isRemoteWorkspace(ws, defaultShellOf(get))) {
      enqueueRemoteClose(set, { workspaceId: id, scope: 'workspace', surfaceIds: [] });
      return;
    }
    if (ws?.worktree) {
      set({ pendingCloseWorktree: ws });
      return;
    }
    // The pref lives in the settings slice; the composed store carries both
    // slices at runtime, but this creator is only typed for its own slice.
    const prefs = (get() as unknown as { workspacePrefs?: { confirmWorkspaceClose?: boolean } })
      .workspacePrefs;
    if (!prefs?.confirmWorkspaceClose) {
      get().closeWorkspace(id);
      return;
    }
    set((state) => ({
      pendingCloseWorkspaceIds: state.pendingCloseWorkspaceIds.includes(id)
        ? state.pendingCloseWorkspaceIds
        : [...state.pendingCloseWorkspaceIds, id],
    }));
  },

  confirmPendingClose(): void {
    const ids = get().pendingCloseWorkspaceIds;
    set({ pendingCloseWorkspaceIds: [] });
    ids.forEach((id) => get().closeWorkspace(id));
  },

  cancelPendingClose(): void {
    set({ pendingCloseWorkspaceIds: [] });
  },

  selectWorkspace(id: WorkspaceId): void {
    set({ activeWorkspaceId: id });
  },

  renameWorkspace(id: WorkspaceId, title: string): void {
    set((state) => ({
      workspaces: state.workspaces.map((w) => {
        if (w.id !== id) return w;
        // A chosen name stops following the window title.
        const rest = { ...w };
        delete rest.titleIsDefault;
        return { ...rest, title };
      }),
    }));
  },

  reorderWorkspaces(ids: WorkspaceId[]): void {
    set((state) => {
      const map = new Map(state.workspaces.map((w) => [w.id, w]));
      const reordered = ids.flatMap((id) => {
        const w = map.get(id);
        return w ? [w] : [];
      });
      return { workspaces: reordered };
    });
  },

  updateWorkspaceMetadata(id: WorkspaceId, partial: Partial<WorkspaceInfo>): void {
    set((state) => ({
      workspaces: state.workspaces.map((w) => (w.id === id ? { ...w, ...partial } : w)),
    }));
  },

  updateSplitTree(id: WorkspaceId, tree: SplitNode): boolean {
    const ws = get().workspaces.find((w) => w.id === id);
    if (ws && refusesTerminals(set, get, tree, ws.shell)) return false;
    set((state) => ({
      workspaces: state.workspaces.map((w) => (w.id === id ? { ...w, splitTree: tree } : w)),
    }));
    return true;
  },

  replaceAllWorkspaces(savedConfigs: Array<Partial<WorkspaceInfo>>, savedActiveIndex?: number, t = identityT): void {
    // Saved state can hold tabs this build cannot open: a kind it no longer
    // has, or a terminal saved while it ran on this computer. Every restore
    // comes through here, so this is where they are left out: a workspace with
    // no tab left is not restored, and the active index follows the workspace
    // it named.
    let droppedSurfaces = 0;
    let activeIndex = savedActiveIndex;
    const workspaceConfigs: Array<Partial<WorkspaceInfo>> = [];
    savedConfigs.forEach((config, savedIndex) => {
      let kept = config;
      if (config.splitTree) {
        const pass = dropUnrestorableSurfaces(config.splitTree, config.shell);
        droppedSurfaces += pass.dropped;
        if (!pass.tree) return;
        if (pass.tree !== config.splitTree) kept = { ...config, splitTree: pass.tree };
      }
      if (savedIndex === savedActiveIndex) activeIndex = workspaceConfigs.length;
      workspaceConfigs.push(kept);
    });

    const newWorkspaces: WorkspaceInfo[] = workspaceConfigs.map((config, i) => ({
      id: `ws-${uuid()}` as WorkspaceId,
      title: config.title ?? t('workspace.defaultTitle', 'Workspace {n}').replace('{n}', String(i + 1)),
      titleIsDefault: config.title === undefined ? true : config.titleIsDefault,
      pinned: config.pinned ?? false,
      // A shell saved for this computer is not carried over: new tabs in the
      // workspace inherit it, and they open on the default host instead.
      shell: isRemoteShellSpec(config.shell) ? config.shell! : '',
      splitTree: config.splitTree ?? resolveDefaultSplitTree(get),
      unreadCount: 0,
      customColor: config.customColor,
      cwd: config.cwd,
      // Same seed as createWorkspace, which is what repairs a session saved
      // before this field existed: its workspaces come back with `cwd` already
      // rewritten to C:\Users\<user> by a pwsh pane, so falling back to `cwd`
      // when it is POSIX is the only place the project path can still be found.
      posixCwd: config.posixCwd ?? (config.cwd && isPosixPath(config.cwd) ? config.cwd : undefined),
      explorerOpen: config.explorerOpen,
      explorerDismissed: config.explorerDismissed,
      explorerWidth: config.explorerWidth,
      explorerExpanded: config.explorerExpanded,
      explorerShowHidden: config.explorerShowHidden,
      worktree: config.worktree,
      remoteGroups: config.remoteGroups,
      eridaniTask: config.eridaniTask,
    }));

    // IDs are regenerated above, so a saved activeWorkspaceId is meaningless —
    // callers pass the index of the previously-active workspace instead.
    const clampedIndex =
      typeof activeIndex === 'number' && newWorkspaces.length > 0
        ? Math.max(0, Math.min(activeIndex, newWorkspaces.length - 1))
        : 0;

    // Load session swaps the whole layout at once, so it is a close path too
    // (#361): whatever the old layout held and the new one does not must lose
    // its shell here, as closeWorkspace does. A startup restore has nothing to
    // drop (the store starts empty), and a surface both layouts hold keeps its
    // live terminal through the keep-alive host (#346).
    killDroppedSurfaces(get().workspaces.map((w) => w.splitTree), newWorkspaces.map((w) => w.splitTree));

    const activeWorkspaceId = newWorkspaces.length > 0 ? newWorkspaces[clampedIndex].id : null;
    set({ workspaces: newWorkspaces, activeWorkspaceId });

    if (droppedSurfaces > 0) announceDroppedSurfaces(get, droppedSurfaces, activeWorkspaceId, t);
  },

  requestLayoutSave(suggestedName: string, workspaceId?: WorkspaceId): boolean {
    const state = get();
    const id = workspaceId ?? state.activeWorkspaceId;
    if (!id || !state.workspaces.some((w) => w.id === id)) return false;
    set({ pendingLayoutSave: { workspaceId: id, suggestedName } });
    return true;
  },

  confirmLayoutSave(name: string): string | null {
    const pending = get().pendingLayoutSave;
    const trimmed = name.trim();
    if (!pending || !trimmed) return null;
    const id = get().saveCurrentLayoutAsPreset(trimmed, pending.workspaceId);
    set({ pendingLayoutSave: null });
    return id;
  },

  cancelLayoutSave(): void {
    set({ pendingLayoutSave: null });
  },

  saveCurrentLayoutAsPreset(name: string, workspaceId?: WorkspaceId): string | null {
    const state = get();
    const targetId = workspaceId ?? state.activeWorkspaceId;
    const active = state.workspaces.find((w) => w.id === targetId);
    if (!active) return null;

    const settings = get() as unknown as SettingsReach;
    if (!settings.setSavedLayouts) return null;

    const layout: SavedLayout = {
      id: crypto.randomUUID(),
      name,
      // Same live-field sanitizer named-session save uses (App.tsx's
      // handleSaveSession) — strips nothing but the spawn `cwd`/`currentCwd`
      // reconciliation, keeps shell/startupCommands/colorScheme as-is.
      //
      // dropEphemeralSurfaces is part of that sanitizer, not an extra: a saved
      // layout is a TEMPLATE, and instantiateLayout spreads every surface field
      // through, so an explorer preview tab left in here would be reborn — flag,
      // previewed file and all — in every workspace made from this layout,
      // forever. That is worse than leaking one into a session, which is why
      // SurfaceRef.ephemeral says "never persisted" without qualification.
      splitTree: dropCodeContent(dropEphemeralSurfaces(freezeSurfaceCwds(active.splitTree))),
      createdAt: Date.now(),
    };
    settings.setSavedLayouts([...(settings.savedLayouts ?? []), layout]);
    return layout.id;
  },

  updateLayoutFromCurrent(id: string): boolean {
    const state = get();
    const active = state.workspaces.find((w) => w.id === state.activeWorkspaceId);
    if (!active) return false;

    const settings = get() as unknown as SettingsReach;
    const existing = settings.savedLayouts?.find((l) => l.id === id);
    if (!settings.setSavedLayouts || !existing) return false;

    // Same pair as saveCurrentLayoutAsPreset above — see the note there for why
    // an ephemeral surface must never reach a saved layout.
    const frozen = mergeStartupCommands(
      dropCodeContent(dropEphemeralSurfaces(freezeSurfaceCwds(active.splitTree))),
      existing.splitTree,
    );
    settings.setSavedLayouts(settings.savedLayouts!.map((l) => (l.id === id ? { ...l, splitTree: frozen } : l)));
    return true;
  },
});
