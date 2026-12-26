/**
 * What the pipe's create methods do in the renderer now that every terminal
 * opens on a remote host: a workspace asked for with no shell takes the
 * default host, and a tab kind the app does not have is refused instead of
 * becoming a tab nothing can draw.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initPipeBridge } from '../../src/renderer/pipe-bridge';
import { useStore } from '../../src/renderer/store';
import { DEFAULT_HOST_SPEC } from '../helpers/default-host';
import type { SplitNode, SurfaceRef, WorkspaceId } from '../../src/shared/types';

// Every terminal these tests add opens on the default host.
useStore.getState().setWorkspacePrefs({ defaultShell: DEFAULT_HOST_SPEC });

const leaf = (paneId: string, surfaces: SurfaceRef[]): SplitNode =>
  ({ type: 'leaf', paneId, surfaces, activeSurfaceIndex: 0 }) as SplitNode;

let bridge: Record<string, (...args: any[]) => any>;
let wsId: WorkspaceId;

const treeOf = () => useStore.getState().workspaces.find((w) => w.id === wsId)!.splitTree;

beforeEach(() => {
  (globalThis as any).window = {};
  initPipeBridge();
  bridge = (globalThis as any).window;
  useStore.setState({ workspaces: [], activeWorkspaceId: null });
  wsId = useStore.getState().createWorkspace({
    title: 'W',
    splitTree: leaf('pane-1', [{ id: 'surf-1', type: 'terminal', shell: 'remote:k7' } as SurfaceRef]),
  });
});

afterEach(() => {
  delete (globalThis as any).window;
});

describe('pipe create methods and the tab kind', () => {
  it('new-surface with a kind the app does not have fails and adds no tab', () => {
    const before = treeOf();
    expect(() => bridge.__remotea_createSurface({ type: 'browser', workspaceId: wsId })).toThrow(/Unknown surface type 'browser'/);
    expect(treeOf()).toBe(before);
  });

  it('split with a kind the app does not have fails and adds no pane', () => {
    const before = treeOf();
    expect(() => bridge.__remotea_splitPane({ type: 'browser', workspaceId: wsId })).toThrow(/Unknown surface type 'browser'/);
    expect(treeOf()).toBe(before);
  });

  it('layout grid and layout agents refuse it too', () => {
    const before = treeOf();
    expect(() => bridge.__remotea_layoutGrid({ count: 4, type: 'browser', workspaceId: wsId })).toThrow(/Unknown surface type 'browser'/);
    expect(() => bridge.__remotea_layoutAgents({ count: 2, type: 'browser', workspaceId: wsId })).toThrow(/Unknown surface type 'browser'/);
    expect(treeOf()).toBe(before);
  });

  it('a kind the app has, and no kind at all, still create a tab', () => {
    expect(bridge.__remotea_createSurface({ type: 'markdown', workspaceId: wsId })).toMatchObject({ paneId: 'pane-1' });
    expect(bridge.__remotea_createSurface({ workspaceId: wsId })).toMatchObject({ paneId: 'pane-1' });
    expect((treeOf() as SplitNode & { type: 'leaf' }).surfaces.map((s) => s.type)).toEqual(['terminal', 'markdown', 'terminal']);
  });
});

describe('pipe new-workspace', () => {
  it('names no shell for a POSIX folder, so its terminals open on the default host', async () => {
    const res = await bridge.__remotea_createWorkspace({ cwd: '/home/u/proj' });
    const ws = useStore.getState().workspaces.find((w) => w.id === res.workspaceId)!;
    expect(ws.shell).toBe('');
    expect(ws.cwd).toBe('/home/u/proj');
  });

  it('keeps a host the caller named', async () => {
    const res = await bridge.__remotea_createWorkspace({ cwd: '/home/u/proj', shell: 'remote:desk' });
    expect(useStore.getState().workspaces.find((w) => w.id === res.workspaceId)!.shell).toBe('remote:desk');
  });
});
