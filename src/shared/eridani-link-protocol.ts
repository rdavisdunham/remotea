/**
 * The Eridani link: remotea-server <-> Eridani, one outbound WebSocket that
 * the server dials (Eridani on Railway cannot reach a Tailscale-only box).
 *
 *   wss://…/api/v1/external/agents/link   subprotocol `eridani.v1`
 *   Authorization: Bearer <link bot key>    User-Agent: remotea-server/<version>
 *
 * Every frame is one JSON text message with an envelope:
 *
 *   { v: 1, id, conn_epoch, t, at, ...body }
 *
 * `id` is the TRANSPORT id: new for every send, including a resend after a
 * reconnect. Anything with an effect on the other side (an event Eridani
 * stores, a command remotea runs) also carries a stable `op_id` and a `digest`
 * of its semantic payload, which never change across reconnects (F06). The
 * receiver journals on `op_id`: a repeat with the same digest returns the
 * recorded outcome, a repeat with a different digest is rejected.
 *
 * `ack { acked_id, op_id?, ok, error?, retry?, outcome? }` answers one frame by
 * its transport id. Stage B: hello/welcome/bye, ack, and the upward events
 * session.report, turn, status, exit, sessions.snapshot. Stage C adds the
 * commands Eridani sends down (spawn, input, answer, stop, verify), their
 * `command.outcome`, the reconcile answer `runs.snapshot`, questions
 * (`question`, `question.resolved`), `verify.result`, and the correlated
 * `context.request` / `context.response` pair. The host assistant's read-only
 * `lookup.request` / `lookup.response` pair (runs, tasks, Needs you) has the
 * same ephemeral shape.
 *
 * Pure: no Node or DOM imports (the digest itself is computed by the server
 * with node:crypto over `canonicalJson(semanticPayload(frame))`).
 */

export const ERIDANI_PROTO = 1;
export const ERIDANI_SUBPROTOCOL = 'eridani.v1';

export const ERIDANI_LIMITS = Object.freeze({
  /** Eridani runs uvicorn with --ws-max-size 262144; stay well below it. */
  maxFrameBytes: 200_000,
  /** A turn's final response, in characters (decision 3: "the final response, up to 16k"). */
  turnTextChars: 16_000,
  /** The prompt that opened the turn, in characters (the hook helper's own cap). */
  promptChars: 4_000,
  /** Free text in status reasons and errors. */
  reasonChars: 300,
  /** Spool bounds (C14). Protected entries may exceed them up to `spoolHardFactor`. */
  spoolMaxEntries: 5_000,
  spoolMaxBytes: 32 * 1024 * 1024,
  spoolHardFactor: 2,
  /** Unacked frames on the wire at once. */
  inflightMax: 32,
  /** How long a command id is remembered (and older commands refused). */
  replayHorizonMs: 7 * 24 * 60 * 60 * 1000,
  /** A spawn prompt or an input text, in characters. */
  promptInChars: 32_000,
  /** context.response text printed to the agent, in characters. */
  contextChars: 16_000,
  /** One question's text. */
  questionTextChars: 4_000,
  /** The output tail of a verify run, in characters. */
  verifyTailChars: 4_000,
  /** `doctor` (S-Q1): at most this many warn/fail items, each summary and fix at most this many characters. */
  doctorItems: 40,
  doctorTextChars: 200,
  doctorIdChars: 120,
});

export const ERIDANI_TIMING = Object.freeze({
  /** WebSocket-level ping; any inbound frame or pong counts as life. */
  pingMs: 15_000,
  deadMs: 25_000,
  handshakeMs: 10_000,
  /** How long `remotea eridani connect` waits for welcome. */
  probeMs: 10_000,
  /** SessionStart waits this long for context.response; a later answer is dropped. */
  contextMs: 2_500,
  /** The host assistant waits this long for lookup.response; a later answer is dropped. */
  lookupMs: 15_000,
  /** Claude's AskUserQuestion hook timeout (claude-hooks.ts) and how long remotea holds before it. */
  questionHookTimeoutS: 600,
  questionHoldMs: 570_000,
});

// ── Ids and fences ─────────────────────────────────────────────────────────

/** Link capabilities a side may advertise in hello (remotea) or welcome (Eridani). */
export type LinkCap =
  | 'session.report'
  | 'session.report.parity'
  | 'turn'
  | 'status'
  | 'exit'
  | 'sessions.snapshot'
  | 'chunking'
  | 'journal'
  // Stage C.
  | 'question'
  | 'context'
  | 'spawn'
  | 'input'
  | 'answer'
  | 'stop'
  | 'verify'
  | 'runs.snapshot'
  | 'worktrees.report'
  // Stage D: the host verifies after each root turn on its own (`local:` attempt ids).
  | 'verify.auto'
  // Stage E: this host's collector is authoritative (reports carry parity: false). Informational.
  | 'collector.authoritative'
  // Stage F: every op frame carries its digest (Eridani may then require it), and
  // context.response's `scope` is honoured (D6: full text only for run-bound surfaces).
  | 'digest'
  | 'context.scope'
  // The host sends each root prompt as it is submitted (`prompt`), before the turn that answers it.
  | 'prompt'
  // The host takes `worktrees.scan`: a fresh worktrees.report and session.report on request (the judge's PR evidence).
  | 'worktrees.scan'
  // The host takes `terminal.focus`: bring the run's tab to the front in the connected desktop app(s).
  | 'terminal.focus'
  // The host takes `ci.status`: GitHub CI's view of a run's pull request (gh pr view/checks, failed-job log tails).
  | 'ci.status'
  // The host takes `run.changes`: the files and patch of a run's worktree against its base (the judge's evidence).
  | 'run.changes'
  // The host takes `pr.merge` and `pr.update_branch`: Eridani's Merge and Update branch buttons, done with its gh.
  | 'pr.merge' | 'pr.update_branch'
  // The host takes `spawn`'s `resume_session_id` (Restart run): a Claude spawn continues that conversation (`claude --resume`) when its
  // transcript exists for the worktree, else starts fresh; the outcome says which (`result.resumed`).
  | 'spawn.resume'
  | 'run.cleanup'
  | 'run.cleanup.handoff'
  | 'input.direct' | 'output.live'
  // The host reports `remotea doctor`'s summary: in hello (`doctor`), and as a `doctor` frame when it changes.
  // The frame goes only to an Eridani whose welcome advertised `doctor`.
  | 'doctor'
  // Hyperplan: `spawn` takes `role` and `mode` (read-only sessions beside the run's
  // writer), `runs.snapshot` entries may name one surface, and `verify` never
  // lands on a reviewer. Eridani refuses hyperplan / split-worker starts without it.
  | 'spawn.roles' | 'managed.sessions' | 'decisions.durable' | 'commands.durable' | 'role.options' | 'run.pause' | 'activity' | 'model_catalog' | 'input.model' | 'trouble.reported'
  // The host takes `run.reopen`: an exited run surface is resumed in place (`claude --resume`) as its next incarnation.
  | 'run.reopen'
  // The host takes `target.setup`: the guided target setup (`remotea eridani targets setup`) run for Eridani,
  // a proposal first, then the confirmed target tried in the sandbox and saved.
  | 'target.setup'
  // The host assistant asks read-only questions (`lookup.request`: runs, one run, tasks, Needs you).
  // remotea sends it only to an Eridani whose welcome advertised `lookup`.
  | 'lookup'
  // Simple Connections: receive Eridani's added Tailscale devices list and report refused owner nodes.
  | 'devices.sync'
  | 'device.wanted';

export const STAGE_B_CAPS: readonly LinkCap[] = Object.freeze([
  'session.report', 'session.report.parity', 'turn', 'status', 'exit', 'sessions.snapshot', 'chunking', 'journal',
]);

/** Stage C: everything in B, plus remote control. */
export const STAGE_C_CAPS: readonly LinkCap[] = Object.freeze([
  ...STAGE_B_CAPS, 'question', 'context', 'spawn', 'input', 'answer', 'stop', 'verify', 'runs.snapshot', 'worktrees.report',
]);

/** Stage D: everything in C, plus automatic verification after turns. */
export const STAGE_D_CAPS: readonly LinkCap[] = Object.freeze([...STAGE_C_CAPS, 'verify.auto']);

/** Stage E, advertised only while `eridani.json.collector` is `authoritative`. */
export const STAGE_E_AUTHORITATIVE_CAPS: readonly LinkCap[] = Object.freeze([...STAGE_D_CAPS, 'collector.authoritative']);

/** Stage F: everything in D, plus `digest`, `context.scope`, live `prompt` frames, `worktrees.scan`, `terminal.focus`, the `doctor` summary, `run.reopen` and `spawn.resume`. */
export const STAGE_F_CAPS: readonly LinkCap[] = Object.freeze([...STAGE_D_CAPS, 'digest', 'context.scope', 'prompt', 'worktrees.scan', 'terminal.focus', 'doctor', 'spawn.roles', 'run.cleanup', 'run.cleanup.handoff', 'ci.status', 'pr.merge', 'pr.update_branch', 'run.reopen',
  'spawn.resume',
  'run.changes',
  'target.setup',
  'lookup',
  'devices.sync',
  'device.wanted',
]);
export const STAGE_F_AUTHORITATIVE_CAPS: readonly LinkCap[] = Object.freeze([...STAGE_F_CAPS, 'collector.authoritative']);

/**
 * The shape of `harnesses` and `targets` in hello (S-S1). 1: every harness was
 * marked spawn-capable; 2: `spawn` means the launcher was probed through the
 * login shell and works on some target that enables it, `installed` and
 * `launch_error` say why not, and each target carries `enabled`, `launch` and
 * `verify_status`. Additions never lower it.
 */
export const ERIDANI_CAPS_VERSION = 2;

/**
 * Whether an installed launcher may run managed sessions (launcher-conformance.ts):
 *   verified     a conformance probe of this exact binary passed (`managed: true`)
 *   forced       admitted without a probe by REMOTEA_MANAGED_<HARNESS>_FORCE (`managed: true`)
 *   probing      the probe is running now; hello is sent again when it settles
 *   failed       the probe failed at `conformance_step`, `conformance_message` says why
 *   unverified   not probed yet (or the launcher did not answer `--version`)
 *   below_floor  older than the oldest version the adapter supports
 *   blocked      on REMOTEA_MANAGED_<HARNESS>_BLOCK
 *   unsupported  no managed runs here (not Linux, or no readable version)
 */
export type LaunchConformance = 'verified' | 'forced' | 'probing' | 'failed' | 'unverified' | 'below_floor' | 'blocked' | 'unsupported';

/** Additive: the conformance of a launcher (HarnessCaps: the best launcher of the harness; HelloLaunch: the target's own). */
export interface LaunchConformanceFields {
  conformance?: LaunchConformance;
  /** The version the conformance applies to (`--version`, as probed). */
  launcher_version?: string | null;
  /** `failed`: the probe step that failed (e.g. `approval_allow`). */
  conformance_step?: string;
  /** Why it failed or is not admitted, ≤ 300 characters; never provider output. */
  conformance_message?: string;
  /** ISO time the probe that decided it finished. */
  conformance_at?: string;
}

/** What one harness can do on this host (the capability matrix, C15). Advertise only what is verified. */
export interface HarnessCaps extends LaunchConformanceFields {
  /** Some launcher of this harness is admitted for managed runs (`conformance` verified or forced). */
  managed?: boolean;
  managed_questions?: QuestionKind[];
  /** `claude --version` / `codex --version`, or null when not installed. */
  version: string | null;
  /**
   * caps_version 2: some launcher for this harness (the bare name, or a
   * target's `bin`) answered `--version` through the login shell, with the
   * environment a launch gets. Absent from older hosts.
   */
  installed?: boolean;
  /** caps_version 2: why the harness is not installed (no launcher answered), ≤ 300 characters. */
  launch_error?: string;
  /** Hooks installed so status and turns are observed. */
  observe: boolean;
  /** Final responses captured from the Stop hook. */
  capture: boolean;
  /**
   * Every `question` frame this harness produces can be answered with `answer`
   * (harness-adapters.ts). True only when the harness's adapter was verified on
   * the installed version and its hook is wired; `question_kinds` says which
   * kinds. Anything else the harness asks stays in the terminal (needs_you).
   */
  question: boolean;
  /** The `question.kind`s that can be answered remotely (`ask`: Claude AskUserQuestion; `approval`: Codex PermissionRequest). Empty when `question` is false. */
  question_kinds?: QuestionKind[];
  /** SessionStart context injection (stage C). */
  context: boolean;
  /** The server resumes the conversation after a restart. */
  resume: boolean;
  /**
   * Stage C: Eridani may `spawn` this harness. caps_version 2: true only when
   * some target enables it AND that target's launcher was probed and works.
   */
  spawn?: boolean;
  /** Stage C: how `input mode:steer` is carried out. Always 'interrupt' in v1: the turn is interrupted and the text starts a new one. */
  steer?: 'interrupt';
  /**
   * Permission prompts: `capture` (needs_you; answer in the terminal) or
   * `answer` (sent as a `question` of kind `approval`, answered allow once or
   * deny; "always" is never offered).
   */
  permission?: 'capture' | 'answer';
  /** Eridani can drive the run loop: turns are captured and `input` (queue/steer) continues the run. */
  loop?: boolean;
  /** Stage C: flags every launch of this harness carries (Codex: `--disable daemon_auto_start`). */
  launch_flags?: string[];
}

export type HarnessName = 'claude' | 'codex' | 'opencode' | 'agy';
export type CapabilityMatrix = Partial<Record<HarnessName, HarnessCaps>>;

export type AgentRunStateName = 'working' | 'needs_you' | 'idle' | 'exited';
export type SessionTool = 'claude_code' | 'claude_desktop' | 'codex_cli' | 'codex_desktop';

// ── Envelope ───────────────────────────────────────────────────────────────

export interface Envelope {
  v: 1;
  /** Transport id: unique per send. */
  id: string;
  /** Eridani's id for this accepted connection; null before welcome. */
  conn_epoch: number | null;
  t: string;
  /** Sender's clock, epoch milliseconds. */
  at: number;
}

/** An effectful frame: stable across reconnects. */
export interface OpFields {
  op_id: string;
  /** sha256 hex of canonicalJson(semanticPayload(frame)). */
  digest: string;
}

/** `part` of a chunked message: `of` names the whole, `i` counts from 1. */
export interface Part {
  of: string;
  i: number;
  n: number;
}

// ── remotea → Eridani ──────────────────────────────────────────────────────

export interface ModelCatalogEntry {
  harness: Harness; model: string; label?: string; default?: boolean; efforts: string[]; default_effort?: string; permission_profiles: string[];
}

export interface AutomationHoldFields { automation_hold?: boolean; automation_hold_revision?: number; origin?: 'human' | 'automation' }
export interface AutomationHoldCommand extends OpFields {
  t: 'automation.hold'; run_id: string; generation: number; held: boolean; automation_hold_revision: number; origin: 'human'; surf?: string; incarnation?: number; expires_at: number | string;
}
export interface LiveOutputBody extends OpFields {
  t: 'output.live'; run_id: string; generation: number; surf: string; incarnation: number; session_id: string; turn_id: string | null; message_id: string; sequence: number; at: number;
  kind: 'commentary' | 'response'; text: string; complete: boolean; truncated: boolean;
}
export interface InputReceiptBody extends OpFields {
  t: 'input.receipt'; input_id: string; run_id: string; generation: number; surf: string; incarnation: number; session_id: string; turn_id: string | null; at: number;
  stage: 'handed_to_harness' | 'provider_acknowledged' | 'uncertain';
}

export interface ActivityBody extends OpFields {
  t: 'activity'; run_id: string; generation: number; surf: string; incarnation: number;
  session_id: string; turn_id: string | null; sequence: number; at: number;
  kind: 'thinking' | 'tool' | 'searching' | 'editing' | 'testing' | 'waiting' | 'idle' | 'unknown'; label?: string;
}

export interface HelloBody {
  model_catalog?: ModelCatalogEntry[];
  t: 'hello';
  server_id: string;
  boot_id: string;
  hostname: string;
  machine: string;
  proto: number;
  /** remotea-server package version. */
  version: string;
  /** The git commit the running server was built from (40 hex), or "unknown" (a build without git, or an older build script). */
  build_sha?: string;
  /** The build had uncommitted changes; absent when unknown. */
  build_dirty?: boolean;
  /** ERIDANI_CAPS_VERSION: how to read `harnesses` and `targets`. Absent: 1. */
  caps_version?: number;
  /** The installed hook helper (remotea-hook.js): the first 12 hex of its sha256, null when not installed. */
  hook_version?: string | null;
  caps: LinkCap[];
  harnesses: CapabilityMatrix;
  /** Stage C: the configured execution targets (ids and repos only; never argv or env). */
  targets?: HelloTarget[];
  /**
   * Present only while the host is degraded: why (e.g.
   * `journal_unavailable (write failed: ENOSPC)` while effectful commands are
   * refused, or `disk-full` / `spool-full` for the outbox). Absent when
   * healthy. Optional; an older Eridani ignores it.
   */
  degraded_reason?: string;
  /**
   * The latest `remotea doctor` summary the server computed (S-Q1), when it
   * has one. Optional and additive: an Eridani that does not know it ignores
   * it. Updates after welcome travel as `doctor` frames (DoctorBody), only to
   * an Eridani that advertised `doctor`.
   */
  doctor?: DoctorSummary;
  /** Simple Connections: optional Tailscale identity and listening port. */
  tailscale_node_id?: string;
  tailscale_dns_name?: string;
  port?: number;
  /**
   * S-Q5: the server is draining for a restart (`remotea upgrade`): commands
   * are acked `accepted` and held for the next boot, which replays them.
   * Absent when not draining. While connected, the change travels as
   * HostStateBody, only to an Eridani that advertised `draining`.
   */
  draining?: boolean;
}

/** S-Q5: the host's drain state changed (`remotea upgrade`). Ephemeral, coalesced; sent only to an Eridani that advertised `draining`. */
export interface HostStateBody {
  t: 'host.state';
  op_id: string;
  digest: string;
  draining: boolean;
  /** Why (`restart`), while draining. */
  reason?: string;
}

/**
 * `remotea doctor` as Eridani sees it (S-Q1): when it was computed, how many
 * checks were ok, warn and fail, and every warn and fail (never the ok ones),
 * worst first, at most ERIDANI_LIMITS.doctorItems of them. Redacted at the
 * source: no keys, no environment, paths under $HOME written with `~`.
 */
export interface DoctorSummary {
  /** Epoch ms. */
  at: number;
  ok: number;
  warn: number;
  fail: number;
  items: DoctorWireItem[];
  /** True when items were dropped to fit ERIDANI_LIMITS.doctorItems (the counts are still complete). */
  truncated?: boolean;
}

export interface DoctorWireItem {
  /** Stable check id, e.g. `service.active`, `target.jarvis.verify.test` (≤ 120 characters). */
  id: string;
  level: 'warn' | 'fail';
  /** One line, ≤ ERIDANI_LIMITS.doctorTextChars. */
  summary: string;
  /** The one-line fix, ≤ ERIDANI_LIMITS.doctorTextChars. Optional. */
  fix?: string;
}

/** Sent when the summary changes (and once after each welcome), only to an Eridani that advertised `doctor`. Coalesced: only the latest matters. */
export interface DoctorBody extends DoctorSummary {
  t: 'doctor';
  op_id: string;
  digest: string;
}

/** One launcher on one target, as probed (caps_version 2). */
export interface HelloLaunch extends LaunchConformanceFields {
  /** This target's launcher is admitted for managed runs (see `conformance`). */
  managed?: boolean;
  /** `<bin> --version` answered through the login shell. */
  ready: boolean;
  version: string | null;
  /** Why not ready, ≤ 300 characters. */
  error?: string;
}

/** One verify entry's readiness (caps_version 2): its program resolves on the service PATH, its cwd exists. */
export interface HelloVerifyStatus {
  id: string;
  ready: boolean;
  /** Why not ready (never the argv). */
  reason?: string;
  /** S-N4 (additive): a run now would be sandboxed (bubblewrap works and the entry does not opt out). */
  isolated?: boolean;
  /** S-N4: the entry's isolation, `bwrap` or `none` (a default `bwrap` falls back to `none` where bwrap is unusable). */
  isolation?: 'bwrap' | 'none';
  /** S-N4: why a run would not be isolated. Not a readiness problem: `ready` stays true. */
  isolation_reason?: string;
  /** Additive: the entry's timeout in seconds, as verify-runner applies it. Eridani's verify deadline follows it. */
  timeout_s?: number;
  /** Additive: the entry's `notifyAfter` in seconds, Eridani's per-entry soft threshold ("still running" notice). */
  notify_after_s?: number;
}

/** One execution target as hello lists it, for Eridani's target picker. */
export interface HelloTarget {
  id: string;
  repo: string;
  worktree_root?: string;
  /**
   * The harnesses Eridani may spawn here. Older hosts: those the target's
   * `launch` enables. caps_version 2: those it enables AND whose launcher
   * probe succeeded (always a subset of `enabled`). Empty when `template`
   * says the target is not ready (S-Q3).
   */
  harnesses: Harness[];
  /** caps_version 2: the harnesses the target's `launch` enables (permission, whether or not installed). */
  enabled?: Harness[];
  /** caps_version 2: the probe of each enabled harness's launcher on this target. */
  launch?: Partial<Record<Harness, HelloLaunch>>;
  /** Verification ids the target defines (`verify` commands name one). */
  verify: string[];
  /** caps_version 2: one entry per verify id, in the same order. */
  verify_status?: HelloVerifyStatus[];
  /** Where numbered migrations live, when configured (Eridani then reserves migration numbers). */
  migrations?: { dir: string; pattern?: string };
  /**
   * Whether an agent spawned here gets Eridani's MCP server (submit_plan,
   * task_step, task_interview, session_link): the target's MCP key file is
   * present and valid. `reason` says why not. Optional; an older host omits it.
   */
  mcp?: HelloMcp;
  /**
   * S-Q3 (additive): the whole target template checked before it is
   * advertised: repository, worktree root, base, launch, dependency
   * preparation, verify entries, migrations and resource limits. `ready:
   * false` (any `fail` problem) empties `harnesses`, so Eridani starts
   * nothing there; `warn` problems do not. Optional; an older host omits it.
   */
  template?: HelloTemplate;
  /** S-Q3 (additive): the ids of the dependency preparation steps a new worktree gets, in order (never argv or env). */
  prepare?: string[];
}

/** S-Q3: a target template's validation, in hello. */
export interface HelloTemplate {
  ready: boolean;
  /** Every problem found, fails first; absent when there are none. */
  problems?: TemplateProblem[];
}

export interface TemplateProblem {
  /** What was checked: `repo`, `worktree_root`, `base`, `launch`, `prepare.<id>`, `verify.<id>`, `migrations`, `limits.disk`. */
  check: string;
  /** `fail`: the target is not ready; `warn`: it is, but this part will not work as configured. */
  level: 'fail' | 'warn';
  /** One line, never argv, env or a key (≤ ERIDANI_LIMITS.reasonChars). */
  reason: string;
}

/** MCP readiness, in a hello target and in a spawn's `command.outcome.result`. */
export interface HelloMcp {
  configured: boolean;
  /** Why not configured (never the key), e.g. "no MCP key file at …". */
  reason?: string;
}

/** The SessionInput the HTTP collector PUTs to /sessions/{tool}/{session_id}, unchanged. */
export interface SessionReportInput {
  machine: string;
  environment: string;
  cwd: string;
  repo: string;
  branch: string;
  title: string;
  first_prompt: string;
  last_prompt: string;
  excerpt: string;
  pr_urls: string[];
  turn_count: number;
  started_at: string | null;
  last_active_at: string | null;
  resume: Record<string, unknown>;
}

export interface SessionReportBody extends OpFields {
  t: 'session.report';
  /** Coalescing key: `${tool}:${session_id}`. */
  entity: string;
  /** The report's fingerprint; a newer revision of an entity replaces an unsent older one. */
  revision: string;
  /** Shadow mode: Eridani compares with what it has instead of upserting. */
  parity: boolean;
  tool: SessionTool;
  session_id: string;
  report: SessionReportInput;
}

export interface TurnBody extends OpFields {
  t: 'turn';
  surf: string;
  incarnation: number;
  run_id: string | null;
  generation: number;
  provider: 'claude' | 'codex';
  tool: SessionTool;
  provider_session_id: string;
  provider_turn_id: string;
  root: true;
  /** Per surface, persisted, counts captured turns from 1. */
  seq: number;
  text: string;
  truncated: boolean;
  /** The hook carried no final response (and no fallback found one). */
  missing: boolean;
  source: 'hook' | 'rollout';
  prompt?: string;
  prompt_truncated?: boolean;
  /** The prompt was a background subagent's hand-back, not new input (it does not count as a turn of its own). */
  synthetic?: boolean;
  /** A root Stop while background tasks still ran: an interim answer, not the turn's final one. */
  interim?: boolean;
  /** When the Stop hook fired, epoch ms. */
  ended_at: number;
}

/**
 * A root prompt the moment it was submitted (UserPromptSubmit), so Eridani's
 * run timeline shows it before the turn ends. Sent only for a surface bound
 * to a run and only to an Eridani whose welcome advertised `prompt`; the
 * `turn` that follows still carries `prompt` for older Eridanis.
 */
export interface PromptBody extends OpFields {
  t: 'prompt';
  surf: string;
  incarnation: number;
  run_id: string;
  generation: number;
  provider: 'claude' | 'codex';
  tool: SessionTool;
  provider_session_id: string;
  /**
   * The `seq` the turn answering this prompt will carry (`turnSeq + 1` at
   * submit; the Stop that follows assigns the same number). A prompt without a
   * matching turn (restart mid-turn, dropped Stop) leaves a gap, never a clash.
   */
  seq: number;
  /** Redacted and cut at `ERIDANI_LIMITS.promptChars` code points. */
  text: string;
  truncated: boolean;
  /** When the hook fired, epoch ms. */
  at: number;
}

export interface ManagedAttention { kind: 'permission_denied' | 'receipt_uncertain'; reason: string; tool?: string; question_id?: string; action?: Record<string, unknown> }

export interface StatusBody extends OpFields {
  run_id?: string | null; generation?: number;
  execution?: 'managed'; controller?: 'eridani' | 'terminal'; paused?: boolean; pause_reason?: ManagedAttention['kind'] | null; attention?: ManagedAttention;
  t: 'status';
  /** Coalescing key: `status:${surf}`. */
  entity: string;
  /** Monotonic per surface; a lower revision never overrides a higher one. */
  revision: number;
  surf: string;
  incarnation: number;
  state: AgentRunStateName;
  /** When this state began, epoch ms. */
  since: number;
  reason?: string;
  /**
   * The session is in trouble its state does not show: `stalled` (working, but silent past the host's
   * stallMinutes), or a harness-reported `errored` / `rate_limited` / `auth_expired`. Absent when healthy.
   * Additive: an Eridani that does not read it sees the state as before.
   */
  trouble?: { kind: 'stalled' | 'errored' | 'rate_limited' | 'auth_expired'; since: number; detail?: string };
  provider?: string;
  provider_session_id?: string;
  effective_permission_mode?: string;
}

export interface ExitBody extends OpFields {
  run_id?: string | null; generation?: number;
  t: 'exit';
  surf: string;
  incarnation: number;
  code: number;
  exited_at: number;
  /** Why the host ended it itself (stage F: a lost run that could not be resumed is left exited, never a bare shell). */
  reason?: string;
}

export interface SnapshotSurface extends AutomationHoldFields {
  plan_revision?: number;
  execution?: 'managed'; controller?: 'eridani' | 'terminal'; paused?: boolean; pause_reason?: ManagedAttention['kind'] | null; attention?: ManagedAttention;
  surf: string;
  incarnation: number;
  /** The terminal: live here, lost in a restart, or exited. */
  state: 'live' | 'lost' | 'exited';
  agent_state: AgentRunStateName | null;
  since: number | null;
  provider: string | null;
  provider_session_id: string | null;
  group: string | null;
  title: string | null;
  cwd: string;
  turn_seq: number;
  /** The Eridani run this surface executes, or null. */
  run_id: string | null;
  generation: number;
  /** Stage C: the rest of the run binding (absent when there is none). */
  task_id?: string | null;
  target?: string | null;
  worktree?: string | null;
  branch?: string | null;
  /** A `stop` was accepted and the process has not been seen to exit yet. */
  stop_requested?: boolean;
  /** Question ids still open on this surface. */
  questions?: string[];
}

export interface SessionsSnapshotBody extends OpFields {
  t: 'sessions.snapshot';
  part: Part;
  surfaces: SnapshotSurface[];
  /** Inbound journal entries that are not settled (stage C has real ones). */
  journal: { pending: string[]; uncertain: string[] };
}

/**
 * SessionStart asked for the agent's grounding text. Correlated by `req_id`;
 * remotea waits ERIDANI_TIMING.contextMs for the answer and drops a later one.
 * Ephemeral: never spooled, never resent.
 */
export interface ContextRequestBody {
  t: 'context.request';
  req_id: string;
  surf: string;
  incarnation: number;
  provider: 'claude' | 'codex';
  provider_session_id: string;
  /** SessionStart's `source`: startup | resume | clear | compact. */
  source: string;
  cwd: string;
  run_id: string | null;
  generation: number;
  task_id: string | null;
}

/** What the host assistant may ask Eridani about (read-only). */
export type LookupWhat = 'runs' | 'run' | 'tasks' | 'needs_you';

/**
 * The host assistant reads Eridani (runs, one run, tasks, Needs you).
 * Correlated by `req_id`; remotea waits ERIDANI_TIMING.lookupMs and drops a
 * later answer. Ephemeral like context.request: never spooled, never acked,
 * never resent. Sent only when the welcome advertised `lookup`.
 */
export interface LookupRequestBody {
  t: 'lookup.request';
  req_id: string;
  what: LookupWhat;
  /** what = 'run'. */
  run_id?: string;
  /** what = 'runs': only runs that have not finished (Eridani's default: true). */
  active?: boolean;
  /** what = 'tasks': title search, at most 200 characters. */
  query?: string;
  /** what = 'tasks' (Eridani's default: 'open'). */
  status?: 'open' | 'done' | 'all';
  /** runs/tasks: 1..25 (Eridani's default: 10). */
  limit?: number;
}

/**
 * Eridani's answer to lookup.request. `data` is opaque JSON (runs → `{runs}`,
 * run → `{run}`, tasks → `{tasks, total}`, needs_you → `{total, items, summary}`);
 * its strings are untrusted data.
 */
export interface LookupResponseBody {
  t: 'lookup.response';
  req_id: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

export type CommandOutcomeState = 'executed' | 'failed' | 'rejected' | 'uncertain';

export interface CommandOutcomeBody extends OpFields {
  t: 'command.outcome';
  /** The op_id of the command this reports on. */
  command_id: string;
  state: CommandOutcomeState;
  detail?: string;
  /** The command's kind (spawn, input, …), when known. */
  kind?: string;
  /** Kind-specific facts: spawn → {surf, incarnation, worktree, branch, base, base_sha, base_ref?, fetch?, behind?, ahead?, mcp? {configured, reason?}}. */
  result?: Record<string, unknown>;
}

/** `ask`: Claude's AskUserQuestion. `approval`: Codex's PermissionRequest (choices `allow_once` / `deny`). */
export type QuestionKind = 'ask' | 'approval';

/** One question item as Eridani shows it (AskUserQuestion's `questions[i]`). */
export interface QuestionItem {
  id: string;
  text: string;
  header?: string;
  choices?: Array<{ id: string; label: string; description?: string }>;
  multi?: boolean;
}

/** An agent asked something that can be answered remotely (Claude AskUserQuestion, Codex PermissionRequest). */
export interface QuestionBody extends OpFields {
  plan_revision?: number;
  t: 'question';
  question_id: string;
  surf: string;
  incarnation: number;
  run_id: string | null;
  /** The generation the turn that asked belongs to (F07), not the run's current one. */
  generation: number;
  provider: 'claude' | 'codex';
  provider_session_id: string;
  /** Claude's `tool_use_id` for the AskUserQuestion call; `answer` must echo it. */
  provider_request_id: string;
  provider_turn_id: string | null;
  kind: QuestionKind;
  /** One AskUserQuestion call = one group; answered all at once. */
  group_id: string;
  items: QuestionItem[];
  /** remotea stops holding at this time (epoch ms) and the question falls back to the terminal. */
  hold_until: number;
  /** Managed requests have no human deadline; hold_until is zero. */
  durable?: boolean;
  request_digest?: string;
  action?: { tool: string; input: Record<string, unknown>; cwd: string; permissions?: unknown; digest: string };
  recovery?: 'pending' | 'attention_required';
}

/**
 * What became of a question. `timed_out` is NOT a resolution (F04): the hook
 * gave up, the terminal now shows the question, `still_open` is true and
 * remote answering is off. `answered_locally` / `accepted` close it.
 */
export type QuestionOutcome = 'accepted' | 'timed_out' | 'failed' | 'canceled' | 'answered_locally';

export interface QuestionResolvedBody extends OpFields {
  provider_request_id?: string; surf?: string; incarnation?: number; request_digest?: string; plan_revision?: number;
  t: 'question.resolved';
  question_id: string;
  generation: number;
  outcome: QuestionOutcome;
  still_open: boolean;
  remote_answerable: false;
  detail?: string;
  /** The answers as the agent received them (accepted / answered_locally). */
  answer_echo?: Record<string, string>;
}

/** What the fingerprint was taken from (stage D, additive). */
export interface WorkspaceFacts {
  /** HEAD's commit, or null in a repository with no commit. */
  head: string | null;
  /** The checked-out branch, or null when HEAD is detached. */
  branch: string | null;
  /** sha256 of the branch, the status, the diff against HEAD and every untracked file. */
  tree: string;
}

/**
 * One verification attempt's result. The tuple (run_id, generation,
 * turn_seq, plan_revision, attempt_id) is what Eridani matches on. Stage D:
 * an attempt the host started on its own after a turn has an attempt id
 * `local:<uuid>` and `initiator: "host"`; an Eridani `verify` command's
 * attempt keeps its id (a host attempt already running for the same tuple is
 * adopted under it, `adopted` naming the local id).
 */
export interface VerifyResultBody extends OpFields {
  t: 'verify.result';
  attempt_id: string;
  run_id: string;
  generation: number;
  turn_seq: number;
  plan_revision: number;
  verify_id: string;
  /** `<HEAD sha>:<sha256 of the dirty tree>` before the run. */
  workspace_fingerprint: string;
  exit_code: number | null;
  /** The last ERIDANI_LIMITS.verifyTailChars characters of stdout+stderr. */
  tail: string;
  truncated: boolean;
  duration_ms: number;
  timed_out: boolean;
  canceled: boolean;
  error?: string;
  /** Stage D (additive): who started the attempt. */
  initiator?: 'host' | 'eridani';
  /** Stage D: HEAD, branch and tree hash behind `workspace_fingerprint`. */
  workspace?: WorkspaceFacts;
  /**
   * Stage D: the checkout changed between the turn and the run, or during
   * the run, so the result does not describe the tree the turn left.
   */
  stale_workspace?: boolean;
  /** Stage D: the turn's fingerprint (taken when the turn ended), when known. */
  turn_fingerprint?: string;
  /** Stage D: the host attempt this Eridani attempt adopted (same tuple, already running or finished). */
  adopted?: string;
  /**
   * S-N4 (additive): the command ran inside the verify sandbox (bubblewrap:
   * temporary HOME, only the worktree writable, no network unless the entry
   * allows it). "Tests passed" and "the check was isolated" are separate facts.
   */
  isolated?: boolean;
  /** S-N4: the isolation the verify entry gets, `bwrap` or `none`. */
  isolation?: 'bwrap' | 'none';
  /** S-N4: why it was not isolated, e.g. "bwrap (bubblewrap) is not installed on the service PATH". */
  isolation_reason?: string;
  /**
   * S-S2 (additive): `workspace_fingerprint` covers the whole workspace.
   * False: part of it is hashed by metadata or missing (`workspace_reasons`),
   * so the fingerprint cannot prove the tree is unchanged; treat the result
   * as not fresh.
   */
  workspace_complete?: boolean;
  /** S-S2: what the fingerprint missed, one line each; empty when complete. */
  workspace_reasons?: string[];
}

// ── Both ways ──────────────────────────────────────────────────────────────

export interface AckBody {
  t: 'ack';
  /** Transport id of the frame being acknowledged. */
  acked_id: string;
  /** The op it carried, when it had one (a convenience; acked_id is authoritative). */
  op_id?: string;
  ok: boolean;
  error?: string;
  /** With ok:false: transient, send again later. Without it, a refusal is permanent. */
  retry?: boolean;
  outcome?: unknown;
}

export interface ByeBody {
  t: 'bye';
  reason: string;
}

// ── Eridani → remotea ──────────────────────────────────────────────────────

export interface WelcomeBody {
  t: 'welcome';
  /** Null only on a probe welcome for a server_id Eridani has not registered yet. */
  host_id: string | null;
  conn_epoch: number;
  /** Set when the hello carried a probe-* boot_id (`remotea eridani connect`); no lease was taken. */
  probe?: boolean;
  server_time: number | string;
  /** Seconds Eridani remembers op ids for. */
  replay_horizon?: number;
  caps?: string[];
}

export interface ContextResponseBody {
  t: 'context.response';
  req_id: string;
  text: string;
  /**
   * Stage F (D6): `run` is the full grounding for a run-bound surface;
   * `candidates` is the short fenced task list an unbound session may see.
   */
  scope?: 'run' | 'candidates';
  /** A short-lived token the agent's Eridani tools present to bind calls to the run. */
  run_token?: string;
}

// ── Commands (Eridani → remotea, stage C) ──────────────────────────────────

/**
 * The harnesses a `spawn` may name. Antigravity (`agy`) runs in a terminal
 * session only: it has no managed sessions, no read-only launch and no
 * per-run MCP, and its turns are not captured.
 */
export const HARNESSES = ['claude', 'codex', 'agy'] as const;
export type Harness = typeof HARNESSES[number];

export interface SpawnCommand extends OpFields, AutomationHoldFields {
  plan_revision?: number;
  execution?: 'managed';
  effort?: string;
  permission_profile?: 'read-only' | 'workspace-write';
  t: 'spawn';
  run_id: string;
  generation: number;
  attempt: number;
  harness: Harness;
  model: string;
  /** `id` names an execution target in eridani.json; `repo`, when sent, must match it. */
  target: { id: string; repo?: string; branch: string; base?: string };
  task_id?: string;
  title?: string;
  /** Workspace group name; created once, then reused by name. */
  group?: string;
  prompt: string;
  /** Only ERIDANI_* keys are accepted. */
  env?: Record<string, string>;
  run_token?: string;
  /** Stage D: verify after each root turn with this target verify id, against this plan revision. */
  verify?: RunVerifyConfig | null;
  /** The migration number Eridani reserved for this run's plan; a reused, stale worktree's prompt then says to re-point it. */
  migration?: { number: number; dir: string } | null;
  /**
   * S-S4: start even though another live session already writes the branch's
   * worktree (both then edit it). Absent or false: such a spawn is `rejected`
   * with detail `worktree_busy` and result `{branch, writer}`.
   */
  share?: boolean;
  /**
   * Hyperplan (additive, cap `spawn.roles`): which of the run's roles this
   * session plays. Absent: `planner`, today's behaviour. A `reviewer` session
   * is never the run's bound session (`verify` skips it).
   */
  role?: RunRole;
  /**
   * Hyperplan: start the harness read-only (`plan` for a planner whose worker
   * is another session, `review` for a reviewer). Absent: today's writable
   * launch. Read-only sessions are never a worktree's writer, so they start
   * beside a live session on the same branch without `share`, but they count
   * toward `limits.maxRuns`. A harness that cannot run read-only is
   * `rejected` `mode_unsupported`.
   */
  mode?: SpawnMode;
  /**
   * Cap `spawn.resume` (Eridani's "Restart run"): the provider session id of
   * an earlier run's Claude conversation. When that conversation's transcript
   * exists for the worktree's directory, the agent starts as
   * `claude --resume <id>` with `prompt` as its first message (an empty
   * prompt sends nothing, so the agent waits at its prompt); otherwise it
   * starts fresh exactly as without the field. Ignored for a non-Claude
   * harness. The `executed` outcome of a spawn that carried it has
   * `result.resumed: boolean`. Shape: RESUME_SESSION_ID_RE, else
   * `rejected` "bad resume_session_id".
   */
  resume_session_id?: string;
  expires_at: number | string;
}

/** The provider session ids a resume line accepts (dispatch.ts resumeLine). */
export const RESUME_SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** Hyperplan: the roles a session may play in a run. */
export type RunRole = 'planner' | 'reviewer' | 'worker';
export const RUN_ROLES: readonly RunRole[] = Object.freeze(['planner', 'reviewer', 'worker']);
/** Hyperplan: the read-only launch modes. */
export type SpawnMode = 'plan' | 'review';
export const SPAWN_MODES: readonly SpawnMode[] = Object.freeze(['plan', 'review']);

/** The `command.outcome` detail of a spawn with a `mode` the harness cannot run read-only (never launched writable instead). */
export const MODE_UNSUPPORTED = 'mode_unsupported';

/** The live session writing a worktree (S-S4): its surface and the run bound to it. */
export interface WorktreeWriter {
  surf: string;
  run_id: string;
}

/** The `command.outcome` detail of a spawn refused because another live session writes the branch (S-S4). */
export const WORKTREE_BUSY = 'worktree_busy';

/** S-Q3: the `command.outcome` detail of a spawn refused because the target is at its `limits.maxRuns`; `result {limit, running}`. */
export const TARGET_BUSY = 'target_busy';

/** S-Q3: the prefix of the `command.outcome` detail of a spawn refused because the target's template fails (`target_not_ready: <reasons>`). */
export const TARGET_NOT_READY = 'target_not_ready';

/** The verification a run's frozen plan asks for after each root turn (stage D). */
export interface RunVerifyConfig {
  verify_id: string;
  plan_revision: number;
}

export interface InputCommand extends OpFields, AutomationHoldFields {
  plan_revision?: number;
  t: 'input';
  surf: string;
  incarnation: number;
  run_id: string;
  generation: number;
  text: string;
  /** queue: delivered when the agent is next at its prompt. steer: interrupt now, then deliver (generation advances). */
  mode: 'queue' | 'steer' | 'direct';
  /** Change the session's model before delivering this input (cap `input.model`; managed sessions only). */
  model?: string;
  expires_at?: number | string;
}

export interface AnswerItem {
  item_id: string;
  choice_ids?: string[];
  text?: string;
}

export interface AnswerCommand extends OpFields, AutomationHoldFields {
  surf?: string; incarnation?: number; run_id?: string; generation?: number;
  request_digest?: string; plan_revision?: number;
  t: 'answer';
  question_id: string;
  provider_request_id: string;
  answers: AnswerItem[];
  expires_at?: number | string;
}

/** Explicit whole-run finalization; no cleanup follows from missing snapshot entries. */
export interface RunCleanupSurface { surf: string; incarnation: number; generation: number }
export type RunCleanupStatus = 'closed' | 'already_closed' | 'operator_control' | 'native_live' | 'stale' | 'unknown' | 'stop_failed';
export interface RunCleanupSurfaceResult extends RunCleanupSurface { status: RunCleanupStatus; detail?: string }
export type RunCleanupCommand = OpFields & {
  t: 'run.cleanup'; run_id: string; generation: number;
  surfaces: RunCleanupSurface[]; expires_at: number | string;
} & ({ scope?: 'finished_run'; terminal_state: 'completed' | 'stopped' | 'capped' | 'failed'; handoff_to?: never }
  | { scope: 'retired_planner'; terminal_state?: never; handoff_to: RunCleanupSurface });

export interface RunPauseCommand extends OpFields, AutomationHoldFields {
  t: 'run.pause' | 'run.resume'; run_id: string; generation: number; surf: string; incarnation: number; expires_at: number | string;
}

/**
 * Reopen an exited run surface in place (Eridani's "Reopen terminal"): the
 * host respawns `surf` the way boot recovery respawns a lost one, resuming
 * the run's conversation with the binding, run token, MCP args and verify
 * config it already holds, as the next incarnation. `incarnation` is the one
 * that exited. `executed` carries `result: { surf, incarnation }` (the new
 * incarnation); a reopen already done (the surface is live at a newer
 * incarnation) is `executed` again with the current facts. `rejected` with a
 * short reason when it does not apply; `failed` when the respawn did not
 * start (the surface stays exited).
 */
export interface RunReopenCommand extends OpFields {
  t: 'run.reopen'; run_id: string; generation: number; surf: string; incarnation: number; expires_at: number | string;
}

export interface StopCommand extends OpFields, AutomationHoldFields {
  t: 'stop';
  surf: string;
  incarnation: number;
  run_id: string;
  generation: number;
  /** interrupt: Ctrl-C twice. kill: SIGHUP the tree, SIGKILL after a grace. */
  mode: 'interrupt' | 'kill';
  expires_at?: number | string;
}

export interface VerifyCommand extends OpFields, AutomationHoldFields {
  t: 'verify';
  attempt_id: string;
  run_id: string;
  generation: number;
  turn_seq: number;
  plan_revision: number;
  verify_id: string;
  expires_at?: number | string;
}

/**
 * Rescan now and report even what did not change: every worktree
 * (`worktrees.report`) and, when named, one session (`session.report`). Eridani
 * sends it while a judge verdict waits for a PR record newer than the turn.
 * The fence is informational: a stale one is harmless, only `expires_at` counts.
 */
export interface WorktreesScanCommand extends OpFields {
  t: 'worktrees.scan';
  run_id: string;
  generation: number;
  branch?: string | null;
  turn_seq?: number | null;
  tool?: SessionTool;
  session_id?: string;
  expires_at: number | string;
}

/**
 * GitHub CI's view of the run's pull request, read with the host's logged-in
 * `gh` in the branch's worktree (Eridani's "CI as the final verification"):
 * `executed` with `result` = `{pr: {number, url, head_sha, state, base, draft,
 * mergeable, merge_state} | null,
 * checks: [{name, state, bucket, link, workflow, startedAt?, completedAt?}],
 * failed_logs: [{name, link, lines}], worktree_head}`. `log_lines` (0..200)
 * asks for the last lines of each failed Actions job's `--log-failed`, secrets
 * redacted. `failed` with the reason when `gh` is missing or logged out, or
 * the worktree is gone. Read-only and short-lived: `expires_at` is required.
 */
export interface CiStatusCommand extends OpFields {
  t: 'ci.status';
  run_id: string;
  generation: number;
  branch: string;
  turn_seq?: number | null;
  log_lines?: number;
  /** The host's execution target id: its repository answers once the run's worktree is gone (a settled run). */
  target?: string | null;
  expires_at: number | string;
}

/**
 * What the run changed (run-changes.ts), read with `git` in the branch's
 * worktree: `executed` with `result {head, base_ref, base_sha, files: [{path,
 * added, removed}], files_total, untracked, untracked_total, uncommitted,
 * patch, patch_truncated, patch_chars}`. The patch is the working tree
 * against the merge base with `base` (the target's base branch when left
 * out), lock files left out, secrets redacted, cut at `max_chars`
 * (1,000..200,000, default 60,000). `failed` with the reason when the
 * worktree is gone or git cannot answer. Read-only and short-lived:
 * `expires_at` is required.
 */
export interface RunChangesCommand extends OpFields {
  t: 'run.changes';
  run_id: string;
  generation: number;
  branch: string;
  base?: string | null;
  turn_seq?: number | null;
  max_chars?: number;
  /** The host's execution target id: only its worktree of the branch is read. */
  target?: string | null;
  expires_at: number | string;
}

/**
 * Merge the run's pull request (Eridani's Merge button, or auto-merge), with
 * the host's logged-in `gh`, only if its head is still `head_sha` (the commit
 * Eridani saw CI pass on): `executed` with `result` = `{merged: true, already,
 * pr, merge_commit?}` (an already merged pull request is a success, so a retry
 * is safe); `rejected` with `detail` = the reason (`behind`, `conflicts`,
 * `head_moved`, `blocked`, `draft`, `not_open`, `no_pr`, `permission`) and
 * `result` = `{reason, message, pr}`; `failed` when `gh` is missing or logged
 * out or the repository is not on this host. `target` (the host's execution
 * target id) finds the repository once the run's worktree is gone. Effectful
 * but short-lived: `expires_at` is required, so a click never lands hours
 * later.
 */
export interface PrMergeCommand extends OpFields {
  t: 'pr.merge';
  run_id: string;
  generation: number;
  branch: string;
  head_sha: string;
  target?: string | null;
  origin?: 'human' | 'automation';
  expires_at: number | string;
}

/**
 * GitHub's "Update branch" on the run's pull request (its base merged into
 * the head, on GitHub's side), only if the head is still `head_sha`; then the
 * clean worktree is fast-forwarded to the new head. `executed` with `result`
 * = `{updated: true, pr_number, base, new_head_sha (null if GitHub had not
 * made it yet), worktree_synced}`; `rejected` like `pr.merge`.
 */
export interface PrUpdateBranchCommand extends OpFields {
  t: 'pr.update_branch';
  run_id: string;
  generation: number;
  branch: string;
  head_sha: string;
  target?: string | null;
  origin?: 'human' | 'automation';
  expires_at: number | string;
}

/**
 * Bring the run's terminal tab to the front in every connected desktop app
 * that understands it (Eridani's "Open terminal in remotea"). Not effectful
 * on the run; short-lived (Eridani gives it 30 s), so `expires_at` is
 * required. `executed` (`result.desktops`: how many apps got it) when at
 * least one app was told; `rejected` `no_desktop` when none is connected (or
 * none understands focus, or every one hid the tab), `unknown_surf` when the
 * surface is gone or is not this run's.
 */
export interface TerminalFocusCommand extends OpFields {
  t: 'terminal.focus';
  surf: string;
  run_id: string;
  generation: number;
  expires_at: number | string;
}

/**
 * Add an execution target from Eridani (remote-server/src/eridani-target-command.ts):
 * the guided setup of `remotea eridani targets setup`, without a terminal.
 * Not bound to a run. Long-running (a harness read takes minutes, a check up
 * to 10): `accepted` at once, the result later as `command.outcome`; one at
 * a time per host.
 *
 *   confirm: false  propose only, as `targets setup <repo> --json`: a harness
 *                   reads the repository (or the heuristics answer), CI is
 *                   read, no proposed check runs, nothing is written.
 *   confirm: true   a person saw that proposal and said yes: `target` is the
 *                   proposal's `target` as returned. No harness is asked
 *                   again; each verify entry runs once in the sandbox, the
 *                   passing ones are kept, the target is saved, and the host
 *                   sends a new hello that lists it.
 *
 * `executed` with `result` = the `--json` object (`saved` true on a confirm);
 * `failed` / `rejected` with a plain `detail`. The target id travels as
 * `target_id`: `id` is the frame's own id. `expires_at` is required.
 */
export interface TargetSetupCommand extends OpFields {
  t: 'target.setup';
  /** Absolute path of the repository on the host (≤ 1000 characters). */
  repo: string;
  /** The target id; null lets the setup derive it (as the CLI without --id). */
  target_id: string | null;
  /** The harness that reads the repository; null: Claude Code, then Codex. */
  harness: 'claude' | 'codex' | null;
  model: string | null;
  confirm: boolean;
  /** Only with `confirm: true`: the proposal's `target`, as a `confirm: false` outcome returned it. */
  target?: Record<string, unknown>;
  /** Eridani's bookkeeping on a confirm: the op_id of the proposal it confirms. Accepted and not used. */
  proposal?: string;
  expires_at: number | string;
}

export const SESSION_TOOLS: ReadonlySet<string> = new Set<SessionTool>(['claude_code', 'claude_desktop', 'codex_cli', 'codex_desktop']);

/** Eridani's answer to sessions.snapshot: what each run should be doing. */
export interface RunsSnapshotEntry extends AutomationHoldFields {
  plan_revision?: number;
  run_id: string;
  generation: number;
  desired: 'continue' | 'stop' | 'none' | 'pause';
  stop_mode?: 'interrupt' | 'kill';
  /** Stage D: the run's current verify config (null: none; absent: unchanged). */
  verify?: RunVerifyConfig | null;
  /**
   * Hyperplan (cap `spawn.roles`): the one surface this entry is for. With
   * `surf` the entry applies to that surface only; with `attempt` (and no
   * `surf`) to the run's session of that attempt. With neither it applies to
   * every session of the run, as before. A run with more than one live
   * session (a reviewer beside its planner) gets one entry per surface.
   */
  surf?: string;
  attempt?: number;
}
/** One managed worktree, as `remotea eridani worktrees` reports it (nominate-only, never removed). */
export interface WorktreeReport {
  target: string;
  path: string;
  branch: string | null;
  base: string;
  /** The ref ahead/behind/merged are measured against: `origin/<base>` after a fetch, else `<base>`. Optional: older hosts. */
  base_ref?: string;
  head: string | null;
  active: boolean;
  ahead: number | null;
  behind: number | null;
  unpushed: number | null;
  upstream: string | null;
  /** null when it cannot be known, or when the branch has no commits of its own (then `merged_reason` says so). */
  merged: boolean | null;
  merged_reason?: string;
  uncommitted: number;
  untracked: number;
  ignored: number;
  /** Nothing would be lost. Still never removed automatically. */
  candidate: boolean;
  /** Why it is unmerged work (empty for a candidate). */
  reasons: string[];
  /** S-S4: the live session writing this worktree, null when none. Optional: older hosts. */
  writer?: WorktreeWriter | null;
}

/** Every managed worktree, after sessions.snapshot and whenever the list changes. */
export interface WorktreesReportBody extends OpFields {
  t: 'worktrees.report';
  worktrees: WorktreeReport[];
  /** Each target with `migrations` configured: its newest migration number on the fresh base ref. Optional: older hosts. */
  heads?: MigrationHeadReport[];
}

export interface MigrationHeadReport {
  target: string;
  dir: string;
  ref: string;
  head: number | null;
}

export interface RunsSnapshotBody {
  t: 'runs.snapshot';
  part?: Part;
  runs: RunsSnapshotEntry[];
}

export interface DeviceWantedBody {
  t: 'device.wanted';
  tailscale_node_id: string;
  name: string;
  tailscale_dns_name?: string;
}

export interface SyncedDevice {
  id: string;
  kind: 'server' | 'app';
  name: string;
  tailscale_node_id: string;
  tailscale_dns_name?: string | null;
  updated_at?: number;
}

export interface DevicesSyncBody {
  t: 'devices.sync';
  revision: string;
  devices: SyncedDevice[];
}

export type UpBody =
  | HelloBody
  | SessionReportBody
  | TurnBody
  | PromptBody
  | DoctorBody
  | HostStateBody
  | StatusBody
  | ExitBody
  | SessionsSnapshotBody
  | ContextRequestBody
  | LookupRequestBody
  | CommandOutcomeBody
  | LiveOutputBody
  | InputReceiptBody
  | ActivityBody
  | QuestionBody
  | QuestionResolvedBody
  | VerifyResultBody
  | WorktreesReportBody
  | DeviceWantedBody
  | AckBody
  | ByeBody;

export type UpFrame = Envelope & UpBody;

/** An inbound command (stage C kinds included only as an opaque shape). */
export interface CommandBody extends OpFields {
  t: string;
  expires_at?: number | string;
  [k: string]: unknown;
}

export type DownBody = WelcomeBody | AckBody | ByeBody | ContextResponseBody | LookupResponseBody | RunsSnapshotBody | DevicesSyncBody | CommandBody;
export type DownFrame = Envelope & DownBody;

// ── Guards ─────────────────────────────────────────────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown, max = 512): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** A `doctor` summary within its limits (in hello, and the body of a `doctor` frame). */
export function isDoctorSummary(m: unknown): m is DoctorSummary {
  if (!isObj(m) || !isNum(m.at) || !isNum(m.ok) || !isNum(m.warn) || !isNum(m.fail) || !Array.isArray(m.items)) return false;
  if (m.items.length > ERIDANI_LIMITS.doctorItems) return false;
  return m.items.every((i) => isObj(i) && isStr(i.id, ERIDANI_LIMITS.doctorIdChars) && (i.level === 'warn' || i.level === 'fail')
    && isStr(i.summary, ERIDANI_LIMITS.doctorTextChars) && (i.fix === undefined || isStr(i.fix, ERIDANI_LIMITS.doctorTextChars)));
}

/** Validate the envelope of anything received. Returns null for garbage. */
export function parseEnvelope(raw: unknown): (Envelope & Record<string, unknown>) | null {
  if (!isObj(raw)) return null;
  if (raw.v !== 1 || !isStr(raw.id, 200) || !isStr(raw.t, 64)) return null;
  if (raw.conn_epoch !== null && raw.conn_epoch !== undefined && !isNum(raw.conn_epoch)) return null;
  return raw as Envelope & Record<string, unknown>;
}

/** Parse one inbound frame. Unknown kinds that carry an op_id come back as commands. */
export function parseDownFrame(raw: unknown): DownFrame | null {
  const m = parseEnvelope(raw);
  if (!m) return null;
  switch (m.t) {
    case 'welcome':
      // A probe (`remotea eridani connect`) against an Eridani that has never seen this server_id
      // answers with host_id null: the host row is only created by a real hello.
      return (isStr(m.host_id, 200) || (m.host_id === null && m.probe === true)) && isNum(m.conn_epoch)
        ? (m as unknown as DownFrame) : null;
    case 'ack':
      return isStr(m.acked_id, 200) && typeof m.ok === 'boolean' ? (m as unknown as DownFrame) : null;
    case 'bye':
      return { ...(m as unknown as DownFrame), reason: typeof m.reason === 'string' ? m.reason.slice(0, ERIDANI_LIMITS.reasonChars) : '' } as DownFrame;
    case 'context.response':
      return isStr(m.req_id, 200) && typeof m.text === 'string' && m.text.length <= ERIDANI_LIMITS.contextChars
        && (m.run_token === undefined || isStr(m.run_token, 512)) ? (m as unknown as DownFrame) : null;
    case 'lookup.response':
      return isStr(m.req_id, 200) && typeof m.ok === 'boolean' && (m.error === undefined || typeof m.error === 'string')
        ? ({ ...(m as unknown as DownFrame), ...(typeof m.error === 'string' ? { error: m.error.slice(0, ERIDANI_LIMITS.reasonChars) } : {}) } as DownFrame) : null;
    case 'runs.snapshot':
      return Array.isArray(m.runs) && m.runs.every(isRunsEntry) ? (m as unknown as DownFrame) : null;
    case 'devices.sync':
      return typeof m.revision === 'string' && Array.isArray(m.devices) ? (m as unknown as DownFrame) : null;
    default:
      return isStr(m.op_id, 200) ? (m as unknown as DownFrame) : null;
  }
}

/** Validate an upward frame (used by tests and the fake Eridani). */
export function parseUpFrame(raw: unknown): UpFrame | null {
  const m = parseEnvelope(raw);
  if (!m) return null;
  const op = isStr(m.op_id, 200) && isStr(m.digest, 128);
  switch (m.t) {
    case 'hello':
      return isStr(m.server_id) && isStr(m.boot_id) && isNum(m.proto) && Array.isArray(m.caps) && isObj(m.harnesses) ? (m as unknown as UpFrame) : null;
    case 'session.report':
      return op && isStr(m.entity) && isStr(m.tool, 40) && isStr(m.session_id, 200) && typeof m.parity === 'boolean' && isObj(m.report) ? (m as unknown as UpFrame) : null;
    case 'turn':
      return op && isStr(m.surf, 120) && isStr(m.provider_turn_id, 200) && isNum(m.seq) && typeof m.text === 'string'
        && m.text.length <= ERIDANI_LIMITS.turnTextChars && typeof m.truncated === 'boolean' ? (m as unknown as UpFrame) : null;
    case 'prompt':
      return op && isStr(m.surf, 120) && isStr(m.run_id, 200) && isNum(m.generation) && isNum(m.seq) && isNum(m.at)
        && typeof m.text === 'string' && m.text.length <= ERIDANI_LIMITS.promptChars && typeof m.truncated === 'boolean' ? (m as unknown as UpFrame) : null;
    case 'doctor':
      return op && isDoctorSummary(m) ? (m as unknown as UpFrame) : null;
    case 'host.state':
      return op && typeof m.draining === 'boolean' && (m.reason === undefined || isStr(m.reason, 40)) ? (m as unknown as UpFrame) : null;
    case 'status':
      return op && isStr(m.surf, 120) && isNum(m.since) && isNum(m.revision)
        && ['working', 'needs_you', 'idle', 'exited'].includes(m.state as string) ? (m as unknown as UpFrame) : null;
    case 'exit':
      return op && isStr(m.surf, 120) && isNum(m.code) ? (m as unknown as UpFrame) : null;
    case 'sessions.snapshot':
      return op && isObj(m.part) && Array.isArray(m.surfaces) ? (m as unknown as UpFrame) : null;
    case 'ack':
      return isStr(m.acked_id, 200) && typeof m.ok === 'boolean' ? (m as unknown as UpFrame) : null;
    case 'context.request':
      return isStr(m.req_id, 200) && isStr(m.surf, 120) && isNum(m.incarnation) && isNum(m.generation) ? (m as unknown as UpFrame) : null;
    case 'lookup.request':
      return isStr(m.req_id, 200) && ['runs', 'run', 'tasks', 'needs_you'].includes(m.what as string)
        && (m.what !== 'run' || isStr(m.run_id, 200)) && (m.query === undefined || (typeof m.query === 'string' && m.query.length <= 200))
        && (m.status === undefined || ['open', 'done', 'all'].includes(m.status as string))
        && (m.limit === undefined || (Number.isInteger(m.limit) && (m.limit as number) >= 1 && (m.limit as number) <= 25))
        && (m.active === undefined || typeof m.active === 'boolean') ? (m as unknown as UpFrame) : null;
    case 'command.outcome':
      return op && isStr(m.command_id, 200) && ['executed', 'failed', 'rejected', 'uncertain'].includes(m.state as string) ? (m as unknown as UpFrame) : null;
    case 'output.live':
      return op && isStr(m.run_id, 128) && isStr(m.surf, 120) && isNum(m.incarnation) && isNum(m.generation) && isStr(m.session_id, 200) && (m.turn_id === null || isStr(m.turn_id, 200)) && isStr(m.message_id, 200) && isNum(m.sequence) && isNum(m.at) && ['commentary', 'response'].includes(m.kind as string) && typeof m.text === 'string' && m.text.length <= 32768 && typeof m.complete === 'boolean' && typeof m.truncated === 'boolean' ? (m as unknown as UpFrame) : null;
    case 'input.receipt':
      return op && isStr(m.input_id, 200) && isStr(m.run_id, 128) && isStr(m.surf, 120) && isNum(m.incarnation) && isNum(m.generation) && isStr(m.session_id, 200) && (m.turn_id === null || isStr(m.turn_id, 200)) && isNum(m.at) && ['handed_to_harness', 'provider_acknowledged', 'uncertain'].includes(m.stage as string) ? (m as unknown as UpFrame) : null;
    case 'activity':
      return op && isStr(m.run_id, 128) && isStr(m.surf, 120) && isNum(m.generation) && isNum(m.incarnation) && isNum(m.sequence) && isNum(m.at) && isStr(m.session_id, 200) && (m.turn_id === null || isStr(m.turn_id, 200)) && ['thinking', 'tool', 'searching', 'editing', 'testing', 'waiting', 'idle', 'unknown'].includes(m.kind as string) ? (m as unknown as UpFrame) : null;
    case 'question':
      return op && isStr(m.question_id, 200) && isStr(m.surf, 120) && isNum(m.generation) && isStr(m.provider_request_id, 200)
        && isStr(m.group_id, 200) && Array.isArray(m.items) && m.items.length > 0 && (m.items as unknown[]).every(isQuestionItem) ? (m as unknown as UpFrame) : null;
    case 'question.resolved':
      return op && isStr(m.question_id, 200) && isNum(m.generation) && typeof m.still_open === 'boolean'
        && ['accepted', 'timed_out', 'failed', 'canceled', 'answered_locally'].includes(m.outcome as string) ? (m as unknown as UpFrame) : null;
    case 'verify.result':
      return op && isStr(m.attempt_id, 200) && isStr(m.run_id, 200) && isNum(m.generation) && isStr(m.workspace_fingerprint, 200)
        && (m.exit_code === null || isNum(m.exit_code)) && typeof m.tail === 'string' && m.tail.length <= ERIDANI_LIMITS.verifyTailChars
        && typeof m.timed_out === 'boolean' && (m.stale_workspace === undefined || typeof m.stale_workspace === 'boolean') ? (m as unknown as UpFrame) : null;
    case 'worktrees.report':
      return op && Array.isArray(m.worktrees) && (m.worktrees as unknown[]).every((w) => isObj(w) && isStr(w.target, 64) && isStr(w.path, 4096)
        && typeof w.candidate === 'boolean' && Array.isArray(w.reasons)) ? (m as unknown as UpFrame) : null;
    case 'bye':
      return m as unknown as UpFrame;
    default:
      return null;
  }
}

function isQuestionItem(v: unknown): boolean {
  if (!isObj(v) || !isStr(v.id, 64) || !isStr(v.text, ERIDANI_LIMITS.questionTextChars)) return false;
  if (v.choices !== undefined && !(Array.isArray(v.choices) && v.choices.every((c) => isObj(c) && isStr(c.id, 64) && isStr(c.label, 500)))) return false;
  return v.multi === undefined || typeof v.multi === 'boolean';
}

function isRunsEntry(v: unknown): boolean {
  return isObj(v) && isStr(v.run_id, 200) && isNum(v.generation) && ['continue', 'stop', 'none', 'pause'].includes(v.desired as string)
    && (v.stop_mode === undefined || v.stop_mode === 'interrupt' || v.stop_mode === 'kill')
    && (v.verify === undefined || v.verify === null || isVerifyConfig(v.verify))
    && (v.surf === undefined || isStr(v.surf, 120))
    && (v.attempt === undefined || isInt(v.attempt, 1));
}

const VERIFY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function isVerifyConfig(v: unknown): v is RunVerifyConfig {
  return isObj(v) && typeof v.verify_id === 'string' && VERIFY_ID_RE.test(v.verify_id) && isInt(v.plan_revision);
}

const RUN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ENV_KEY_RE = /^ERIDANI_[A-Z0-9_]{1,64}$/;
/** A model name: `opus`, `claude-opus-5-5`, `gpt-5.6-sol`, `sonnet[1m]`. Never a flag, never a newline. */
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,79}$/;
/** A branch or base: git ref characters only, no leading dash, no `..`. */
export const BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\.lock$)[A-Za-z0-9._/-]{1,200}$/;
const isInt = (v: unknown, min = 0): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min;
const isExpiry = (v: unknown) => v === undefined || isNum(v) || (typeof v === 'string' && !Number.isNaN(Date.parse(v)));
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const noControl = (s: string) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s);
/**
 * Text typed into an agent's terminal (`input`): no C0 or C1 control
 * character except newline and tab. ESC, CSI (U+009B) and CR are what turn a
 * bracketed paste into keystrokes (M6, stage F).
 */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
export const isPasteSafe = (s: string) => !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(s);

/** Effectful commands: each must carry `expires_at` within the replay horizon (L11, stage F). */
export const EFFECTFUL_COMMANDS: ReadonlySet<string> = new Set(['spawn', 'input', 'answer', 'stop', 'verify', 'run.pause', 'run.resume', 'run.reopen', 'run.cleanup', 'automation.hold']);

/**
 * Validate a stage C command's body. Returns null when it is well formed,
 * else a short reason (sent back as a `rejected` outcome). Expiry, fences
 * and policy are checked later by the host; this is shape only.
 */
export function commandShapeError(m: Record<string, unknown>): string | null {
  if (!isExpiry(m.expires_at)) return 'bad expires_at';
  if (m.origin !== undefined && !['human', 'automation'].includes(m.origin as string)) return 'bad input origin';
  if (m.automation_hold !== undefined && typeof m.automation_hold !== 'boolean') return 'bad automation hold';
  if (m.automation_hold_revision !== undefined && !isInt(m.automation_hold_revision)) return 'bad automation hold revision';
  if (m.plan_revision !== undefined && !isInt(m.plan_revision)) return 'bad plan_revision';
  switch (m.t) {
    case 'spawn': {
      if (!isStr(m.run_id, 128) || !RUN_ID_RE.test(m.run_id)) return 'bad run_id';
      if (!isInt(m.generation) || !isInt(m.attempt, 1)) return 'bad generation/attempt';
      if (!(HARNESSES as readonly unknown[]).includes(m.harness)) return 'unsupported harness';
      if (m.harness === 'agy' && m.execution === 'managed') return 'agy has no managed sessions';
      if (!isStr(m.model, 80) || !MODEL_RE.test(m.model)) return 'bad model';
      const t = m.target;
      if (!isObj(t) || !isStr(t.id, 64) || !isStr(t.branch, 200) || !BRANCH_RE.test(t.branch)) return 'bad target';
      if (t.base !== undefined && !(isStr(t.base, 200) && BRANCH_RE.test(t.base))) return 'bad base';
      if (t.repo !== undefined && !isStr(t.repo, 1024)) return 'bad repo';
      if (typeof m.prompt !== 'string' || m.prompt.length > ERIDANI_LIMITS.promptInChars || m.prompt.includes('\u0000')) return 'bad prompt';
      if (m.title !== undefined && !(isStr(m.title, 200) && noControl(m.title) && !/[\r\n]/.test(m.title))) return 'bad title';
      if (m.group !== undefined && !(isStr(m.group, 100) && noControl(m.group) && !/[\r\n]/.test(m.group))) return 'bad group';
      if (m.task_id !== undefined && !(isStr(m.task_id, 128) && RUN_ID_RE.test(m.task_id))) return 'bad task_id';
      if (m.verify !== undefined && m.verify !== null && !isVerifyConfig(m.verify)) return 'bad verify';
      if (m.migration !== undefined && m.migration !== null) {
        const mg = m.migration;
        if (!isObj(mg) || !isInt(mg.number, 1) || !isStr(mg.dir, 200) || !noControl(mg.dir) || /[\r\n]/.test(mg.dir)) return 'bad migration';
      }
      if (m.execution !== undefined && m.execution !== 'managed') return 'bad execution';
      if (m.effort !== undefined && !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(m.effort as string)) return 'bad effort';
      if (m.permission_profile !== undefined && !['read-only', 'workspace-write'].includes(m.permission_profile as string)) return 'bad permission_profile';
      if (m.share !== undefined && typeof m.share !== 'boolean') return 'bad share';
      if (m.role !== undefined && !RUN_ROLES.includes(m.role as RunRole)) return 'bad role';
      if (m.mode !== undefined && !SPAWN_MODES.includes(m.mode as SpawnMode)) return 'bad mode';
      if (m.resume_session_id !== undefined && !(typeof m.resume_session_id === 'string' && RESUME_SESSION_ID_RE.test(m.resume_session_id))) return 'bad resume_session_id';
      if (m.run_token !== undefined && !(isStr(m.run_token, 512) && /^[\x21-\x7e]+$/.test(m.run_token))) return 'bad run_token';
      if (m.env !== undefined) {
        if (!isObj(m.env) || Object.keys(m.env).length > 32) return 'bad env';
        for (const [k, v] of Object.entries(m.env)) {
          if (!ENV_KEY_RE.test(k) || typeof v !== 'string' || v.length > 4096 || !noControl(v) || /[\r\n]/.test(v)) return `env ${k.slice(0, 40)} refused (ERIDANI_* only, one line)`;
        }
      }
      return null;
    }
    case 'input':
      if (!isStr(m.surf, 120) || !isInt(m.incarnation) || !isStr(m.run_id, 128) || !isInt(m.generation)) return 'bad fence';
      if (m.mode !== 'queue' && m.mode !== 'steer' && m.mode !== 'direct') return 'bad mode';
      if (m.mode === 'direct' && (m.origin !== 'human' || m.automation_hold !== true || !isInt(m.automation_hold_revision))) return 'direct input requires a revisioned human automation hold';
      if (typeof m.text !== 'string' || !m.text.trim() || m.text.length > ERIDANI_LIMITS.promptInChars) return 'bad text';
      if (!isPasteSafe(m.text)) return 'text may not contain control characters (only newline and tab)';
      // A leading `/` is a slash command and `!` is Claude Code's shell mode: input is a message, never either.
      if (/^[/!]/.test(m.text.trimStart())) return 'text may not start with "/" or "!"';
      if (m.model !== undefined && !(isStr(m.model, 80) && /^[A-Za-z0-9._:\[\]-]+$/.test(m.model as string))) return 'bad model';
      return null;
    case 'answer':
      if (!isStr(m.question_id, 200) || !isStr(m.provider_request_id, 200)) return 'bad question';
      if (!Array.isArray(m.answers) || !m.answers.length || m.answers.length > 16) return 'bad answers';
      for (const a of m.answers as unknown[]) {
        if (!isObj(a) || !isStr(a.item_id, 64)) return 'bad answer item';
        if (a.choice_ids !== undefined && !(Array.isArray(a.choice_ids) && a.choice_ids.length <= 32 && a.choice_ids.every((c) => isStr(c, 64)))) return 'bad choice_ids';
        if (a.text !== undefined && !(typeof a.text === 'string' && a.text.length <= 4000)) return 'bad answer text';
        if (!a.choice_ids?.length && !(typeof a.text === 'string' && a.text.trim())) return 'empty answer';
      }
      return null;
    case 'automation.hold':
      if (!isStr(m.run_id, 128) || !RUN_ID_RE.test(m.run_id) || !isInt(m.generation) || typeof m.held !== 'boolean' || !isInt(m.automation_hold_revision) || m.origin !== 'human') return 'bad automation hold';
      if (m.surf !== undefined && !isStr(m.surf, 120) || m.incarnation !== undefined && !isInt(m.incarnation, 1)) return 'bad automation hold fence';
      return null;
    case 'run.cleanup':
      if (!isStr(m.run_id, 128) || !RUN_ID_RE.test(m.run_id) || !isInt(m.generation)) return 'bad cleanup run';
      if (m.scope !== undefined && m.scope !== 'finished_run' && m.scope !== 'retired_planner') return 'bad cleanup scope';
      if (m.scope !== 'retired_planner' && !['completed', 'stopped', 'capped', 'failed'].includes(m.terminal_state as string)) return 'bad terminal_state';
      if (!Array.isArray(m.surfaces) || !m.surfaces.length || m.surfaces.length > 128) return 'bad cleanup surfaces';
      if (!m.surfaces.every((surface) => isObj(surface) && isStr(surface.surf, 120) && isInt(surface.incarnation, 1) && isInt(surface.generation) && surface.generation <= (m.generation as number))) return 'bad cleanup fence';
      if (m.scope === 'retired_planner') {
        const worker = m.handoff_to;
        if (m.terminal_state !== undefined || m.surfaces.length !== 1 || !isObj(worker) || !isStr(worker.surf, 120) || !isInt(worker.incarnation, 1) || !isInt(worker.generation) || worker.generation > (m.generation as number) || worker.surf === (m.surfaces[0] as Record<string, unknown>).surf) return 'bad planner handoff fence';
      } else if (m.handoff_to !== undefined) return 'bad cleanup scope';
      return new Set(m.surfaces.map((surface) => (surface as Record<string, unknown>).surf)).size === m.surfaces.length ? null : 'duplicate cleanup surface';
    case 'run.pause':
    case 'run.resume':
    case 'run.reopen':
      return isStr(m.surf, 120) && isInt(m.incarnation) && isStr(m.run_id, 128) && isInt(m.generation) ? null : 'bad fence';
    case 'stop':
      if (!isStr(m.surf, 120) || !isInt(m.incarnation) || !isStr(m.run_id, 128) || !isInt(m.generation)) return 'bad fence';
      return m.mode === 'interrupt' || m.mode === 'kill' ? null : 'bad mode';
    case 'verify':
      if (!isStr(m.attempt_id, 200) || !isStr(m.run_id, 128) || !isInt(m.generation)) return 'bad attempt';
      if (!isInt(m.turn_seq) || !isInt(m.plan_revision) || !isStr(m.verify_id, 64) || !/^[A-Za-z0-9._-]+$/.test(m.verify_id)) return 'bad verify';
      return null;
    case 'terminal.focus':
      // Not effectful on the run, but short-lived: a focus nobody waits for any more is refused.
      if (m.expires_at === undefined) return 'expires_at required';
      if (!isStr(m.surf, 120) || !isStr(m.run_id, 128) || !isInt(m.generation)) return 'bad fence';
      return null;
    case 'ci.status':
      // Read-only and short-lived: a poll nobody waits for any more is refused.
      if (m.expires_at === undefined) return 'expires_at required';
      if (!isStr(m.run_id, 128) || !isInt(m.generation)) return 'bad fence';
      if (!isStr(m.branch, 200) || !/^(?!-)[A-Za-z0-9._/-]+$/.test(m.branch) || m.branch.includes('..')) return 'bad branch';
      if (m.turn_seq !== undefined && m.turn_seq !== null && !isInt(m.turn_seq)) return 'bad turn_seq';
      if (m.log_lines !== undefined && !(isInt(m.log_lines) && m.log_lines >= 0 && m.log_lines <= 200)) return 'bad log_lines';
      if (m.target !== undefined && m.target !== null && !(isStr(m.target, 64) && /^[A-Za-z0-9._-]+$/.test(m.target))) return 'bad target';
      return null;
    case 'run.changes':
      // Read-only and short-lived: an answer nobody waits for any more is refused.
      if (m.expires_at === undefined) return 'expires_at required';
      if (!isStr(m.run_id, 128) || !isInt(m.generation)) return 'bad fence';
      if (!isStr(m.branch, 200) || !/^(?!-)[A-Za-z0-9._/-]+$/.test(m.branch) || m.branch.includes('..')) return 'bad branch';
      if (m.base !== undefined && m.base !== null && !(isStr(m.base, 200) && /^(?!-)[A-Za-z0-9._/-]+$/.test(m.base) && !m.base.includes('..'))) return 'bad base';
      if (m.turn_seq !== undefined && m.turn_seq !== null && !isInt(m.turn_seq)) return 'bad turn_seq';
      if (m.max_chars !== undefined && !(isInt(m.max_chars) && m.max_chars >= 1000 && m.max_chars <= 200000)) return 'bad max_chars';
      if (m.target !== undefined && m.target !== null && !(isStr(m.target, 64) && /^[A-Za-z0-9._-]+$/.test(m.target))) return 'bad target';
      return null;
    case 'pr.merge':
    case 'pr.update_branch':
      // Effectful but short-lived: a click nobody waits for any more is refused.
      if (m.expires_at === undefined) return 'expires_at required';
      if (!isStr(m.run_id, 128) || !isInt(m.generation)) return 'bad fence';
      if (!isStr(m.branch, 200) || !/^(?!-)[A-Za-z0-9._/-]+$/.test(m.branch) || m.branch.includes('..')) return 'bad branch';
      if (typeof m.head_sha !== 'string' || !/^[0-9a-f]{40}$/.test(m.head_sha)) return 'bad head_sha';
      if (m.target !== undefined && m.target !== null && !(isStr(m.target, 64) && /^[A-Za-z0-9._-]+$/.test(m.target))) return 'bad target';
      return null;
    case 'worktrees.scan':
      // Not effectful, but short-lived (2 min): a scan nobody waits for any more is refused.
      if (m.expires_at === undefined) return 'expires_at required';
      if (!isStr(m.run_id, 128) || !isInt(m.generation)) return 'bad fence';
      if (m.branch !== undefined && m.branch !== null && !isStr(m.branch, 200)) return 'bad branch';
      if (m.turn_seq !== undefined && m.turn_seq !== null && !isInt(m.turn_seq)) return 'bad turn_seq';
      if ((m.tool === undefined) !== (m.session_id === undefined)) return 'tool and session_id go together';
      if (m.tool !== undefined && !(typeof m.tool === 'string' && SESSION_TOOLS.has(m.tool))) return 'bad tool';
      if (m.session_id !== undefined && !(isStr(m.session_id, 200) && /^[A-Za-z0-9._:-]+$/.test(m.session_id))) return 'bad session_id';
      return null;
    case 'target.setup':
      // Long-running but not durable: a setup nobody waits for any more is refused.
      if (m.expires_at === undefined) return 'expires_at required';
      if (!isStr(m.repo, 1000) || !/^(?:\/|[A-Za-z]:[\\/])/.test(m.repo) || !noControl(m.repo) || /[\r\n]/.test(m.repo)) return 'repo: an absolute path on the host';
      if (m.target_id !== undefined && m.target_id !== null && !(typeof m.target_id === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(m.target_id))) return 'target_id: letters, digits, . _ - (≤64)';
      if (m.harness !== undefined && m.harness !== null && m.harness !== 'claude' && m.harness !== 'codex') return 'harness: claude, codex or null';
      if (m.model !== undefined && m.model !== null && !(isStr(m.model, 80) && MODEL_RE.test(m.model))) return 'bad model';
      if (typeof m.confirm !== 'boolean') return 'confirm: true or false';
      if (m.confirm ? !isObj(m.target) : m.target !== undefined && m.target !== null) return m.confirm ? 'confirm needs the proposed target' : 'target only with confirm';
      return null;
    default:
      return null; // a kind this module does not describe: its handler validates it
  }
}

// ── Digest input ───────────────────────────────────────────────────────────

const ENVELOPE_KEYS = new Set(['v', 'id', 'conn_epoch', 'at', 'op_id', 'digest']);

/** The part of a frame its digest covers: everything except envelope and identity fields. */
export function semanticPayload(frame: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(frame)) if (!ENVELOPE_KEYS.has(k) && v !== undefined) out[k] = v;
  return out;
}

/**
 * JSON with object keys sorted at every level and no whitespace. Python's
 * `json.dumps(x, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`
 * produces the same bytes for the strings, integers, booleans and nulls these
 * frames carry.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).filter((k) => (value as Record<string, unknown>)[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
}

// ── Sizes and chunking ─────────────────────────────────────────────────────

/** UTF-8 byte length without Buffer or TextEncoder (pure). */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/** Cut text to at most `max` characters (code points), saying whether anything was cut. */
export function truncateText(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const points = Array.from(text);
  if (points.length <= max) return { text, truncated: false };
  return { text: points.slice(0, max).join(''), truncated: true };
}

/**
 * Split items into parts whose serialized size stays under `maxBytes` each
 * (`overhead` accounts for the rest of the frame). An item larger than the
 * budget travels alone; the caller bounds item size.
 */
export function chunkItems<T>(items: T[], maxBytes: number, overhead = 1024): T[][] {
  const parts: T[][] = [];
  let cur: T[] = [];
  let size = overhead;
  for (const item of items) {
    const n = utf8Length(JSON.stringify(item)) + 1;
    if (cur.length && size + n > maxBytes) {
      parts.push(cur);
      cur = [];
      size = overhead;
    }
    cur.push(item);
    size += n;
  }
  if (cur.length || !parts.length) parts.push(cur);
  return parts;
}

/** Reassemble chunked parts on the receiving side (the fake Eridani uses it). Null until all n parts are in. */
export function assembleParts<T>(parts: Array<{ part: Part; items: T[] }>): T[] | null {
  if (!parts.length) return null;
  const n = parts[0].part.n;
  const byIndex = new Map(parts.map((p) => [p.part.i, p.items]));
  if (byIndex.size !== n) return null;
  const out: T[] = [];
  for (let i = 1; i <= n; i++) {
    const items = byIndex.get(i);
    if (!items) return null;
    out.push(...items);
  }
  return out;
}
