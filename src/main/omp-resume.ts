// ─── Omp resume, main side ───────────────────────────────────────────────────
//
// The fourth provider beside Claude (#186), Codex (#261), and OpenCode (#290).
// The handle comes from remotea's own omp extension, which sees session events
// and calls `remotea report-session <path> --provider omp`; restore launches
// `omp --resume <path>`. Same shape as opencode-resume.ts / codex-resume.ts
// on purpose — one stamp per provider, mutually exclusive through
// agent-session-persistence.ts.

import type { SurfaceId } from '../shared/types';
import { mapSurfaces } from './claude-resume';

/**
 * An omp session identifier must be a real absolute path to a .jsonl session transcript.
 * Bare session IDs are deliberately not accepted to avoid cross-profile / cross-directory
 * mis-matching and to guarantee exact session restore.
 *
 * Legitimate filesystem characters (spaces, &, ', $, unicode) are permitted because
 * shell quoting handles them safely on command construction. Dangerous control
 * characters (null bytes, newlines) and path traversal are rejected.
 */
export function isValidOmpSessionId(id: unknown): id is string {
  if (typeof id !== 'string' || id.length === 0 || id.length > 4096) return false;
  // Reject control characters
  if (/[\0\r\n]/.test(id)) return false;

  // Must end with .jsonl
  if (!id.toLowerCase().endsWith('.jsonl')) return false;

  // Reject directory traversal segments
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(id)) return false;

  // Must be an absolute path (Windows drive letter C:\, UNC \\server, or POSIX /)
  const isWindowsAbsolute = /^[a-zA-Z]:[\\/]/.test(id) || /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/.test(id);
  const isPosixAbsolute = id.startsWith('/');

  return isWindowsAbsolute || isPosixAbsolute;
}

/**
 * `undefined` from the lookup means "no opinion" and keeps what the persisted
 * copy already had: a restored omp pane that has not reported yet must not
 * lose its handle to the first auto-save.
 */
export function stampOmpSessionIds<T>(tree: T, lookup: (id: SurfaceId) => string | null | undefined): T {
  return mapSurfaces(tree, surface => {
    if (surface.type !== 'terminal') return surface;
    const found = lookup(surface.id as SurfaceId);
    if (found === undefined) return surface;
    const next = isValidOmpSessionId(found) ? found : undefined;
    if (next === surface.ompSessionId) return surface;
    if (next) return { ...surface, ompSessionId: next };
    const rest = { ...surface };
    delete rest.ompSessionId;
    return rest;
  });
}
