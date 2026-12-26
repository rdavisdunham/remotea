/**
 * Terminals open on remote hosts only, so a new terminal tab needs a host:
 * its own shell, else its workspace's, else the default (the rule every
 * reader of a tab's host uses, see remote-close.ts). A tab that resolves to
 * no host would be a pane that cannot start, so the store refuses to add it:
 * the actions that add terminals (a new workspace, a new tab, a split, a
 * layout) all ask here first.
 */
import type { SplitNode } from '../../shared/types';
import { parseRemoteShellSpec } from '../../shared/remote-shell-spec';
import { allSurfaceIds, forEachSurface } from './remote-close';

/** The default shell decides whether a tab with no shell of its own is remote. */
export function defaultShellOf(get: () => unknown): string | undefined {
  return (get() as { workspacePrefs?: { defaultShell?: string } }).workspacePrefs?.defaultShell;
}

/**
 * Whether `tree` holds a terminal tab that names no host and is not already
 * in a layout (`existing`: the ids of the tabs on screen). Tabs a host placed
 * here carry their host, and tabs that only moved are existing ones, so
 * neither is ever refused.
 */
export function addsTerminalWithoutHost(
  tree: SplitNode,
  workspaceShell: string | undefined,
  defaultShell: string | undefined,
  existing: () => ReadonlySet<string>,
): boolean {
  const unhosted: string[] = [];
  forEachSurface(tree, (s) => {
    if (s.type === 'terminal' && !parseRemoteShellSpec(s.shell || workspaceShell || defaultShell)) unhosted.push(s.id);
  });
  if (unhosted.length === 0) return false;
  const known = existing();
  return unhosted.some((id) => !known.has(id));
}

/** Every tab id in these layouts. */
export function surfaceIdsOf(trees: readonly SplitNode[]): Set<string> {
  const ids = new Set<string>();
  for (const tree of trees) for (const id of allSurfaceIds(tree)) ids.add(id);
  return ids;
}

/**
 * What a caller with no screen (the pipe) is told when the store refused its
 * terminal. With a default host set, only a shell on this computer is refused.
 */
export function terminalRefusedMessage(defaultShell: string | undefined): string {
  return defaultShell
    ? 'remotea opens terminals on remote hosts only. Name a host as remote:<host>, or name no shell to use the default host.'
    : 'No remote host is set up, so there is nowhere to open a terminal. Add a host in remotea (Settings > Hosts), then try again.';
}
