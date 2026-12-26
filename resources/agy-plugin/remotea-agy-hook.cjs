// remotea-plugin-version: 5
// remotea plugin for the Antigravity CLI (agy) — tells remotea which conversation
// each pane holds and when a turn starts and ends, so the pane reads working or
// idle and a restored tab can reopen the conversation with `agy --conversation`.
// Auto-installed by remotea to ~/.gemini/config/plugins/remotea/. Does nothing outside
// a remotea pane.
//
// agy runs it as `node remotea-agy-hook.cjs <Event>` from this directory (a hook's
// working directory is the folder holding its hooks.json). The command carries
// no path and no quotes on purpose: agy 1.4 hands a quoted argument to node with
// its quotes still on, so `node "C:\...\x.cjs"` cannot be found.
//
// Registered for three events, each reported to remotea as the `hook.event` its
// other agents send:
//   SessionStart   a NEW conversation; does not fire on `--conversation <id>`
//   PreInvocation  before each model call. The first of a turn (`invocationNum`
//                  0) is the prompt being sent: reported as UserPromptSubmit.
//                  It is also the first sign of life of a resumed conversation,
//                  and of one switched to with /resume.
//   Stop           the turn ended: reported as Stop.
//
// Checked on agy 1.6.4 (Linux), in print mode and in the terminal UI:
//   - every payload carries `conversationId` and `rootConversationId` (equal
//     for the conversation the user is in), `cwd`, `lastUserInput`;
//   - a turn with one tool call fired PreInvocation 0, PreInvocation 1, then
//     one Stop with `continuationActive: false`, `fullyIdle: true`;
//   - a turn that stopped at a tool permission no one could answer (print
//     mode) fired no Stop at all. agy has no hook for a permission prompt, so
//     a pane waiting on one keeps reading working.
// agy waits for every hook and expects a JSON object on stdout, so this always
// prints `{}` and never takes long: one pipe round trip, bounded.
'use strict';

const net = require('net');

/** Mirrors AGY_CONVERSATION_ID_RE in remotea's src/main/agy-resume.ts. */
const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** agy's payload is a few hundred bytes; anything past this is not one. */
const MAX_STDIN = 1024 * 1024;
const STDIN_DEADLINE_MS = 1000;
const PIPE_DEADLINE_MS = 1500;
/** The prompt remotea keeps for a turn; the same cut remotea-hook.js makes. */
const MAX_PROMPT = 16000;
/** Hook processes race to remotea, which orders their reports by when each fired. */
const firedAt = Date.now();

const env = process.env;
const event = process.argv[2] || '';
let finished = false;

/** The answer agy expects, then leave — after the write has gone out. */
function finish() {
  if (finished) return;
  finished = true;
  process.stdout.write('{}', () => process.exit(0));
}

/**
 * Only a pane of THIS remotea: it always exports REMOTEA=1 and REMOTEA_PIPE beside the
 * surface id. Another app also named wmux sets a surface id and neither of
 * those (#282), and agy started anywhere else has no surface id at all.
 */
function inRemoteaPane(e) {
  return !!e.REMOTEA_SURFACE_ID && (e.REMOTEA === '1' || !!e.REMOTEA_PIPE);
}

/**
 * What to tell remotea about this hook run, or null for nothing.
 * PreInvocation fires before EVERY model call of a turn; only the first
 * (`invocationNum` 0, or absent) starts one. A Stop that agy is about to
 * continue from is not the end of the turn. A subagent's conversation (its
 * root is another conversation) is not the one the pane holds.
 */
function frameFor(raw, fired) {
  let data;
  try { data = JSON.parse(raw); } catch { return null; }
  if (!data || typeof data !== 'object') return null;
  const id = data.conversationId;
  if (typeof id !== 'string' || !CONVERSATION_ID_RE.test(id)) return null;
  if (typeof data.rootConversationId === 'string' && data.rootConversationId && data.rootConversationId !== id) return null;
  if (fired === 'SessionStart') return { event: 'SessionStart', sessionId: id };
  if (fired === 'PreInvocation') {
    if (Number(data.invocationNum || 0) > 0) return null;
    const frame = { event: 'UserPromptSubmit', sessionId: id };
    if (typeof data.lastUserInput === 'string' && data.lastUserInput) frame.prompt = data.lastUserInput.slice(0, MAX_PROMPT);
    return frame;
  }
  if (fired === 'Stop') return data.continuationActive === true ? null : { event: 'Stop', sessionId: id };
  return null;
}

/** The folder agy is working in, when the payload names one. */
function cwdOf(raw) {
  try {
    const cwd = JSON.parse(raw).cwd;
    return typeof cwd === 'string' && cwd.length <= 4096 ? cwd : undefined;
  } catch { return undefined; }
}

/**
 * Where to send the report: remotea's named pipe, or — in a pane whose shell runs
 * elsewhere (a devcontainer, a remotea session in WSL) — the TCP endpoint in
 * REMOTEA_REMOTE, with its own token, the transport remotea-hook.js also speaks.
 */
function endpoint(e) {
  const m = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec((e.REMOTEA_REMOTE || '').trim());
  if (m) return { connect: { host: m[1], port: Number(m[2]) }, token: e.REMOTEA_REMOTE_TOKEN || '' };
  const instance = (e.REMOTEA_INSTANCE || '').trim();
  return {
    connect: { path: e.REMOTEA_PIPE || '\\\\.\\pipe\\remotea' + (instance ? '-' + instance : '') },
    token: e.REMOTEA_PIPE_TOKEN || '',
  };
}

function report(what, cwd) {
  const target = endpoint(env);
  const params = { surfaceId: env.REMOTEA_SURFACE_ID, event: what.event, provider: 'agy', sessionId: what.sessionId, at: firedAt };
  if (cwd) params.cwd = cwd;
  if (what.prompt) params.prompt = what.prompt;
  const frame = JSON.stringify({
    method: 'hook.event',
    params,
    id: 1,
    token: target.token,
  });
  const client = net.connect(target.connect, () => client.write(frame + '\n'));
  const deadline = setTimeout(() => { client.destroy(); finish(); }, PIPE_DEADLINE_MS);
  // The reply is the signal to leave; its content changes nothing here.
  client.on('data', () => { clearTimeout(deadline); client.destroy(); finish(); });
  client.on('error', () => { clearTimeout(deadline); finish(); });
  // A connection closed with no reply will never send one.
  client.on('close', () => { clearTimeout(deadline); finish(); });
}

if (require.main === module) {
  if (!inRemoteaPane(env) || (event !== 'SessionStart' && event !== 'PreInvocation' && event !== 'Stop')) {
    finish();
  } else {
    let raw = '';
    let ended = false;
    const onEnd = () => {
      if (ended) return;
      ended = true;
      clearTimeout(stdinTimer);
      process.stdin.pause();
      const what = frameFor(raw, event);
      if (what) report(what, cwdOf(raw)); else finish();
    };
    const stdinTimer = setTimeout(onEnd, STDIN_DEADLINE_MS);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { if (raw.length < MAX_STDIN) raw += chunk; });
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onEnd);
  }
}

module.exports = { frameFor, inRemoteaPane, endpoint };
