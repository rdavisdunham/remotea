// ─── Qwen Code resume, main side ─────────────────────────────────────────────
//
// The fifth provider beside Claude (#186), Codex (#261), OpenCode (#290) and
// agy. Qwen Code's hooks are Claude Code's hooks in all but name — same events,
// same snake_case payload, `session_id` on every one — so the handle arrives the
// way Claude's does: remotea-hook.js reads it off the payload and `handleHookEvent`
// records it, tagged `provider: 'qwen'` because qwen-context.ts registers every
// Qwen hook with `--provider qwen`. Restore types `qwen --resume <id>`.
//
// Same shape as claude-resume.ts on purpose.

import { SurfaceId } from '../shared/types';
import { mapSurfaces } from './claude-resume';

/**
 * Qwen Code session ids are UUIDs, and Qwen itself only accepts the strict
 * v1-5 form from a caller (`cli/src/config/session-id.ts`). Strict here too:
 * the value arrives over the pipe and ends up on a restored pane's command
 * line, and a subagent's internal `<uuid>-agent-<name>` id must never stand in
 * for the session the user is actually in.
 */
export const QWEN_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function isValidQwenSessionId(id: unknown): id is string {
  return typeof id === 'string' && QWEN_SESSION_ID_RE.test(id);
}

/**
 * `undefined` from the lookup means "no opinion" and keeps what the persisted
 * copy already had: a restored Qwen that has not reported yet must not lose its
 * handle to the first auto-save.
 */
export function stampQwenSessionIds<T>(tree: T, lookup: (id: SurfaceId) => string | null | undefined): T {
  return mapSurfaces(tree, surface => {
    if (surface.type !== 'terminal') return surface;
    const found = lookup(surface.id as SurfaceId);
    if (found === undefined) return surface;
    const next = isValidQwenSessionId(found) ? found.toLowerCase() : undefined;
    if (next === surface.qwenSessionId) return surface;
    if (next) return { ...surface, qwenSessionId: next };
    const rest = { ...surface };
    delete rest.qwenSessionId;
    return rest;
  });
}
