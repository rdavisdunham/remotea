/**
 * Terminals open on remote hosts only, and the store adds no terminal that
 * names no host. A test store built from slices spreads this in to get what
 * every running app with a terminal has: a default host.
 */
export const DEFAULT_HOST_SPEC = 'remote:test-host';
export const DEFAULT_HOST = { workspacePrefs: { defaultShell: DEFAULT_HOST_SPEC } };
