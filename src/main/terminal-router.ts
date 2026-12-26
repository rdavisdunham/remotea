import { remoteDirectoryIssue } from '../shared/execution-location';
/**
 * Every terminal operation in main goes through here. A terminal opens on a
 * remote host only: create() takes a `remote:<host>` shell and hands it to
 * that host's RemoteHostClient, and refuses anything else. Every other method
 * goes to the host that owns the surface, and does nothing for a surface no
 * host owns.
 *
 *   - create() is async (a remote host may need to reconnect first);
 *   - killAll() only DETACHES remote sessions: quitting the app must never
 *     end the work running on the server.
 */
import { v4 as uuidv4 } from 'uuid';
import type { SurfaceId } from '../shared/types';
import type { GroupId } from '../shared/remote-host-protocol';
import type { PtyExitInfo, RemoteSize, TerminalSnapshot } from '../shared/remote-hosts-types';
import { parseRemoteShellSpec, remoteShellSpec } from '../shared/remote-shell-spec';
import type { RemoteHosts } from './remote-hosts';

export interface RouterCreateOptions {
  shell: string;
  cwd: string;
  cols?: number;
  rows?: number;
  /** When provided, the terminal takes this id, so surface ids and terminal
   *  ids stay the same and a surface can be reattached. */
  surfaceId?: SurfaceId;
  /** Quick-launch profile commands, agent commands, restore's `claude --resume`.
   *  The host delivers them, so a caller must never type them a second time. */
  startupCommands?: string[];
  /** Workspace group and tab title for a remote session (phase 2 sync). */
  remote?: { groupId?: GroupId | null; group?: { name: string; color?: string }; title?: string };
}

export interface RouterCreateResult {
  id: SurfaceId;
  shell: string;
  /** The host's launch spec without the command. */
  launchShell: string;
  /** True when startup commands were given: the host owns their delivery. */
  startupCommandsConsumed: boolean;
  reused: boolean;
  /** Screen + scrollback to paint before live output (remote session that already existed). */
  snapshot?: TerminalSnapshot;
  /** The remote session cannot be opened here (closed elsewhere / hidden on this device). */
  unavailable?: PtyExitInfo;
  remote: true;
}

/** Only POSIX paths make sense on the server; a Windows path is this machine's, not the host's. */
function remoteCwd(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  return cwd.startsWith('/') || cwd === '~' || cwd.startsWith('~/') ? cwd : undefined;
}

export class TerminalRouter {
  constructor(readonly remote: RemoteHosts) {}

  isRemote(id: string): boolean {
    return this.remote.owns(id);
  }

  async create(options: RouterCreateOptions): Promise<RouterCreateResult> {
    const spec = parseRemoteShellSpec(options.shell);
    if (!spec) {
      if (options.shell?.startsWith('remote:')) throw new Error('Invalid remote host launch specification. Select a configured remote host.');
      // Nothing starts a process on this computer: not saved state, not the
      // CLI or the pipe, not a caller that forgot to name a host.
      const reason = options.shell ? `'${options.shell}' is a local shell` : 'no host was named';
      throw new Error(`remotea opens terminals on remote hosts only; ${reason}.`);
    }
    const directoryIssue = remoteDirectoryIssue(options.cwd);
    if (directoryIssue) throw new Error(directoryIssue);
    const client = this.remote.client(spec.hostId);
    if (!client) throw new Error(`Unknown remote host "${spec.hostId}". Add it in Settings → Remote hosts.`);
    const id = (options.surfaceId ?? `surf-${uuidv4()}`) as SurfaceId;
    const res = await client.create({
      id,
      cols: options.cols ?? 120,
      rows: options.rows ?? 32,
      spec: {
        cmd: spec.command,
        cwd: remoteCwd(options.cwd),
        startupCommands: options.startupCommands?.length ? options.startupCommands : undefined,
        groupId: options.remote?.groupId,
        group: options.remote?.group,
        title: options.remote?.title,
      },
    });
    return {
      id,
      shell: options.shell,
      // The host, not the command: a split of `remote:desk claude --resume x`
      // opens a shell on desk rather than resuming the same session twice.
      launchShell: remoteShellSpec(spec.hostId),
      startupCommandsConsumed: !!options.startupCommands?.length,
      reused: res.reused,
      snapshot: res.snapshot,
      unavailable: res.unavailable,
      remote: true,
    };
  }

  write(id: SurfaceId, data: string): void {
    this.remote.clientOwning(id)?.write(id, data);
  }

  resize(id: SurfaceId, cols: number, rows: number): void {
    this.remote.clientOwning(id)?.resize(id, cols, rows);
  }

  /** The user is looking at this terminal: take control of its size. */
  claim(id: SurfaceId): void {
    this.remote.clientOwning(id)?.claim(id);
  }

  /**
   * Close a terminal: ends the session on the server for every device
   * (queued if offline). `shellSpec` reaches a remote surface this app never
   * mounted (closed from the sidebar before it was ever shown).
   */
  kill(id: SurfaceId, shellSpec?: string): void {
    const c = this.remote.clientOwning(id);
    if (c) {
      c.kill(id);
      return;
    }
    const spec = parseRemoteShellSpec(shellSpec);
    const byHost = spec ? this.remote.client(spec.hostId) : undefined;
    if (spec) {
      if (!byHost) throw new Error(`Unknown remote host \"${spec.hostId}\". The session was not ended locally.`);
      byHost.kill(id);
      return;
    }
    if (shellSpec?.startsWith('remote:')) throw new Error('Invalid remote host launch specification. The session was not ended locally.');
  }

  /** A renderer lost its copy of a remote terminal (reload): send it the server's screen. */
  requestResync(id: SurfaceId): void {
    this.remote.clientOwning(id)?.resnapshot(id);
  }

  /** Stop streaming a remote terminal to this app but keep it running (window closed, hidden here). */
  release(id: SurfaceId): void {
    this.remote.clientOwning(id)?.release(id);
  }

  /** Quit / session end: detach (never kill) remote sessions. */
  killAll(): void {
    this.remote.detachAllNow();
  }

  has(id: SurfaceId): boolean {
    return !!this.remote.clientOwning(id)?.has(id);
  }

  onData(id: SurfaceId, cb: (data: string) => void): () => void {
    return this.remote.clientOwning(id)?.onData(id, cb) ?? (() => {});
  }

  onExit(id: SurfaceId, cb: (code: number, info: PtyExitInfo) => void): () => void {
    return this.remote.clientOwning(id)?.onExit(id, cb) ?? (() => {});
  }

  /** A remote terminal's size and who sets it. */
  onSize(id: SurfaceId, cb: (s: RemoteSize) => void): () => void {
    return this.remote.clientOwning(id)?.onSize(id, cb) ?? (() => {});
  }

  remoteSize(id: SurfaceId): RemoteSize | undefined {
    return this.remote.clientOwning(id)?.sizeOf(id);
  }

  onResync(id: SurfaceId, cb: (snap: TerminalSnapshot) => void): () => void {
    return this.remote.clientOwning(id)?.onResync(id, cb) ?? (() => {});
  }
}
