// The Claude Code hook-entry builders, as the Grok builder (grok-context.ts)
// takes them. They are pure and live in src/shared/claude-hooks.ts; the session
// server installs them on a host.
export { applyRemoteaHooks, remoteaEventHookCommand } from '../shared/claude-hooks';
