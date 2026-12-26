/**
 * remotea: connection status of every remote host, for the pane overlay, the
 * sidebar badge and Settings. Its own tiny store: it changes with the network,
 * not with the layout, and nothing about it is persisted.
 */
import { create } from 'zustand';
import type { EridaniAccountState, HostDTO, HostStatus, WantedDeviceDTO } from '../../shared/remote-hosts-types';
import { defaultHostSpec } from '../../shared/execution-location';
import { useStore } from '../store';
import { openOnFirstHost } from './startup';

interface RemoteHostsState {
  /** False until the first list() answer, so "unknown host" is not claimed too early. */
  loaded: boolean;
  /** A failed list is unknown configuration, not evidence that a saved host was removed. */
  loadError?: boolean;
  hosts: Record<string, Pick<HostDTO, 'id' | 'name' | 'url' | 'enabled' | 'hasToken' | 'authMode' | 'eridaniDeviceId' | 'tailscaleNodeId' | 'unencryptedAcknowledged'>>;
  status: Record<string, HostStatus>;
  eridani: EridaniAccountState | null;
  wanted: WantedDeviceDTO[];
}

export const useRemoteHosts = create<RemoteHostsState>(() => ({
  loaded: false,
  hosts: {},
  status: {},
  eridani: null,
  wanted: [],
}));

type Bridge = {
  list(): Promise<HostDTO[]>;
  onStatus(cb: (s: HostStatus) => void): () => void;
  reconnect(): void;
  eridaniGetState?(): Promise<EridaniAccountState>;
  onEridaniState?(cb: (s: EridaniAccountState) => void): () => void;
  wantedList?(): Promise<WantedDeviceDTO[]>;
  onWantedDevices?(cb: (w: WantedDeviceDTO[]) => void): () => void;
};

function bridge(): Bridge | null {
  return (globalThis as { window?: { remotea?: { remoteHosts?: Bridge } } }).window?.remotea?.remoteHosts ?? null;
}

let started = false;

/** Idempotent: subscribe to status pushes and load the host list once per window. */
export function startRemoteHostStatus(): void {
  const b = bridge();
  if (started || !b) return;
  started = true;
  b.onStatus((s) => {
    // A status for a host this window has not listed: main added it on its own
    // (an Eridani sign-in found it), so the list, and with it the default
    // host, is read again.
    const { loaded, hosts } = useRemoteHosts.getState();
    useRemoteHosts.setState((st) => ({ status: { ...st.status, [s.hostId]: s } }));
    if (loaded && !hosts[s.hostId]) void refreshRemoteHosts();
  });
  b.onEridaniState?.((eridani) => useRemoteHosts.setState({ eridani }));
  b.onWantedDevices?.((wanted) => useRemoteHosts.setState({ wanted }));
  void refreshRemoteHosts();
}

/**
 * New terminals open on the default host, so the default has to name a host
 * that exists. Hosts are saved in main and the default is a renderer
 * preference, so it is settled here, each time the host list is read: the
 * first host saved becomes the default, removing the default promotes another
 * host, and with no host left the default is empty. `hostIds` lists the hosts
 * in the order they are promoted. This also covers a host
 * main added on its own (one seeded for a test run, an approved Eridani
 * device) and a default stored before terminals were remote-only.
 *
 * A default that arrives while the connect screen is up is what the screen
 * was waiting for: it closes, and the terminal that was asked for opens.
 */
function keepDefaultHost(hostIds: readonly string[]): void {
  const { workspacePrefs, setWorkspacePrefs, connectScreenOpen, closeConnectScreen } = useStore.getState();
  const next = defaultHostSpec(workspacePrefs.defaultShell, hostIds);
  if (next === workspacePrefs.defaultShell) return;
  setWorkspacePrefs({ defaultShell: next });
  if (next && connectScreenOpen) {
    closeConnectScreen();
    void openOnFirstHost();
  }
}

export async function refreshRemoteHosts(): Promise<void> {
  const b = bridge();
  if (!b) return;
  try {
    const [list, eridani, wanted] = await Promise.all([
      b.list(),
      b.eridaniGetState ? b.eridaniGetState() : Promise.resolve(null),
      b.wantedList ? b.wantedList() : Promise.resolve([]),
    ]);
    const hosts: RemoteHostsState['hosts'] = {};
    const status: RemoteHostsState['status'] = {};
    for (const h of list) {
      hosts[h.id] = {
        id: h.id,
        name: h.name,
        url: h.url,
        enabled: h.enabled,
        hasToken: h.hasToken,
        authMode: h.authMode,
        eridaniDeviceId: h.eridaniDeviceId,
        tailscaleNodeId: h.tailscaleNodeId,
        unencryptedAcknowledged: h.unencryptedAcknowledged,
      };
      status[h.id] = h.status;
    }
    useRemoteHosts.setState({ loaded: true, loadError: false, hosts, status, eridani, wanted });
    // A host that is switched off has no connection to open a terminal on, so
    // it becomes the default only when no host is on.
    keepDefaultHost([...list.filter((h) => h.enabled), ...list.filter((h) => !h.enabled)].map((h) => h.id));
  } catch {
    useRemoteHosts.setState({ loaded: true, loadError: true });
  }
}

/**
 * Remote panes this device is only VIEWING: another device sets the terminal's
 * size (the last one focused or typed in), so the pane shows it at that size,
 * scaled down to fit (useTerminal's fit()), with a badge saying so.
 */
export interface RemoteView {
  cols: number;
  rows: number;
  ownerName?: string;
}

export const useRemoteViews = create<{ views: Record<string, RemoteView> }>(() => ({ views: {} }));

export function setRemoteView(surfaceId: string, view: RemoteView | null): void {
  useRemoteViews.setState((st) => {
    const cur = st.views[surfaceId];
    if (!view) {
      if (!cur) return st;
      const { [surfaceId]: _gone, ...rest } = st.views;
      return { views: rest };
    }
    if (cur && cur.cols === view.cols && cur.rows === view.rows && cur.ownerName === view.ownerName) return st;
    return { views: { ...st.views, [surfaceId]: view } };
  });
}

export function reconnectRemoteHosts(): void {
  bridge()?.reconnect();
}
