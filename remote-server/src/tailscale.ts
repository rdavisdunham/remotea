/**
 * Tailscale identity helpers for Simple Connections (app → server and server → Eridani).
 *
 * Uses `tailscale status --json` (`Self.ID` is the stable node ID string) and
 * `tailscale whois --json <ip>` (`Node.StableID` — NOT numeric `Node.ID`,
 * `Node.User` matching `Self.UserID`, `Node.Tags` empty/null, `Node.Name` with
 * trailing dot stripped). Fails closed (returns null) whenever tailscale is
 * absent, errors, times out, or produces unexpected JSON.
 */
import { execFile } from 'child_process';

export interface TailscaleSelf {
  nodeId: string;
  userId: string;
  hostname: string;
  dnsName: string;
  tags: string[];
}

export interface TailscaleWhois {
  nodeId: string;
  userId: string;
  name: string;
  dnsName: string;
  tags: string[];
}

export type TailscaleExec = (args: string[], timeoutMs: number) => Promise<string | null>;

const DEFAULT_TIMEOUT_MS = 5_000;
const SELF_CACHE_MS = 60_000;

export const defaultTailscaleExec: TailscaleExec = (args, timeoutMs) =>
  new Promise((resolve) => {
    execFile('tailscale', args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      resolve(stdout);
    });
  });

export function stripDnsDot(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\.$/, '').toLowerCase() : '';
}

export function normalizeIp(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

export function isLoopbackIp(raw: string): boolean {
  const ip = normalizeIp(raw);
  return ip === '127.0.0.1' || ip === '::1';
}

function stringTags(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((t): t is string => typeof t === 'string' && t.length > 0) : [];
}

export function parseTailscaleSelf(raw: string): TailscaleSelf | null {
  let data: { Self?: Record<string, unknown> };
  try {
    data = JSON.parse(raw) as { Self?: Record<string, unknown> };
  } catch {
    return null;
  }
  const self = data?.Self;
  if (!self || typeof self !== 'object') return null;
  const nodeId = typeof self.ID === 'string' ? self.ID.trim() : '';
  const userId = self.UserID !== undefined && self.UserID !== null ? String(self.UserID).trim() : '';
  if (!nodeId || !userId) return null;
  const dnsName = stripDnsDot(self.DNSName);
  const hostname = typeof self.HostName === 'string' && self.HostName.trim()
    ? self.HostName.trim()
    : dnsName.split('.')[0] || nodeId;
  return { nodeId, userId, hostname, dnsName, tags: stringTags(self.Tags) };
}

export function parseTailscaleWhois(raw: string): TailscaleWhois | null {
  let data: { Node?: Record<string, unknown> };
  try {
    data = JSON.parse(raw) as { Node?: Record<string, unknown> };
  } catch {
    return null;
  }
  const node = data?.Node;
  if (!node || typeof node !== 'object') return null;
  // Must use StableID (e.g. "neBHGgm8Qn11CNTRL"), never numeric Node.ID.
  const nodeId = typeof node.StableID === 'string' ? node.StableID.trim() : '';
  const userId = node.User !== undefined && node.User !== null ? String(node.User).trim() : '';
  if (!nodeId || !userId) return null;
  const dnsName = stripDnsDot(node.Name);
  const hostinfo = node.Hostinfo && typeof node.Hostinfo === 'object' ? (node.Hostinfo as Record<string, unknown>) : null;
  const computed = typeof node.ComputedName === 'string' ? node.ComputedName.trim() : '';
  const hostinfoName = hostinfo && typeof hostinfo.Hostname === 'string' ? hostinfo.Hostname.trim() : '';
  const name = computed || hostinfoName || dnsName.split('.')[0] || nodeId;
  return { nodeId, userId, name, dnsName, tags: stringTags(node.Tags) };
}

export class TailscaleIdentity {
  private cachedSelf: { value: TailscaleSelf; at: number } | null = null;

  constructor(
    private readonly exec: TailscaleExec = defaultTailscaleExec,
    private readonly now: () => number = Date.now,
    private readonly timeoutMs: number = DEFAULT_TIMEOUT_MS,
  ) {}

  async self(opts?: { refresh?: boolean }): Promise<TailscaleSelf | null> {
    if (!opts?.refresh && this.cachedSelf && this.now() - this.cachedSelf.at < SELF_CACHE_MS) {
      return this.cachedSelf.value;
    }
    const raw = await this.exec(['status', '--json'], this.timeoutMs);
    if (!raw) return null;
    const parsed = parseTailscaleSelf(raw);
    if (!parsed) return null;
    this.cachedSelf = { value: parsed, at: this.now() };
    return parsed;
  }

  async whois(ip: string): Promise<TailscaleWhois | null> {
    const clean = normalizeIp(ip);
    if (!clean || /[\s\x00-\x1f]/.test(clean)) return null;
    const raw = await this.exec(['whois', '--json', clean], this.timeoutMs);
    if (!raw) return null;
    return parseTailscaleWhois(raw);
  }
}

export async function getTailscaleSelf(exec: TailscaleExec = defaultTailscaleExec): Promise<TailscaleSelf | null> {
  return new TailscaleIdentity(exec).self({ refresh: true });
}
