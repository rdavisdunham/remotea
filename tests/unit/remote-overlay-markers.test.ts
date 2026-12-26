// @vitest-environment jsdom
// The offline overlay's machine-readable markers (`data-state`, `data-host-id`),
// and the `--smoke` probe that reads them out of the page (src/main/smoke.ts).
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useStore } from '../../src/renderer/store';
import { useRemoteHosts } from '../../src/renderer/remote-sessions/status';
import RemoteOverlay from '../../src/renderer/components/Terminal/RemoteOverlay';
import { SMOKE_PROBE_SCRIPT, judgeSmoke, type RendererProbe } from '../../src/main/smoke';
import type { HostConnState } from '../../src/shared/remote-hosts-types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let pane: HTMLDivElement;
let root: Root;
const setStatus = (state: HostConnState) => act(async () => useRemoteHosts.setState({ status: { k7: { hostId: 'k7', state, attempt: 1 } } }));
const overlay = () => pane.querySelector('.remote-overlay');
// Indirect eval, as Electron's executeJavaScript runs it: in the page's global scope.
const runProbe = () => (0, eval)(SMOKE_PROBE_SCRIPT) as RendererProbe;

beforeEach(async () => {
  useStore.setState({ language: 'en' });
  useRemoteHosts.setState({ loaded: true, hosts: { k7: { id: 'k7', name: 'k7', url: 'ws://127.0.0.1:1', enabled: true, hasToken: true } }, status: {} });
  pane = document.createElement('div');
  pane.setAttribute('data-pane-id', 'pane-9');
  document.body.appendChild(pane);
  root = createRoot(pane);
  await act(async () => root.render(createElement(RemoteOverlay, { hostId: 'k7' })));
});
afterEach(async () => {
  await act(async () => root.unmount());
  pane.remove();
  delete (window as { remotea?: unknown }).remotea;
});

describe('offline overlay markers', () => {
  it.each(['connecting', 'reconnecting', 'suspended', 'auth-failed', 'wrong-server', 'incompatible', 'disabled'] as const)(
    'carries the state and the host id while the host is %s',
    async (state) => {
      await setStatus(state);
      expect(overlay()?.getAttribute('data-state')).toBe(state);
      expect(overlay()?.getAttribute('data-host-id')).toBe('k7');
    },
  );

  it('is absent when the host is ready', async () => {
    await setStatus('reconnecting');
    expect(overlay()).not.toBeNull();
    await setStatus('ready');
    expect(overlay()).toBeNull();
    expect(pane.querySelector('[data-state]')).toBeNull();
  });

  it('marks a host that is no longer saved', async () => {
    await act(async () => useRemoteHosts.setState({ hosts: {} }));
    expect(overlay()?.getAttribute('data-state')).toBe('missing');
    expect(overlay()?.getAttribute('data-host-id')).toBe('k7');
  });
});

describe('the smoke probe, run in the page', () => {
  /** What xterm's open() leaves beside the banner: its own `.xterm` element in the container. */
  const mountTerminal = () => {
    const container = document.createElement('div');
    container.className = 'terminal-pane__container';
    container.appendChild(Object.assign(document.createElement('div'), { className: 'terminal xterm' }));
    pane.appendChild(container);
  };

  it('reports the pane, host and state the overlay shows, and that no terminal is mounted beside it', async () => {
    (window as { remotea?: unknown }).remotea = { remoteHosts: { list: () => Promise.resolve([]) }, system: { sandboxed: true } };
    await setStatus('reconnecting');
    const probe = runProbe();
    expect(probe).toEqual({ bridge: true, sandboxed: true, connectScreen: false, panes: 1, overlays: [{ paneId: 'pane-9', hostId: 'k7', state: 'reconnecting', terminal: false }] });
    // The banner alone is not a pass, even with a create at the host.
    expect(judgeSmoke({ failure: null, probe, hostId: 'k7', creates: ['surf-1'] })).toMatchObject({ kind: 'wait', missing: 'no-terminal-mounted' });
  });

  it('reports the terminal mounted beside the overlay, which the smoke check passes on once the create is at the host', async () => {
    (window as { remotea?: unknown }).remotea = { remoteHosts: { list: () => Promise.resolve([]) }, system: { sandboxed: true } };
    mountTerminal();
    await setStatus('reconnecting');
    const probe = runProbe();
    expect(probe.overlays).toEqual([{ paneId: 'pane-9', hostId: 'k7', state: 'reconnecting', terminal: true }]);
    expect(judgeSmoke({ failure: null, probe, hostId: 'k7', creates: [] })).toMatchObject({ kind: 'wait', missing: 'no-terminal-create' });
    expect(judgeSmoke({ failure: null, probe, hostId: 'k7', creates: ['surf-1'] })).toEqual({ kind: 'pass', paneId: 'pane-9', state: 'reconnecting', creates: ['surf-1'] });
  });

  it('does not count a terminal in another pane', async () => {
    (window as { remotea?: unknown }).remotea = { remoteHosts: { list: () => Promise.resolve([]) }, system: { sandboxed: true } };
    const other = document.createElement('div');
    other.setAttribute('data-pane-id', 'pane-10');
    other.appendChild(Object.assign(document.createElement('div'), { className: 'terminal xterm' }));
    document.body.appendChild(other);
    await setStatus('reconnecting');
    expect(runProbe().overlays).toEqual([{ paneId: 'pane-9', hostId: 'k7', state: 'reconnecting', terminal: false }]);
    other.remove();
  });

  it('reports no overlay once the host is ready, and a missing preload API', async () => {
    await setStatus('ready');
    const probe = runProbe();
    expect(probe.overlays).toEqual([]);
    expect(probe.bridge).toBe(false);
    expect(judgeSmoke({ failure: null, probe, hostId: 'k7', creates: [] })).toMatchObject({ kind: 'fail', reason: 'preload-api-missing' });
  });
});
