/**
 * `remotea login` and `remotea devices list|remove` (Simple Connections PR 2).
 *
 * `remotea login` pairs this server with Eridani using the device-approval
 * flow (no setup code, link key, or MCP key to paste). Existing `targets` in
 * `eridani.json` are always preserved.
 */
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import {
  ERIDANI_TOKEN_FILE,
  ensureServerId,
  loadConfig,
  loadEridaniConfig,
  readEridaniFile,
  saveEridaniConfig,
  writeEridaniToken,
} from './config';
import { ERIDANI_MCP_KEY_FILE, writePrivate } from './eridani-mcp';
import { readLinkStatus } from './eridani-link';
import { serverVersion } from './eridani-runtime';
import { getTailscaleSelf, type TailscaleExec } from './tailscale';
import { DeviceStore } from './devices';

export const DEFAULT_ERIDANI_ORIGIN = 'https://app.eridani.app';

export interface LoginOptions {
  url: string;
  machine: string;
  noOpen: boolean;
  json: boolean;
}

export interface LoginDeps {
  fetch?: typeof fetch;
  tailscaleExec?: TailscaleExec;
  openBrowser?: (url: string) => void;
  write?: (text: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollLimit?: number;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function defaultOpenBrowser(url: string): void {
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && process.platform === 'linux') return;
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    execFile(cmd, args, () => {});
  } catch {
    /* headless or no browser available */
  }
}

export function resolveEridaniOrigin(dir: string, explicit?: string): string {
  const existing = readEridaniFile(dir);
  const raw = explicit
    || process.env.REMOTEA_ERIDANI_URL
    || (typeof existing.webUrl === 'string' && existing.webUrl ? existing.webUrl : '')
    || DEFAULT_ERIDANI_ORIGIN;
  const u = new URL(raw.trim());
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(u.hostname))) {
    throw new Error('Eridani URL must use https:// (or http:// on loopback)');
  }
  return u.origin;
}

export function parseLoginArgs(dir: string, args: string[]): LoginOptions {
  let urlArg: string | undefined;
  let machine = os.hostname();
  let noOpen = false;
  let json = false;
  const existing = loadEridaniConfig(dir);
  if (existing?.machine) machine = existing.machine;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--url') {
      urlArg = args[++i];
      if (!urlArg) throw new Error('--url needs a value');
    } else if (a === '--machine') {
      machine = args[++i] ?? '';
      if (!machine.trim()) throw new Error('--machine needs a value');
    } else if (a === '--no-open') {
      noOpen = true;
    } else if (a === '--json') {
      json = true;
    } else if (a === '-h' || a === '--help') {
      throw new Error('usage: remotea login [--url <https://app.eridani.app>] [--machine <name>] [--no-open] [--json]');
    } else {
      throw new Error(`unknown option ${a} (usage: remotea login [--url <origin>] [--machine <name>] [--no-open] [--json])`);
    }
  }
  return { url: resolveEridaniOrigin(dir, urlArg), machine: machine.trim().slice(0, 100), noOpen, json };
}

interface StartResponse {
  device_code: string;
  user_code: string;
  verification_url: string;
  expires_at: string;
  interval_seconds?: number;
}

interface CollectResponse {
  status: 'pending' | 'approved';
  interval_seconds?: number;
  device_id?: string;
  link_url?: string;
  mcp_url?: string;
  web_url?: string;
  link_key?: string;
  mcp_key?: string;
}

export async function loginCommand(dir: string, args: string[], deps: LoginDeps = {}): Promise<number> {
  const opts = parseLoginArgs(dir, args);
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const write = deps.write ?? ((s: string) => process.stdout.write(s));
  const sleep = deps.sleep ?? realSleep;
  const openBrowser = deps.openBrowser ?? defaultOpenBrowser;
  const ua = `remotea-server/${serverVersion()}`;
  const serverCfg = loadConfig(dir);
  const serverId = ensureServerId(dir);
  const ts = await getTailscaleSelf(deps.tailscaleExec);

  const startRes = await fetchFn(`${opts.url}/api/v1/auth/device/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': ua },
    body: JSON.stringify({
      kind: 'server',
      name: opts.machine,
      machine_id: serverId,
      tailscale_node_id: ts?.nodeId ?? null,
      tailscale_dns_name: ts?.dnsName || null,
      port: serverCfg.port,
    }),
  });
  if (!startRes.ok) {
    const text = await startRes.text().catch(() => '');
    throw new Error(`Could not start sign-in with Eridani (${startRes.status}): ${text.slice(0, 200)}`);
  }
  const started = (await startRes.json()) as StartResponse;
  if (!opts.json) {
    write(`Open this link in your browser to add "${opts.machine}" to Eridani:\n\n`);
    write(`  ${started.verification_url}\n\n`);
    write(`Code: ${started.user_code}\n`);
    if (ts) write(`Tailscale: ${ts.dnsName || ts.nodeId}\n`);
    write(`Waiting for approval…\n`);
  }
  if (!opts.noOpen) openBrowser(started.verification_url);

  const intervalMs = Math.max(1, started.interval_seconds ?? 2) * 1000;
  const maxPolls = deps.pollLimit ?? 320; // ~10.5 min
  let collected: CollectResponse | null = null;
  for (let i = 0; i < maxPolls; i++) {
    await sleep(intervalMs);
    const pollRes = await fetchFn(`${opts.url}/api/v1/auth/device/collect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': ua },
      body: JSON.stringify({ device_code: started.device_code }),
    });
    if (!pollRes.ok) {
      let message = `Sign-in failed (${pollRes.status})`;
      try {
        const body = (await pollRes.json()) as { error?: { message?: string } };
        if (body?.error?.message) message = body.error.message;
      } catch {
        /* keep generic */
      }
      throw new Error(message);
    }
    const body = (await pollRes.json()) as CollectResponse;
    if (body.status === 'approved') {
      collected = body;
      break;
    }
  }
  if (!collected || !collected.link_key || !collected.link_url) {
    throw new Error('Timed out waiting for approval. Run `remotea login` again.');
  }

  writeEridaniToken(dir, collected.link_key);
  const mcpKeyFile = path.join(dir, ERIDANI_MCP_KEY_FILE);
  if (collected.mcp_key) writePrivate(mcpKeyFile, collected.mcp_key + '\n');

  // Preserve any existing keys in eridani.json (especially `targets`).
  const current = readEridaniFile(dir);
  const savedTargets = Array.isArray(current.targets) ? current.targets : [];
  saveEridaniConfig(dir, {
    enabled: true,
    url: collected.link_url,
    machine: opts.machine,
    collector: (current.collector === 'parity' || current.collector === 'authoritative' || current.collector === 'off')
      ? current.collector
      : 'authoritative',
    collector_scope: current.collector_scope === 'all' ? 'all' : 'remotea',
    webUrl: collected.web_url || opts.url,
    mcpUrl: collected.mcp_url || `${opts.url}/api/v1/external/mcp/`,
    mcpKeyFile: ERIDANI_MCP_KEY_FILE,
    everLinked: true,
    ...(collected.device_id ? { deviceId: collected.device_id } : {}),
  } as Parameters<typeof saveEridaniConfig>[1]);

  // Wait briefly for the running service to pick up the new link.
  let linkReady = false;
  if (deps.pollLimit === undefined) {
    const deadline = (deps.now ?? Date.now)() + 10_000;
    while ((deps.now ?? Date.now)() < deadline) {
      const st = readLinkStatus(dir);
      if (st?.enabled && st.state === 'ready' && st.url === collected.link_url) {
        linkReady = true;
        break;
      }
      await sleep(500);
    }
  }

  const summary = {
    ok: true,
    deviceId: collected.device_id ?? null,
    machine: opts.machine,
    url: collected.link_url,
    tokenFile: path.join(dir, ERIDANI_TOKEN_FILE),
    targetsKept: savedTargets.length,
    linkReady,
  };
  if (opts.json) {
    write(JSON.stringify(summary, null, 2) + '\n');
  } else {
    write(`\nAdded "${opts.machine}" to Eridani.\n`);
    if (savedTargets.length) write(`Kept ${savedTargets.length} existing target(s) in eridani.json.\n`);
    write(linkReady ? 'Link is connected.\n' : 'Saved credentials; the running server will connect in a moment.\n');
  }
  return 0;
}

export function devicesCommand(dir: string, args: string[], write: (s: string) => void = (s) => process.stdout.write(s)): number {
  const store = new DeviceStore(dir);
  const sub = args[0] ?? 'list';
  const json = args.includes('--json');
  if (sub === 'list') {
    const list = store.list();
    if (json) {
      write(JSON.stringify(list, null, 2) + '\n');
      return 0;
    }
    if (!list.length) {
      write('no approved Tailscale devices cached\n');
      return 0;
    }
    for (const d of list) {
      write(`${d.kind.padEnd(6)} ${d.name.padEnd(24)} ${d.tailscale_node_id}  ${d.tailscale_dns_name ?? ''}\n`);
    }
    return 0;
  }
  if (sub === 'remove') {
    const target = args[1];
    if (!target) throw new Error('usage: remotea devices remove <name-or-id>');
    const removed = store.removeLocal(target);
    if (!removed) throw new Error(`no cached device matches "${target}"`);
    if (json) write(JSON.stringify({ removed }, null, 2) + '\n');
    else write(`removed ${removed.name} (${removed.tailscale_node_id}); any open Tailscale connection will be closed\n`);
    return 0;
  }
  throw new Error('usage: remotea devices list [--json] | remove <name-or-id>');
}
