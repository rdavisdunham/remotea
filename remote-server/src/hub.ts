/**
 * The server's brain, independent of the transport: connections, live
 * sessions, and the registry, plus every operation a client can request.
 *
 * Every registry change is broadcast to EVERY connection, the originator
 * included. Clients apply these idempotently, so the echo is harmless and the
 * originator never needs a separate "your change landed" path.
 */
import { isTerminalInteraction } from '../../src/shared/remote-query-swallow';
import os from 'os';
import { randomUUID } from 'node:crypto';
import { GlassfaceTurns } from './glassface-turns';
import { fitReader, GlassfaceReader } from './glassface-reader';
import { codexPane, supportsQueue, type HostCodexResume } from './codex-pane-message';
import { GlassfaceInput, firstCodexProcess, foregroundAgent, promptIdentity, type GlassfaceTarget } from './glassface-input';
import {
  PROTO,
  agentResumeCommand,
  type AgentHandle,
  type ClientMsg,
  type DiagEvent,
  type DeviceId,
  type EridaniLinkSummary,
  type GroupId,
  type HookAgentStatus,
  type ServerFeature,
  type LostInfo,
  type ProbeStatus,
  type RemoteRepoItem,
  type RemoteSurfaceId,
  type ServerMsg,
  type SessionRecord,
  type WantedDeviceInfo,
} from '../../src/shared/remote-host-protocol';
import { ChatAttentionService } from './chat-attention';
import { Registry } from './registry';
import { TermSession, type ConnLike, type Timers } from './session';
import type { PtyLike, SpawnFn, SpawnRequest } from './pty-spawn';
import { DEFAULT_THEME, type ThemeColors } from './queries';
import { probeSession, resolveCodexResumeThread, type ProbeResult } from './agent-probe';
import type { FsRequest } from './remote-fs';
import { childrenIndex, paneForegroundPid } from './proc';
import { AgentStateTracker } from './agent-state';
import { TurnCapture, type PromptFields, type TurnFields } from './turn-capture';
import type { Tea } from './tea';
import type { ExitBody, SnapshotSurface, StatusBody } from '../../src/shared/eridani-link-protocol';

/**
 * Where the hub's agent events go upward (the Eridani link, via main.ts).
 * Every method is fire-and-forget: the hub never waits on Eridani.
 */
export interface HubEventSink {
  status(s: Omit<StatusBody, 't' | 'op_id' | 'digest' | 'entity'>): void;
  turn(t: TurnFields): void;
  /** A root prompt was submitted on a run-bound surface (sent live, before its turn). */
  prompt?(p: PromptFields): void;
  exit(e: Omit<ExitBody, 't' | 'op_id' | 'digest'>): void;
  /** A turn was captured for this conversation: its collector report is worth refreshing. */
  turnCaptured?(provider: 'claude' | 'codex', sessionId: string): void;
}

/** Hook fields that exist for the server alone: never relayed to apps (they can be 16k each). */
const SERVER_ONLY_PARAMS = ['lastAssistantMessage', 'lastAssistantTruncated', 'transcriptPath', 'turnId', 'backgroundTasks', 'permissionMode', 'toolUseId', 'answered', 'annotations', 'answerEcho', 'promptId', 'source'];

export interface HubConfig {
  /** Respawn a lost session's agent with its resume command (`claude --resume <id>`). */
  resumeAgents: boolean;
  scrollback: number;
  snapshotScrollback: number;
  ringBytes: number;
  defaultCols: number;
  defaultRows: number;
  /** The inactivity watchdog: a working agent session silent this many minutes reads `stalled`. 0 turns it off. */
  stallMinutes: number;
}

export const DEFAULT_HUB_CONFIG: HubConfig = {
  resumeAgents: true,
  scrollback: 5000,
  snapshotScrollback: 5000,
  ringBytes: 1024 * 1024,
  defaultCols: 120,
  defaultRows: 32,
  stallMinutes: 15,
};

/**
 * Whether Eridani keeps sessions of this agent. It files a session under the
 * provider's tool and knows Claude Code and Codex only: it refuses a status
 * that names another provider, and a whole reconcile snapshot that lists one.
 * So a session running any other agent is described to Eridani without it.
 */
function eridaniHolds(agent: AgentHandle | undefined): agent is AgentHandle {
  return agent?.provider === 'claude' || agent?.provider === 'codex';
}

/** The command that reopens an agent conversation, or null when the provider has none. */
export const resumeCommand: (agent: AgentHandle) => string | null = agentResumeCommand;

/** How stale the persisted lastActivityAt may get. */
const ACTIVITY_PERSIST_MS = 30_000;

export interface HubDeps {
  /** Enabled only on a host explicitly configured for the paired gateway. */
  glassfaceDeviceId?: string;
  glassfaceGroupId?: string;
  /** Explicit opt-in for a private primary host; unchanged on dedicated hosts. */
  glassfaceSharedGroups?: boolean;
  glassfaceForeground?: typeof foregroundAgent;
  glassfaceFirstCodexProcess?: typeof firstCodexProcess;
  registry: Registry;
  spawn: SpawnFn;
  bootId: string;
  serverId: string;
  hostname?: string;
  config?: Partial<HubConfig>;
  timers?: Timers;
  now?: () => number;
  log?: (msg: string) => void;
  /** Injectable for tests; defaults to reading /proc. */
  probe?: (pid: number, index: Map<number, number[]>) => ProbeResult;
  /** Resolve legacy native Codex IDs; injectable to keep tests off the user's Codex index. */
  resolveCodexThread?: (id: string) => string | null;
  /** Extra environment for every spawned session (the hook bridge's address and token). */
  sessionEnv?: (id: string) => Record<string, string>;
  /** Where app diagnostics go; absent = the server does not offer 'diag'. */
  diag?: (device: { id: string; name: string }, events: DiagEvent[]) => void;
  /** The explorer's file operations on a session's folder (remote-fs.ts); absent = no 'fs'. */
  fs?: (cwd: string | undefined, req: FsRequest) => Promise<unknown>;
  /** The agents' status hooks (hooks-install.ts); absent = the server does not offer 'hooks'. */
  hooks?: { status(): HookAgentStatus[]; install(): HookAgentStatus[] };
  /** Simple Connections PR 4: live summary of the server -> Eridani link. */
  eridaniSummary?: () => EridaniLinkSummary;
  /** Simple Connections PR 4: list/toggle git repositories as Eridani execution targets. */
  repos?: {
    list(): Promise<RemoteRepoItem[]>;
    toggle(repoPath: string, enabled: boolean): Promise<RemoteRepoItem[]>;
  };
  /** Upward agent events (status, turns, exits); absent = nobody listens. Settable later via setSink. */
  sink?: HubEventSink | null;
}

/** What the Eridani side plugs into the hub (dispatch.ts); every member optional. */
export interface HubEridaniHooks {
  /** An integration-owned transcript process; ordinary terminals keep the native spawner. */
  spawn?(rec: SessionRecord, req: SpawnRequest): PtyLike | undefined;
  /** Hand a managed conversation to its native terminal after stopping the managed controller. */
  takeover?(id: string): Promise<{ ok: boolean; error?: string }>;
  /** Extra environment for a session (a run's ERIDANI_* and token). Applied under the hook identity. */
  env?(id: string): Record<string, string> | undefined;
  /** The command that reopens a lost session, before the default `claude --resume <id>`. */
  resumeCommand?(rec: SessionRecord): string | null | undefined | { pending: string };
  /** A session's process ended (also during shutdown is NOT reported). */
  exited?(id: string, code: number): void;
  /** A hook event was relayed for a live session. */
  hook?(id: string, params: Record<string, unknown>): void;
  /** Extra snapshot fields for a surface (open question ids). */
  snapshot?(id: string): Partial<SnapshotSurface>;
  /** A root turn was captured (stage D: verification after turns). */
  turn?(t: TurnFields): void;
}

/** A process the PTY keeper kept across a server restart (pty-backend.ts), offered to the new boot. */
export interface AdoptedPty {
  id: string;
  pty: PtyLike;
  alive: boolean;
  exitCode: number | null;
  cols: number;
  rows: number;
  /** The bytes that rebuild its screen: the last checkpoint and the output after it. */
  replay: string;
}

export interface HubConn extends ConnLike {
  /** Set by hello. Messages before it are rejected. */
  device: { id: string; name: string } | null;
  /** What the app said it understands (hello.features); absent for older apps. */
  features?: ReadonlySet<string>;
  close(code: number, reason: string): void;
}

export class Hub {
  readonly conns = new Map<number, HubConn>();
  readonly sessions = new Map<string, TermSession>();
  /** Exited sessions being respawned in place right now (reopenExited). */
  private readonly reopening = new Set<string>();
  private readonly hostCodexResumes = new WeakMap<TermSession, HostCodexResume>();
  private readonly glassface = new GlassfaceInput();
  private readonly newGlassLaunch = new WeakMap<TermSession, { token: string; startupCommand?: string }>();
  private firstPrompt(rec: SessionRecord, session = this.sessions.get(rec.id)): string | undefined {
    const launch = session && this.newGlassLaunch.get(session);
    const maxRev = launch?.startupCommand ? 1 : 0;
    return launch && session?.pid && !session.rawInputSeen && session.inputRevision <= maxRev && this.glassMayTarget(rec) &&
      (this.deps.glassfaceFirstCodexProcess ?? firstCodexProcess)(session.pid, rec, launch.startupCommand) ? launch.token : undefined;
  }
  private readonly glassTurns = new GlassfaceTurns();
  private readonly glassReader = new GlassfaceReader();
  private theme: ThemeColors = DEFAULT_THEME;
  private shuttingDown = false;
  private readonly cfg: HubConfig;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  readonly agentState: AgentStateTracker;
  private lastInteractedSurface: string | null = null;
  private lastVisitBroadcastAt = 0;
  readonly chatAttention: ChatAttentionService;
  readonly turns: TurnCapture;
  private sink: HubEventSink | null;
  private tea: Tea | null = null;
  private eridani: HubEridaniHooks = {};
  /** The last `permission_mode` a hook reported, per surface (effective_permission_mode). */
  private readonly permissionMode = new Map<string, string>();
  /** Simple Connections: unapproved owner Tailscale nodes that recently tried to connect (expires after 10 min). */
  private readonly wanted = new Map<string, WantedDeviceInfo>();
  /** Status revisions: monotonic across restarts (seeded from the clock), so a spooled older one never wins. */
  private statusRev: number;

  constructor(private readonly deps: HubDeps) {
    this.cfg = { ...DEFAULT_HUB_CONFIG, ...deps.config };
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
    this.sink = deps.sink ?? null;
    this.statusRev = this.now();
    // Repair legacy native IDs before welcome/recovery snapshots reach apps.
    // Eridani owns its provider thread identities and recovery separately.
    for (const rec of this.registry.sessions()) this.repairCodexAgent(rec);
    this.chatAttention = new ChatAttentionService(this.registry, session => this.broadcast({ t: 'sessionUpdated', session }), this.now, this.log);
    this.chatAttention.tick();
    this.agentState = new AgentStateTracker({
      now: this.now,
      stallAfterMs: this.cfg.stallMinutes * 60_000,
      onChange: ({ surf, info }) => {
        const previous = this.registry.session(surf);
        const attention = previous?.chatAttention;
        if (previous) this.chatAttention.stateChanged(previous, info);
        const rec = this.registry.updateSession(surf, { agentState: info });
        if (!rec) return;
        this.broadcast({ t: 'meta', id: surf as RemoteSurfaceId, agentState: info });
        if (attention !== rec.chatAttention) this.broadcast({ t: 'sessionUpdated', session: rec });
        if (rec.agent && !eridaniHolds(rec.agent)) return;
        this.statusRev = Math.max(this.statusRev + 1, this.now());
        this.sink?.status({
          surf,
          incarnation: rec.incarnation ?? 0,
          revision: this.statusRev,
          ...(rec.eridani ? { run_id: rec.eridani.runId, generation: rec.eridani.generation } : {}),
          state: info.state,
          since: info.since,
          ...(info.reason ? { reason: info.reason } : {}),
          ...(info.trouble ? { trouble: info.trouble } : {}),
          ...(rec.eridani?.execution === 'managed' ? { execution: 'managed' as const, controller: rec.eridani.controller ?? 'eridani', paused: !!rec.eridani.paused, pause_reason: rec.eridani.attention?.kind ?? null, ...(rec.eridani.attention ? { attention: rec.eridani.attention } : {}) } : {}),
          ...(rec.agent ? { provider: rec.agent.provider, provider_session_id: rec.agent.sessionId } : {}),
          ...(this.permissionMode.has(surf) ? { effective_permission_mode: this.permissionMode.get(surf) } : {}),
        });
      },
    });
    this.turns = new TurnCapture({
      session: (id) => this.registry.session(id),
      update: (id, patch) => void this.registry.updateSession(id, patch),
      emit: (t) => {
        const rec = this.registry.session(t.surf);
        const session = this.sessions.get(t.surf);
        if (session && rec && this.glassReaderScope() && this.glassMayTarget(rec)) {
          this.glassTurns.capture(t, rec, session.inputRevision);
        }
        try { this.tea?.capture(t); } catch { this.log('Dani could not checkpoint captured context.'); }
        this.sink?.turn(t);
        this.eridani.turn?.(t);
      },
      prompt: (p) => this.sink?.prompt?.(p),
      binding: (id) => {
        const b = this.registry.session(id)?.eridani;
        return b ? { runId: b.runId, generation: b.generation, ...(b.acceptedInput ? { accepted: b.acceptedInput } : {}) } : null;
      },
      consumeAccepted: (id) => {
        const b = this.registry.session(id)?.eridani;
        if (!b?.acceptedInput) return;
        const { acceptedInput: _used, ...rest } = b;
        this.registry.updateSession(id, { eridani: rest });
      },
      now: this.now,
      log: (m) => this.log(m),
    });
  }

  setSink(sink: HubEventSink | null): void {
    this.sink = sink;
  }

  setTea(tea: Tea): void { this.tea = tea; }

  /** The inactivity watchdog's timer tick: a working session's terminal output counts as a sign of life. */
  watchAgents(): void {
    this.agentState.tick((surf) => this.sessions.get(surf as RemoteSurfaceId)?.lastActivityAt);
  }

  setEridani(hooks: HubEridaniHooks | null): void {
    this.eridani = hooks ?? {};
  }

  /** Every session the registry knows, for the Eridani reconcile snapshot. */
  snapshot(): SnapshotSurface[] {
    return this.registry.sessions().map((r) => ({
      surf: r.id,
      incarnation: r.incarnation ?? 0,
      state: r.state === 'live' && this.isLive(r.id) ? 'live' : r.state === 'exited' ? 'exited' : 'lost',
      agent_state: r.agentState?.state ?? null,
      since: r.agentState?.since ?? null,
      provider: eridaniHolds(r.agent) ? r.agent.provider : null,
      provider_session_id: eridaniHolds(r.agent) ? r.agent.sessionId : null,
      group: r.groupId ?? null,
      title: r.title ?? null,
      cwd: r.lastCwd ?? r.cwd,
      turn_seq: r.turnSeq ?? 0,
      run_id: r.eridani?.runId ?? null,
      generation: r.eridani?.generation ?? 0,
      ...(r.eridani ? {
        task_id: r.eridani.taskId,
        target: r.eridani.target,
        worktree: r.eridani.worktree,
        branch: r.eridani.branch,
        stop_requested: !!r.eridani.stopRequested,
        plan_revision: r.eridani.planRevision ?? r.eridani.verify?.planRevision ?? 0,
        ...(r.eridani.execution === 'managed' ? { execution: 'managed' as const, controller: r.eridani.controller ?? 'eridani', paused: !!r.eridani.paused, pause_reason: r.eridani.attention?.kind ?? null, ...(r.eridani.attention ? { attention: r.eridani.attention } : {}) } : {}),
      } : {}),
      ...this.eridani.snapshot?.(r.id),
    }));
  }

  private get registry(): Registry {
    return this.deps.registry;
  }

  // ── Connections ──────────────────────────────────────────────────────────

  connect(conn: HubConn): void {
    this.conns.set(conn.id, conn);
  }

  /** A dropped socket is a detach, never a kill: the processes keep running. */
  disconnect(conn: HubConn): void {
    this.conns.delete(conn.id);
    for (const s of this.sessions.values()) s.detach(conn.id);
  }

  broadcast(msg: ServerMsg): void {
    for (const c of this.conns.values()) if (c.device) c.sendJson(msg);
  }

  handle(conn: HubConn, msg: ClientMsg): void {
    if (msg.t === 'hello') return this.hello(conn, msg);
    if (!conn.device) {
      conn.sendJson({ t: 'error', code: 'no-hello', message: 'hello must be the first message' });
      conn.close(4002, 'no hello');
      return;
    }
    const device = conn.device.id;
    switch (msg.t) {
      case 'glassfaceRead':
        return void this.readForGlass(conn, msg);
      case 'glassfaceClose': {
        const rec = this.registry.session(msg.id);
        if (!this.shuttingDown && this.conns.get(conn.id) === conn && this.isGlassGateway(conn) && rec && this.glassMayTarget(rec) &&
            msg.bootId === this.deps.bootId && rec.groupId === msg.groupId && rec.incarnation === msg.incarnation) {
          return this.close(conn, msg.rid, msg.id);
        }
        conn.sendJson({ t: 'ack', rid: msg.rid, ok: false, error: 'terminal changed or unavailable' });
        return;
      }
      case 'glassfaceDaniRead': {
        const rec = this.registry.session(msg.id);
        const value = rec && this.daniTurn(conn, rec);
        const turn = value?.summary.id === msg.turn
          ? { ...value.summary, task: value.task, reply: value.reply, question: value.question } : null;
        conn.sendJson({ t: 'glassfaceDaniReadResult', rid: msg.rid, id: msg.id, turn });
        return;
      }
      case 'agentMessageTarget': {
        const candidate = this.messageTarget(conn, msg.id);
        const rec = candidate?.record;
        const provider = rec?.agent?.provider;
        const target = candidate && rec?.agent && (provider === 'codex' || provider === 'claude') &&
          this.canMessageBoundAgent(candidate) ? {bootId: this.deps.bootId, incarnation: rec.incarnation!,
            provider, conversation: rec.agent.sessionId, expectedPrompt: promptIdentity(rec, candidate.session.inputRevision)} : null;
        conn.sendJson({t: 'agentMessageTargetResult', rid: msg.rid, id: msg.id, target});
        return;
      }
      case 'agentMessage': {
        const authorized = () => !this.shuttingDown && this.conns.get(conn.id) === conn &&
          (this.isGlassGateway(conn) || (!this.wantsGlassRole(conn) && !!this.sessions.get(msg.id)?.hasSubscriber(conn.id)));
        const result = authorized()
          ? this.glassface.send(msg, this.deps.bootId, authorized, () => this.messageTarget(conn, msg.id),
              this.deps.glassfaceForeground ?? foregroundAgent, data => {
                this.noteSelection(msg.id, device);
                this.agentState.humanInput(msg.id, data);
              },
              (rec, revision, id) => {
                const value = this.daniTurn(conn, rec, revision);
                return value?.summary.id === id && value.summary.kind === 'question';
              }, device)
          : Promise.resolve('refused' as const);
        void result.then(status => {
          if (this.conns.get(conn.id) === conn) conn.sendJson({ t: 'agentMessageReceipt', rid: msg.rid,
            id: msg.id, operationId: msg.operationId, status,
            ...(status === 'queued' ? {providerMessageId: this.glassface.providerReceipt(msg.operationId)} : {}) });
        });
        return;
      }
      case 'tea':
        if (!this.tea) { conn.sendJson({ t: 'teaResult', rid: msg.rid, result: { ok: false, error: 'Dani is unavailable on this host.' } }); return; }
        void this.tea.request(msg.command, device).then(result => conn.sendJson({ t: 'teaResult', rid: msg.rid, result }));
        return;
      case 'open': return this.open(conn, msg);
      case 'detach':
        for (const id of msg.ids) this.sessions.get(id)?.detach(conn.id);
        return;
      case 'close': return this.close(conn, msg.rid, msg.id);
      case 'takeover': return void this.takeover(conn, msg);
      case 'sessionSelected': {
        const ok = this.noteSelection(msg.id, device);
        conn.sendJson({ t: 'ack', rid: msg.rid, ok, ...(ok ? {} : { error: 'unavailable' }) });
        return;
      }
      case 'chatAttention': {
        const result = this.chatAttention.apply(msg.id, device, msg);
        conn.sendJson({ t: 'ack', rid: msg.rid, ...result });
        return;
      }
      case 'resize': this.sessions.get(msg.id)?.resize(conn.id, msg.cols, msg.rows); return;
      case 'claim': this.sessions.get(msg.id)?.claim(conn.id); return;
      case 'deliver':
        if (!this.managedControl(msg.id)) this.sessions.get(msg.id)?.deliver(msg.commands);
        return;
      case 'probe': return this.probe(conn, msg);
      case 'groupUpsert': {
        const res = this.registry.upsertGroup(msg.group.id, msg.group, device);
        if (res?.changed) this.broadcast({ t: 'groupUpserted', group: res.group });
        conn.sendJson({ t: 'ack', rid: msg.rid, ok: !!res, error: res ? undefined : 'group closed' });
        return;
      }
      case 'groupClose': return this.groupClose(conn, msg.rid, msg.id);
      case 'sessionUpdate': return this.sessionUpdate(conn, msg);
      case 'hide':
      case 'unhide': return this.setHidden(conn, msg.rid, msg.id, msg.t === 'hide');
      case 'theme':
        this.theme = { fg: msg.fg, bg: msg.bg, cursor: msg.cursor };
        return;
      case 'ping':
        conn.sendJson({ t: 'pong', n: msg.n, serverAt: this.now() });
        return;
      case 'diag':
        this.deps.diag?.(conn.device, msg.events);
        return;
      case 'hooksInstall':
        return this.installHooks(conn, msg.rid);
      case 'reposList':
        return void this.handleReposList(conn, msg.rid);
      case 'repoToggle':
        return void this.handleRepoToggle(conn, msg.rid, msg.path, msg.enabled);
      case 'fs':
        return void this.fsOp(conn, msg);
    }
  }

  private wantsGlassRole(conn: HubConn): boolean {
    return conn.features?.has('glassfaceGateway') === true || conn.features?.has('glassfaceReader') === true;
  }

  private isGlassGateway(conn: HubConn): boolean {
    return !!this.deps.glassfaceDeviceId && conn.device?.id === this.deps.glassfaceDeviceId &&
      (!this.deps.glassfaceSharedGroups || conn.features?.has('glassfaceGateway') === true);
  }

  private isGlassReader(conn: HubConn): boolean {
    return !!this.deps.glassfaceDeviceId && conn.device?.id === this.deps.glassfaceDeviceId &&
      conn.features?.has('glassfaceReader') === true && this.glassReaderScope();
  }

  private glassReaderScope(): boolean {
    return !!this.deps.glassfaceGroupId || this.deps.glassfaceSharedGroups === true;
  }

  private glassMayTarget(rec: SessionRecord): boolean {
    const device = this.deps.glassfaceDeviceId;
    return !!device && !rec.eridani && !rec.hiddenBy.includes(device) && rec.state === 'live' &&
      rec.bootId === this.deps.bootId && (this.deps.glassfaceSharedGroups === true ||
        !this.deps.glassfaceGroupId || rec.groupId === this.deps.glassfaceGroupId);
  }

  private glassInputState(rec: SessionRecord): Pick<SessionRecord,'glassfaceWritable'|'glassfaceFirstPrompt'> {
    const s = this.sessions.get(rec.id);
    const first = s && !s.rawInputSeen && this.firstPrompt(rec, s);
    if (first) return { glassfaceWritable: true, glassfaceFirstPrompt: first };
    return { glassfaceWritable: this.glassWritable(rec) };
  }

  private boundTarget(rec: SessionRecord): GlassfaceTarget | null {
    const session = this.sessions.get(rec.id);
    if (!session?.pid || session.state !== 'live') return null;
    const pane = rec.agent?.provider === 'codex' && codexPane(session.pid, rec.agent.sessionId,
      session.rawInputSeen ? undefined : this.hostCodexResumes.get(session));
    const launch = this.newGlassLaunch.get(session);
    return {record: rec, session, firstPrompt: this.firstPrompt(rec, session),
      ...(launch?.startupCommand ? {firstPromptStartup: true} : {}),
      ...(pane && supportsQueue(pane) ? {nativeQueue: pane} : {})};
  }

  private messageTarget(conn: HubConn, id: string): GlassfaceTarget | null {
    const rec = this.registry.session(id);
    if (!conn.device || !rec || rec.state !== 'live' || rec.bootId !== this.deps.bootId || rec.eridani ||
        rec.hiddenBy.includes(conn.device.id)) return null;
    if (this.isGlassGateway(conn)) {
      if (!this.glassMayTarget(rec)) return null;
    } else if (this.wantsGlassRole(conn) || !this.sessions.get(id)?.hasSubscriber(conn.id)) return null;
    return this.boundTarget(rec);
  }

  private canMessageBoundAgent(target: GlassfaceTarget): boolean {
    const {record: rec, session} = target;
    return !!session.pid && (!rec.agentState || (rec.agentState.state === 'idle' && !rec.agentState.trouble)) &&
      !!rec.agent && (rec.agent.provider === 'claude' || rec.agent.provider === 'codex') &&
      (!!target.nativeQueue || (this.deps.glassfaceForeground ?? foregroundAgent)(session.pid, rec.agent.provider, rec.agent.sessionId));
  }

  private glassWritable(rec: SessionRecord): boolean {
    if (!this.glassMayTarget(rec)) return false;
    const target = this.boundTarget(rec);
    return !!target && this.canMessageBoundAgent(target);
  }

  private readerBinding(session: TermSession, rec: SessionRecord): {pid: number; file?: string} | null {
    const pid = session.pid;
    if (!pid) return null;
    const agent = rec.agent;
    if (!agent) return null;
    if ((this.deps.glassfaceForeground ?? foregroundAgent)(pid, agent.provider, agent.sessionId)) return {pid};
    // Reading a strongly identified foreground child cannot write to its shell.
    const child = paneForegroundPid(pid);
    if (child && foregroundAgent(child, agent.provider, agent.sessionId)) return {pid: child};
    if (agent.provider !== 'codex' || session.rawInputSeen) return null;
    const restored = this.hostCodexResumes.get(session);
    const pane = restored && codexPane(pid, agent.sessionId, restored);
    return pane?.resumeFile ? {pid: pane.pid, file: pane.resumeFile} : null;
  }

  private daniTurn(conn: HubConn, rec: SessionRecord, revision?: number) {
    const session = this.sessions.get(rec.id);
    if (!this.isGlassReader(conn) || this.shuttingDown ||
        this.conns.get(conn.id) !== conn || !this.glassMayTarget(rec) || !session?.pid || session.state !== 'live' ||
        rec.bootId !== this.deps.bootId || !rec.agent) return;
    const turn = this.glassTurns.current(rec, revision ?? session.inputRevision);
    if (turn && this.readerBinding(session, rec)) return turn;
  }

  private async readForGlass(conn: HubConn, msg: Extract<ClientMsg, { t: 'glassfaceRead' }>): Promise<void> {
    const session = this.sessions.get(msg.id);
    const matching = () => {
      const rec = this.registry.session(msg.id);
      if (!this.isGlassReader(conn) ||
        this.shuttingDown || this.conns.get(conn.id) !== conn || this.deps.bootId !== msg.bootId ||
        !session?.pid || session.state !== 'live' || this.sessions.get(msg.id) !== session ||
        !rec || rec.state !== 'live' || rec.bootId !== msg.bootId || !this.glassMayTarget(rec) ||
        rec.incarnation !== msg.incarnation ||
        !rec.agent || rec.agent.sessionId !== msg.conversation) return null;
      const owner = this.readerBinding(session, rec);
      return owner ? {rec, ...owner} : null;
    };
    const bound = matching();
    const group = bound?.rec.groupId;
    const reader = bound ? await this.glassReader.read(bound.pid, bound.rec, bound.file) : null;
    const after = reader && matching();
    conn.sendJson({ t: 'glassfaceReadResult', rid: msg.rid, id: msg.id, reader: reader && bound && after?.pid === bound.pid && after.file === bound.file && after.rec.groupId === group ? fitReader(reader, msg.maxBytes) : null });
  }

  private features(conn: HubConn): ServerFeature[] {
    const f: ServerFeature[] = ['rpc', 'chatAttention', 'sessionRecency', 'agentMessage'];
    if (this.isGlassGateway(conn)) {
      f.push('glassfaceClose');
      if (this.deps.glassfaceSharedGroups) f.push('glassfaceSharedGroups');
    }
    if (this.isGlassReader(conn)) f.push('glassfaceReader', 'glassfaceDani');
    if (this.deps.diag) f.push('diag');
    if (this.deps.hooks) f.push('hooks');
    if (this.deps.fs) f.push('fs');
    if (this.tea) f.push('tea');
    if (!this.isGlassGateway(conn) && this.deps.eridaniSummary) f.push('eridaniStatus');
    if (!this.isGlassGateway(conn) && this.deps.repos) f.push('repos');
    // This server may send `focus` (Eridani's terminal.focus) to apps whose hello listed it.
    f.push('focus');
    if (this.eridani.takeover) f.push('managedSessions');
    // This server uses the remotea names on its machine; apps warn about hosts that lack this.
    f.push('remoteaNames');
    return f;
  }

  private async takeover(conn: HubConn, msg: Extract<ClientMsg, { t: 'takeover' }>): Promise<void> {
    const rec = this.registry.session(msg.id);
    let result: { ok: boolean; error?: string };
    if (!this.eridani.takeover) result = { ok: false, error: 'Update this host to manage agent sessions.' };
    else if (!rec || rec.hiddenBy.includes(conn.device!.id) || rec.eridani?.execution !== 'managed') {
      result = { ok: false, error: 'This is not an accessible managed session.' };
    } else if (rec.eridani.controller === 'terminal') result = { ok: true };
    else {
      try { result = await this.eridani.takeover(msg.id); }
      catch (error) { result = { ok: false, error: (error as Error).message }; }
    }
    conn.sendJson({ t: 'ack', rid: msg.rid, ...result });
  }

  private hookStatus(): HookAgentStatus[] | undefined {
    try {
      return this.deps.hooks?.status();
    } catch (err) {
      this.log(`hooks status: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * A remote pane's explorer: run the operation in that session's folder —
   * where its process is now (the /proc probe), else where it started. Only for
   * a session this device may see.
   */
  private async fsOp(conn: HubConn, msg: Extract<ClientMsg, { t: 'fs' }>): Promise<void> {
    const rec = this.registry.session(msg.id);
    let result: unknown;
    if (!this.deps.fs) result = { error: 'This server has no file access for remote panes', code: 'read_failed' };
    else if (!rec || rec.hiddenBy.includes(conn.device!.id) || !this.isLive(msg.id)) result = { error: 'No working directory reported for this pane', code: 'no_root' };
    else {
      try {
        result = await this.deps.fs(rec.lastCwd ?? rec.cwd, msg);
      } catch (err) {
        result = { error: (err as Error).message, code: 'read_failed' };
      }
    }
    conn.sendJson({ t: 'fsResult', rid: msg.rid, result });
  }

  /** The user asked, in an app, for the agents' status hooks: install, and tell every device. */
  private installHooks(conn: HubConn, rid: number): void {
    if (!this.deps.hooks) {
      conn.sendJson({ t: 'ack', rid, ok: false, error: 'this server cannot install hooks' });
      return;
    }
    try {
      const hooks = this.deps.hooks.install();
      this.log(`agent hooks installed at the request of ${conn.device?.name}`);
      this.broadcast({ t: 'hooksStatus', hooks });
      conn.sendJson({ t: 'ack', rid, ok: true });
    } catch (err) {
      conn.sendJson({ t: 'ack', rid, ok: false, error: (err as Error).message });
    }
  }

  /**
   * An agent in session `id` reported status through the hook bridge: relay it
   * to every app showing that session, and keep it for apps that attach later.
   * Returns false when there is no such live session.
   */
  relayRpc(id: string, method: string, params: Record<string, unknown>): boolean {
    const session = this.sessions.get(id);
    if (!session || session.state !== 'live') return false;
    let relayed = params;
    if (method === 'hook.event' && SERVER_ONLY_PARAMS.some((k) => k in params)) {
      relayed = { ...params };
      for (const k of SERVER_ONLY_PARAMS) delete relayed[k];
    }
    session.relayRpc(method, relayed);
    // A hook's session id is the agent's own word for which conversation this
    // is — better than the /proc probe's inference, and it arrives at once.
    if (method === 'hook.event' && typeof params.sessionId === 'string' && params.event !== 'SessionEnd') {
      const provider = params.provider === 'codex' ? 'codex' : params.provider === 'agy' ? 'agy' : params.provider ? null : 'claude';
      if (provider) this.noteAgent(id, { provider, sessionId: params.sessionId, seenAt: this.now() });
    }
    if (method === 'hook.event' && typeof params.permissionMode === 'string' && /^[A-Za-z]{1,32}$/.test(params.permissionMode)) {
      this.permissionMode.set(id, params.permissionMode);
    }
    this.agentState.rpc(id, method, params);
    if (method === 'hook.event') {
      if (params.event === 'UserPromptSubmit' && typeof params.prompt === 'string' && !params.agentId && !/^\s*<agent-message from=/.test(params.prompt)) {
        const rec = this.registry.session(id);
        if (rec?.agent) {
          try { this.tea?.observe(id, `${rec.agent.provider}:${rec.agent.sessionId}`, params.prompt, '', this.now()); }
          catch { this.log('Dani could not checkpoint captured context.'); }
        }
      }
      const captured = this.turns.hook(id, params);
      if (captured) this.sink?.turnCaptured?.(captured.provider, captured.sessionId);
      this.eridani.hook?.(id, params);
    }
    return true;
  }

  private hello(conn: HubConn, msg: Extract<ClientMsg, { t: 'hello' }>): void {
    if (msg.proto !== PROTO) {
      conn.sendJson({ t: 'error', code: 'incompatible', message: `server speaks protocol ${PROTO}, client ${msg.proto}` });
      conn.close(4003, 'incompatible protocol');
      return;
    }
    conn.device = { id: msg.device.id, name: msg.device.name };
    conn.features = new Set(msg.features ?? []);
    this.registry.touchDevice(msg.device.id, msg.device.name);
    conn.sendJson({
      t: 'welcome',
      proto: PROTO,
      serverId: this.deps.serverId,
      bootId: this.deps.bootId,
      epoch: this.registry.epoch,
      hostname: this.deps.hostname ?? os.hostname(),
      you: msg.device.id,
      groups: this.registry.groups(),
      sessions: this.isGlassGateway(conn)
        ? this.registry.sessions().filter(r => !r.hiddenBy.includes(msg.device.id)).map(r => ({ ...r, glassfaceInputRevision: this.sessions.get(r.id)?.inputRevision ?? 0,
          ...this.glassInputState(r), glassfaceDaniTurn: this.daniTurn(conn, r)?.summary }))
        : this.registry.sessions(),
      features: this.features(conn),
      hooks: this.hookStatus(),
      ...(!this.isGlassGateway(conn) && this.deps.eridaniSummary ? { eridani: this.deps.eridaniSummary() } : {}),
    });
    if (this.tea) conn.sendJson({ t: 'teaChanged', state: this.tea.state() });
    if (!this.isGlassGateway(conn)) {
      const list = this.wantedDevices();
      if (list.length) conn.sendJson({ t: 'wantedDevices', devices: list });
    }
    this.log(`hello from ${msg.device.name} (${msg.device.id}) ${msg.app.name} ${msg.app.version}`);
  }

  /** Current non-expired unapproved owner Tailscale nodes. */
  wantedDevices(): WantedDeviceInfo[] {
    const cutoff = this.now() - 10 * 60_000;
    for (const [id, item] of this.wanted) {
      if (item.lastSeenAt < cutoff) this.wanted.delete(id);
    }
    return [...this.wanted.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  /** Record a refused owner Tailscale node and notify connected desktop apps. */
  reportWanted(peer: { tailscaleNodeId: string; name: string; tailscaleDnsName?: string }): void {
    this.wanted.set(peer.tailscaleNodeId, {
      tailscaleNodeId: peer.tailscaleNodeId,
      name: peer.name,
      ...(peer.tailscaleDnsName ? { tailscaleDnsName: peer.tailscaleDnsName } : {}),
      lastSeenAt: this.now(),
    });
    this.broadcastWanted();
  }

  /** Drop any wanted entries whose node IDs are now on the approved device list. */
  syncWanted(allowedNodeIds: ReadonlySet<string>): void {
    let changed = false;
    for (const id of [...this.wanted.keys()]) {
      if (allowedNodeIds.has(id)) {
        this.wanted.delete(id);
        changed = true;
      }
    }
    if (changed) this.broadcastWanted();
  }

  private broadcastWanted(): void {
    const msg: ServerMsg = { t: 'wantedDevices', devices: this.wantedDevices() };
    for (const conn of this.conns.values()) {
      if (!conn.device || this.isGlassGateway(conn)) continue;
      conn.sendJson(msg);
    }
  }

  /** Push an updated server -> Eridani link summary to connected non-Glassface apps. */
  broadcastEridaniStatus(eridani: EridaniLinkSummary): void {
    const msg: ServerMsg = { t: 'eridaniStatus', eridani };
    for (const conn of this.conns.values()) {
      if (!conn.device || this.isGlassGateway(conn)) continue;
      conn.sendJson(msg);
    }
  }

  private async handleReposList(conn: HubConn, rid: number): Promise<void> {
    if (this.isGlassGateway(conn)) {
      conn.sendJson({ t: 'reposResult', rid, ok: false, error: 'not permitted' });
      return;
    }
    if (!this.deps.repos) {
      conn.sendJson({ t: 'reposResult', rid, ok: false, error: 'repository picker not available on this server' });
      return;
    }
    try {
      const repos = await this.deps.repos.list();
      conn.sendJson({ t: 'reposResult', rid, ok: true, repos });
    } catch (err) {
      conn.sendJson({ t: 'reposResult', rid, ok: false, error: (err as Error).message });
    }
  }

  private async handleRepoToggle(conn: HubConn, rid: number, repoPath: string, enabled: boolean): Promise<void> {
    if (this.isGlassGateway(conn)) {
      conn.sendJson({ t: 'reposResult', rid, ok: false, error: 'not permitted' });
      return;
    }
    if (!this.deps.repos) {
      conn.sendJson({ t: 'reposResult', rid, ok: false, error: 'repository picker not available on this server' });
      return;
    }
    try {
      const repos = await this.deps.repos.toggle(repoPath, enabled);
      conn.sendJson({ t: 'reposResult', rid, ok: true, repos });
    } catch (err) {
      conn.sendJson({ t: 'reposResult', rid, ok: false, error: (err as Error).message });
    }
  }

  // ── Sessions ─────────────────────────────────────────────────────────────

  private open(conn: HubConn, msg: Extract<ClientMsg, { t: 'open' }>): void {
    const device = conn.device!.id;
    const tomb = this.registry.sessionTombstone(msg.id);
    if (tomb) {
      conn.sendJson({ t: 'openError', rid: msg.rid, id: msg.id, code: 'closed', by: tomb.by, message: `closed on ${this.registry.deviceName(tomb.by)}` });
      return;
    }
    const rec = this.registry.session(msg.id);
    if (rec?.hiddenBy.includes(device)) {
      conn.sendJson({ t: 'openError', rid: msg.rid, id: msg.id, code: 'hidden', message: 'hidden on this device' });
      return;
    }
    const attach = { rid: msg.rid, cols: msg.cols, rows: msg.rows, sinceSeq: msg.sinceSeq, bootId: msg.bootId, claimSize: msg.claimSize };

    const live = this.sessions.get(msg.id);
    if (live) {
      live.attach(conn, { ...attach, created: false });
      return;
    }

    if (rec && rec.state === 'exited') {
      // Exited in a previous boot: nothing to run, but the tab still needs a terminal to show.
      const dead = this.makeSession(rec, null, msg.cols, msg.rows);
      dead.exitCode = rec.exitCode;
      dead.attach(conn, { ...attach, created: false });
      return;
    }

    if (rec && !msg.create) {
      // live-without-process cannot happen within a boot; both mean "lost".
      conn.sendJson({ t: 'openError', rid: msg.rid, id: msg.id, code: 'lost', last: this.registry.lostInfo(msg.id), message: 'session was lost when the server restarted' });
      return;
    }
    if (!rec && !msg.create) {
      conn.sendJson({ t: 'openError', rid: msg.rid, id: msg.id, code: 'lost', message: 'unknown session' });
      return;
    }

    if (rec && this.cfg.resumeAgents && !this.repairCodexAgent(rec)) {
      conn.sendJson({ t: 'openError', rid: msg.rid, id: msg.id, code: 'spawn-failed', message: 'The saved Codex ID belongs to an internal review or subagent thread, but its parent conversation could not be verified. Open the parent conversation manually with codex resume.' });
      return;
    }

    // Create — brand new, or respawning a lost one in place.
    const spec = msg.create!;
    const wasLost = !!rec;
    const { groupId, created: newGroup } = this.registry.resolveGroup(spec.groupId ?? rec?.groupId ?? null, spec.group, device);
    if (newGroup) this.broadcast({ t: 'groupUpserted', group: newGroup });
    // A respawn keeps what the server knew about the session (where it was,
    // what it ran); the client's spec only fills gaps.
    const record: SessionRecord = {
      id: msg.id,
      groupId,
      title: rec?.titleUpdatedAt !== undefined ? rec.title : rec?.title ?? spec.title,
      titleUpdatedAt: rec?.titleUpdatedAt,
      cwd: rec ? rec.lastCwd ?? rec.cwd : spec.cwd ?? '~',
      lastCwd: undefined,
      cmd: rec ? rec.cmd : spec.cmd,
      createdBy: rec?.createdBy ?? device,
      createdAt: rec?.createdAt ?? this.now(),
      bootId: this.deps.bootId,
      state: 'live',
      agent: rec?.agent,
      hiddenBy: rec?.hiddenBy ?? [],
      // A respawn is a new process on the same surface: a new incarnation, the same turn numbering.
      incarnation: (rec?.incarnation ?? 0) + 1,
      lastInteractedAt: rec?.lastInteractedAt,
      chatAttention: rec?.chatAttention,
      chatReminder: rec?.chatReminder,
      turnSeq: rec?.turnSeq,
      turnCursor: rec?.turnCursor,
      eridani: rec?.eridani,
    };
    this.agentState.reset(msg.id);
    // Resuming the agent that was running beats re-running the original
    // command: a lost Claude session comes back as `claude --resume <id>`
    // (an Eridani run's keeps its model and permission mode: dispatch.ts).
    // `null` from the Eridani hook means "do not resume": the run is left
    // exited (above), never the original command (it would start the run over).
    const custom = wasLost && rec ? this.eridani.resumeCommand?.(rec) : undefined;
    if (typeof custom === 'object' && custom !== null) {
      // Readiness probes can still be running when the desktop reconnects. Keep the saved session lost
      // so boot recovery can resume it after verification; never turn a temporary wait into an exit.
      conn.sendJson({ t: 'openError', rid: msg.rid, id: msg.id, code: 'spawn-failed', message: custom.pending });
      return;
    }
    if (custom === null && this.reopening.has(msg.id)) {
      // run.reopen (reopenExited): the surface already exited and Eridani knows; it is put back as it was.
      conn.sendJson({ t: 'openError', rid: msg.rid, id: msg.id, code: 'spawn-failed', message: 'the run could not be resumed' });
      return;
    }
    if (wasLost && rec?.eridani && custom === null) {
      // D4 (stage F): a run that cannot be resumed stays exited. A bare shell
      // carrying the run binding would type Eridani's next input as a command.
      const done = this.exitLost(msg.id, 'the run could not be resumed') ?? rec;
      const dead = this.makeSession(done, null, msg.cols, msg.rows);
      dead.exitCode = done.exitCode;
      dead.attach(conn, { ...attach, created: false });
      return;
    }
    const resume = custom !== undefined ? custom : wasLost && this.cfg.resumeAgents && rec?.agent ? resumeCommand(rec.agent) : null;
    // A surface can start a fresh process. Only the resumed conversation owns its saved insight.
    if (resume !== null && rec?.agent && rec.tea?.source === `${rec.agent.provider}:${rec.agent.sessionId}`) {
      record.tea = rec.tea;
      record.teaSourceVersion = rec.teaSourceVersion;
    }
    const spawnCmd = custom !== undefined ? custom ?? undefined : resume && record.cmd ? resume : record.cmd;
    // A direct resume command already starts the agent. Never type the
    // client's stale startup commands into that restored conversation.
    const startup = custom !== undefined ? undefined : resume ? (record.cmd ? undefined : [resume]) : spec.startupCommands;
    let session: TermSession;
    try {
      session = this.makeSession(record, this.deps.spawn, msg.cols, msg.rows, startup, spawnCmd, wasLost ? undefined : spec.env);
    } catch (err) {
      conn.sendJson({ t: 'openError', rid: msg.rid, id: msg.id, code: 'spawn-failed', message: err instanceof Error ? err.message : String(err) });
      return;
    }
    if (wasLost && resume && !record.eridani && record.agent?.provider === 'codex' && custom === undefined &&
        resume === resumeCommand(record.agent)) {
      this.hostCodexResumes.set(session, {thread: record.agent.sessionId});
    }
    const startupLaunch = !record.cmd && spec.startupCommands?.length === 1 ? spec.startupCommands[0] : undefined;
    if (!wasLost && this.isGlassGateway(conn) && conn.features?.has('glassfaceGateway') === true && !spec.env &&
        ((record.cmd && !spec.startupCommands?.length) || !!startupLaunch) &&
        record.createdBy === this.deps.glassfaceDeviceId) {
      this.newGlassLaunch.set(session, { token: 'new-codex-' + randomUUID(), startupCommand: startupLaunch });
    }
    this.registry.addSession(record);
    this.broadcast({ t: wasLost ? 'sessionUpdated' : 'sessionAdded', session: record });
    session.attach(conn, { ...attach, created: !wasLost, wasLost });
    this.log(`${wasLost ? 'respawned' : 'created'} ${msg.id} for ${conn.device!.name}`);
  }

  /**
   * The environment: the client's spec.env (a new session only; it is not
   * persisted, so a respawn does not see it), then the run's ERIDANI_* (from
   * dispatch), then the hook identity, which nothing can override.
   */
  private makeSession(rec: SessionRecord, spawn: SpawnFn | null, cols: number, rows: number, startupCommands?: string[], cmd = rec.cmd, specEnv?: Record<string, string>, adopt?: AdoptedPty): TermSession {
    // An adopted process already has its environment; the Eridani env hook consumes one-launch values, so it is not asked.
    const env = adopt ? {} : { ...specEnv, ...this.eridani.env?.(rec.id), ...this.deps.sessionEnv?.(rec.id) };
    const session = new TermSession({
      id: rec.id,
      bootId: this.deps.bootId,
      cols,
      rows,
      scrollback: this.cfg.scrollback,
      snapshotScrollback: this.cfg.snapshotScrollback,
      ringBytes: this.cfg.ringBytes,
      spawn: spawn ? (req) => {
        const managed = this.eridani.spawn?.(rec, req);
        if (managed) return managed;
        if (rec.eridani?.execution === 'managed' && rec.eridani.controller !== 'terminal') {
          throw new Error('Managed session recovery is not ready; the saved conversation is preserved.');
        }
        return spawn(req);
      } : null,
      spawnRequest: { cmd, cwd: rec.cwd, env: Object.keys(env).length ? env : undefined },
      startupCommands,
      theme: () => this.theme,
      timers: this.deps.timers,
      log: (m) => this.log(`${rec.id}: ${m}`),
      onExit: (code) => this.onSessionExit(rec.id, code),
      ...(adopt ? { adopt: { pty: adopt.pty, alive: adopt.alive, exitCode: adopt.exitCode ?? undefined, replay: adopt.replay } } : {}),
    });
    this.sessions.set(rec.id, session);
    return session;
  }

  /**
   * Eridani's `run.reopen` (dispatch.ts): respawn an EXITED session in place,
   * through the path boot recovery takes for a lost one. For the duration of
   * `open` the record is `lost` and its dead terminal is set aside, so the
   * open path asks the Eridani hook for the resume line, keeps the binding and
   * bumps the incarnation. Anything short of a new process puts the exited
   * record and its dead terminal back exactly as they were: never a bare shell
   * holding the run binding (D4), and no second `exit` for an incarnation
   * Eridani already saw end. Apps showing the dead terminal are attached to
   * the new process.
   */
  reopenExited(id: string, open: () => { ok: true } | { ok: false; message: string }): { ok: true } | { ok: false; message: string } {
    const rec = this.registry.session(id);
    if (!rec || rec.state !== 'exited' || this.isLive(id) || this.reopening.has(id)) return { ok: false, message: 'the session has not exited' };
    const dead = this.sessions.get(id);
    const viewers = dead?.attachments() ?? [];
    this.sessions.delete(id);
    this.registry.updateSession(id, { state: 'lost' });
    this.reopening.add(id);
    let res: { ok: true } | { ok: false; message: string };
    try {
      res = open();
    } catch (err) {
      res = { ok: false, message: err instanceof Error ? err.message : String(err) };
    } finally {
      this.reopening.delete(id);
    }
    const fresh = this.sessions.get(id);
    if (res.ok && fresh && fresh !== dead) {
      dead?.dispose();
      for (const v of viewers) fresh.attach(v.conn, { cols: v.cols, rows: v.rows, created: false, wasLost: true, claimSize: v.claimSize });
      return { ok: true };
    }
    if (fresh && fresh !== dead) {
      this.sessions.delete(id);
      fresh.kill();
      fresh.dispose();
    }
    if (dead) this.sessions.set(id, dead);
    if (this.registry.session(id)?.state === 'lost') this.registry.updateSession(id, { state: 'exited' });
    return res.ok ? { ok: false, message: 'the process did not start' } : res;
  }

  /**
   * End a lost session without a process: the record becomes `exited`
   * (code -1), apps see it, and Eridani gets an `exit` with the reason.
   */
  exitLost(id: string, reason: string): SessionRecord | undefined {
    const rec = this.registry.session(id);
    if (!rec || rec.state !== 'lost' || this.sessions.has(id)) return undefined;
    const exitedAt = this.now();
    const updated = this.registry.updateSession(id, { state: 'exited', exitCode: -1, exitedAt });
    if (!updated) return undefined;
    this.registry.saveNow();
    this.broadcast({ t: 'sessionUpdated', session: updated });
    this.agentState.exit(id, -1);
    this.sink?.exit({ surf: id, incarnation: updated.incarnation ?? 0, code: -1, exited_at: exitedAt, ...(updated.eridani ? { run_id: updated.eridani.runId, generation: updated.eridani.generation } : {}), reason: reason.slice(0, 300) });
    this.eridani.exited?.(id, -1);
    this.log(`${id}: ${reason}; left exited`);
    return updated;
  }

  private onSessionExit(id: RemoteSurfaceId, code: number): void {
    // A shutdown's hangups are not the program exiting on its own: the record
    // stays `live` with this boot's id, so the next boot reports it `lost`
    // and clients respawn (and resume) it.
    if (this.shuttingDown) return;
    const exitedAt = this.now();
    const updated = this.registry.updateSession(id, { state: 'exited', exitCode: code, exitedAt });
    if (updated) this.broadcast({ t: 'sessionUpdated', session: updated });
    this.agentState.exit(id, code);
    this.permissionMode.delete(id);
    if (updated) this.sink?.exit({ surf: id, incarnation: updated.incarnation ?? 0, code, exited_at: exitedAt, ...(updated.eridani ? { run_id: updated.eridani.runId, generation: updated.eridani.generation } : {}) });
    this.eridani.exited?.(id, code);
  }

  /**
   * Write to a live session's terminal on Eridani's behalf. Not a person's
   * input: it claims no size, and it never clears a question (C07).
   */
  inject(id: string, data: string): boolean {
    const s = this.sessions.get(id);
    if (!s || s.state !== 'live') return false;
    s.write(data);
    return true;
  }

  /** End a session's process tree (SIGHUP, SIGKILL after a grace) without closing the session. */
  killProcess(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s || s.state !== 'live') return false;
    s.kill();
    return true;
  }

  /**
   * Ask the apps to bring session `id`'s tab to the front (Eridani's
   * `terminal.focus`). Only apps whose hello listed `focus` are told (an
   * older app would drop the message), and not a device that hid the
   * session. Returns how many apps were sent it: 0 means nobody can show it.
   */
  focus(id: string, runId?: string, device?: string, highlight = false): number {
    const rec = this.registry.session(id);
    if (!rec) return 0;
    let sent = 0;
    for (const c of this.conns.values()) {
      if (!c.device || !c.features?.has('focus') || rec.hiddenBy.includes(c.device.id)) continue;
      if (device && c.device.id !== device) continue;
      c.sendJson({ t: 'focus', id: id as RemoteSurfaceId, ...(runId ? { runId } : {}), ...(highlight ? { highlight: true } : {}) });
      sent++;
    }
    this.log(`focus ${id}: sent to ${sent} app${sent === 1 ? '' : 's'}`);
    return sent;
  }

  /** Persist and announce a record change made outside a client request (dispatch.ts). */
  updateRecord(id: string, patch: Partial<SessionRecord>): SessionRecord | undefined {
    const updated = this.registry.updateSession(id, patch);
    if (updated) this.broadcast({ t: 'sessionUpdated', session: updated });
    return updated;
  }

  /** Close everywhere. Idempotent; a second close of the same id is acked without a broadcast. */
  private close(conn: HubConn, rid: number, id: RemoteSurfaceId): void {
    const device = conn.device!.id;
    const alreadyClosed = !!this.registry.sessionTombstone(id);
    this.killSession(id);
    this.registry.closeSession(id, device);
    if (!alreadyClosed) this.broadcast({ t: 'sessionClosed', id, by: device, reason: 'closed' });
    conn.sendJson({ t: 'ack', rid, ok: true });
  }

  private groupClose(conn: HubConn, rid: number, id: GroupId): void {
    const device = conn.device!.id;
    if (this.registry.groupTombstone(id)) {
      conn.sendJson({ t: 'ack', rid, ok: true });
      return;
    }
    const removed = this.registry.closeGroup(id, device);
    for (const sid of removed) this.killSession(sid);
    this.broadcast({ t: 'groupClosed', id, sessionIds: removed, by: device });
    conn.sendJson({ t: 'ack', rid, ok: true });
  }

  private killSession(id: string): void {
    const s = this.sessions.get(id);
    this.agentState.forget(id);
    if (!s) return;
    this.sessions.delete(id);
    s.kill();
    s.dispose();
  }

  private sessionUpdate(conn: HubConn, msg: Extract<ClientMsg, { t: 'sessionUpdate' }>): void {
    const device = conn.device!.id;
    const rec = this.registry.session(msg.id);
    if (!rec) {
      conn.sendJson({ t: 'ack', rid: msg.rid, ok: false, error: 'unknown session' });
      return;
    }
    const patch: Partial<SessionRecord> = {};
    if (msg.groupId !== undefined) {
      const { groupId, created } = this.registry.resolveGroup(msg.groupId, msg.group, device);
      if (created) this.broadcast({ t: 'groupUpserted', group: created });
      patch.groupId = groupId;
    }
    if (msg.title !== undefined) {
      patch.title = msg.title ?? undefined;
      patch.titleUpdatedAt = this.now();
    }
    const updated = this.registry.updateSession(msg.id, patch)!;
    this.broadcast({ t: 'sessionUpdated', session: updated });
    conn.sendJson({ t: 'ack', rid: msg.rid, ok: true });
  }

  private setHidden(conn: HubConn, rid: number, id: RemoteSurfaceId, hidden: boolean): void {
    const device = conn.device!.id;
    const updated = this.registry.setHidden(id, device, hidden);
    if (!updated) {
      conn.sendJson({ t: 'ack', rid, ok: false, error: 'unknown session' });
      return;
    }
    if (hidden) {
      // Stop streaming to every connection of the device that hid it.
      const s = this.sessions.get(id);
      if (s) for (const c of this.conns.values()) if (c.device?.id === device) s.detach(c.id);
    }
    this.broadcast({ t: 'sessionUpdated', session: updated });
    conn.sendJson({ t: 'ack', rid, ok: true });
  }

  private probe(conn: HubConn, msg: Extract<ClientMsg, { t: 'probe' }>): void {
    const status: Record<string, ProbeStatus> = {};
    const last: Record<string, LostInfo> = {};
    for (const id of msg.ids) {
      const rec = this.registry.session(id);
      if (rec) {
        status[id] = rec.state;
        if (rec.state === 'lost') last[id] = this.registry.lostInfo(id)!;
      } else {
        status[id] = this.registry.sessionTombstone(id) ? 'closed' : 'unknown';
      }
    }
    let groupStatus: Record<string, 'live' | 'closed' | 'unknown'> | undefined;
    if (msg.groups) {
      groupStatus = {};
      for (const g of msg.groups) {
        groupStatus[g] = this.registry.group(g) ? 'live' : this.registry.groupTombstone(g) ? 'closed' : 'unknown';
      }
    }
    conn.sendJson({ t: 'probed', rid: msg.rid, status, last, groupStatus });
  }

  /** Keep the latest human visit on the session record. Emit when the relative
   * order changes, and occasionally during sustained typing on the same pane. */
  private noteSelection(id: string, device: DeviceId): boolean {
    const rec = this.registry.session(id);
    if (!rec || rec.state !== 'live' || rec.hiddenBy.includes(device)) return false;
    const now = this.now();
    this.registry.updateSession(id, { lastInteractedAt: now });
    if (this.lastInteractedSurface !== id || now - this.lastVisitBroadcastAt >= 1000) {
      this.broadcast({ t: 'sessionUpdated', session: rec });
      this.lastInteractedSurface = id;
      this.lastVisitBroadcastAt = now;
    }
    return true;
  }

  handleInput(conn: HubConn, id: string, data: string): void {
    if (!conn.device || this.managedControl(id)) return;
    const s = this.sessions.get(id);
    if (s && s.hasSubscriber(conn.id)) {
      if (isTerminalInteraction(data)) this.noteSelection(id, conn.device.id);
      s.input(conn.id, data);
      this.agentState.humanInput(id, data);
    }
  }

  private managedControl(id: string): boolean {
    const binding = this.registry.session(id)?.eridani;
    return binding?.execution === 'managed' && binding.controller !== 'terminal';
  }

  // ── Periodic work ────────────────────────────────────────────────────────

  pumpLagging(): void {
    for (const s of this.sessions.values()) s.pumpLagging();
  }

  /** Refresh cwd / foreground command / agent identity from /proc and publish changes. */
  probeAgents(): void {
    const probe = this.deps.probe ?? ((pid, index) => probeSession(pid, { index }));
    let index: Map<number, number[]> | null = null;
    for (const s of this.sessions.values()) {
      const pid = s.pid;
      if (!pid) continue;
      index ??= this.deps.probe ? new Map() : childrenIndex();
      const res = probe(pid, index);
      const rec = this.registry.session(s.id);
      if (!rec) continue;
      // Activity is persisted coarsely: precise enough for "last active", cheap on disk.
      if (s.lastActivityAt - (rec.lastActivityAt ?? 0) >= ACTIVITY_PERSIST_MS) {
        this.registry.updateSession(s.id, { lastActivityAt: s.lastActivityAt });
      }
      const cwdChanged = !!res.cwd && res.cwd !== rec.lastCwd;
      let agentChanged = !!res.agent && res.agent.sessionId !== rec.agent?.sessionId;
      // The generic probe can guess by cwd/time when a restored TUI has no open
      // rollout. Its verified running resume takes precedence over that guess.
      const restored = this.hostCodexResumes.get(s);
      if (agentChanged && restored && !s.rawInputSeen && rec.agent?.sessionId === restored.thread &&
          codexPane(pid, restored.thread, restored)) agentChanged = false;
      if (!cwdChanged && !agentChanged) continue;
      this.registry.updateSession(s.id, {
        lastCwd: res.cwd ?? rec.lastCwd,
        agent: agentChanged ? res.agent : rec.agent,
      });
      this.broadcast({ t: 'meta', id: s.id as RemoteSurfaceId, cwd: res.cwd, fg: res.fg, agent: agentChanged ? res.agent : undefined });
    }
  }

  /** A session whose process is running here now. */
  isLive(id: string): boolean {
    return this.sessions.get(id)?.state === 'live';
  }

  private noteAgent(id: string, agent: AgentHandle): void {
    const rec = this.registry.session(id);
    if (!rec) return;
    if (!rec.eridani && agent.provider === 'codex') {
      const sessionId = (this.deps.resolveCodexThread ?? resolveCodexResumeThread)(agent.sessionId);
      if (!sessionId) return;
      agent = { ...agent, sessionId };
    }
    if (rec.agent?.sessionId === agent.sessionId && rec.agent.provider === agent.provider) return;
    this.registry.updateSession(id, { agent });
    this.broadcast({ t: 'meta', id: id as RemoteSurfaceId, agent });
  }

  /** False only for a known internal thread whose parent cannot be recovered. */
  private repairCodexAgent(rec: SessionRecord): boolean {
    if (rec.eridani || rec.agent?.provider !== 'codex') return true;
    const sessionId = (this.deps.resolveCodexThread ?? resolveCodexResumeThread)(rec.agent.sessionId);
    if (!sessionId) return false;
    if (sessionId !== rec.agent.sessionId) {
      this.registry.updateSession(rec.id, { agent: { ...rec.agent, sessionId } });
    }
    return true;
  }

  prune(): void {
    for (const id of this.registry.prune()) {
      this.killSession(id);
      this.broadcast({ t: 'sessionClosed', id, by: 'server', reason: 'closed' });
    }
  }

  /**
   * Boot, before any client connects: take over the processes the PTY keeper
   * kept (docs/remotea/upgrade.md). A session the registry still has (the
   * boot marked it lost) comes back `live` in this boot with the same
   * incarnation, binding and turn numbering; one that exited meanwhile is
   * recorded as exited with its code; one the registry closed or never had is
   * handed to `discard` (the keeper hangs it up). Returns what happened.
   */
  adopt(list: AdoptedPty[], discard: (id: string) => void): { adopted: string[]; exited: string[]; discarded: string[] } {
    const out = { adopted: [] as string[], exited: [] as string[], discarded: [] as string[] };
    for (const a of list) {
      const rec = this.registry.session(a.id);
      if (!rec || rec.state === 'exited' || this.sessions.has(a.id) || this.registry.sessionTombstone(a.id as RemoteSurfaceId)) {
        discard(a.id);
        out.discarded.push(a.id);
        continue;
      }
      const live = this.registry.updateSession(a.id, { state: 'live', bootId: this.deps.bootId })!;
      this.makeSession(live, null, a.cols > 0 ? a.cols : this.cfg.defaultCols, a.rows > 0 ? a.rows : this.cfg.defaultRows, undefined, live.cmd, undefined, a);
      if (a.alive) out.adopted.push(a.id);
      else {
        this.onSessionExit(a.id as RemoteSurfaceId, a.exitCode ?? -1);
        out.exited.push(a.id);
      }
    }
    if (list.length) this.registry.saveNow();
    return out;
  }

  /** Server shutdown: tell clients, persist, hand keeper-held processes over, hang up the rest. */
  async shutdown(): Promise<string[]> {
    this.shuttingDown = true;
    this.broadcast({ t: 'goingAway' });
    const kept: Promise<string | null>[] = [];
    for (const s of this.sessions.values()) {
      if (s.keepable) {
        kept.push(s.release().then((ok) => {
          if (!ok) s.kill();
          s.dispose();
          return ok ? s.id : null;
        }, () => {
          s.dispose();
          return null;
        }));
        continue;
      }
      s.kill();
      s.dispose();
    }
    this.sessions.clear();
    this.registry.saveNow();
    return (await Promise.all(kept)).filter((id): id is string => id !== null);
  }
}
