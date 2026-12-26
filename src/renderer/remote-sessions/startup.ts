/**
 * remotea: first launch on a new device. When the default shell is a remote
 * host that already has sessions, the window starts empty and sync places
 * them (in their shared workspaces) instead of opening a default workspace of
 * brand-new sessions next to them.
 */
import { useStore } from '../store';
import { parseRemoteShellSpec } from '../../shared/remote-shell-spec';
import type { RemoteRegistryView } from '../../shared/remote-hosts-types';
import { makeT, type Translator } from '../i18n/core';

export async function remoteSessionsWillPopulate(timeoutMs = 4000): Promise<boolean> {
  const spec = parseRemoteShellSpec(useStore.getState().workspacePrefs.defaultShell);
  const views = (window as unknown as { remotea?: { remoteSessions?: { views(): Promise<RemoteRegistryView[]> } } }).remotea?.remoteSessions?.views;
  if (!spec || !views) return false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const view = (await views()).find((v) => v.hostId === spec.hostId);
      if (view?.connected) return view.sessions.some((s) => !s.hiddenBy.includes(view.deviceId));
    } catch {
      return false;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

/**
 * What a window opens with when no saved layout was restored: the workspaces
 * of the default host's sessions when it has some, else one new workspace on
 * it. With no default host the store refuses the workspace and shows the
 * connect screen instead. `fresh` is a window main wants empty of anything
 * shared: it gets the new workspace without waiting on the host.
 */
export async function openWhenNothingRestored(t: Translator | undefined, fresh: boolean): Promise<void> {
  if (!fresh && await remoteSessionsWillPopulate()) return;
  // No splitTree on purpose: createWorkspace resolves it, and since #212 that
  // resolution is the SAME one every other entry point gets (the default layout
  // if one is marked, else the configured pane count/arrangement). Passing a
  // shape in is what let first launch, the sidebar `+` and the CLI disagree.
  if (useStore.getState().workspaces.length === 0) useStore.getState().createWorkspace(undefined, t);
}

/**
 * The connect screen was up and a host has just become the default: open what
 * the user was asking for, a terminal on it (or the sessions it already has).
 * The screen can be up over workspaces that hold no terminal, so the ones
 * already there do not answer the request; one opened while the host was being
 * asked does.
 */
export async function openOnFirstHost(): Promise<void> {
  const before = new Set(useStore.getState().workspaces.map((w) => w.id));
  if (await remoteSessionsWillPopulate()) return;
  const st = useStore.getState();
  if (st.workspaces.some((w) => !before.has(w.id))) return;
  const id = st.createWorkspace(undefined, makeT(st.language));
  if (id) st.selectWorkspace(id);
}
