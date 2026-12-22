/**
 * Local Tailscale identity lookup for the desktop app (Simple Connections PR 3).
 * Runs `tailscale status --json` and extracts `Self.ID` (stable node ID),
 * `Self.DNSName` (trailing dot stripped), and `Self.HostName`.
 */
import { execFile } from 'child_process';
import fs from 'fs';

export interface TailscaleSelf {
  nodeId: string;
  dnsName: string;
  hostname: string;
}

export type TailscaleExec = (bin: string, args: string[], timeoutMs: number) => Promise<string>;

const DEFAULT_TIMEOUT_MS = 3_000;
const WIN_TAILSCALE = 'C:\\Program Files\\Tailscale\\tailscale.exe';

export function parseTailscaleSelf(stdout: string): TailscaleSelf | null {
  try {
    const parsed = JSON.parse(stdout) as {
      Self?: { ID?: unknown; DNSName?: unknown; HostName?: unknown };
    };
    const self = parsed?.Self;
    if (!self || typeof self.ID !== 'string' || !self.ID.trim()) return null;
    const dnsName = typeof self.DNSName === 'string' ? self.DNSName.trim().replace(/\.$/, '').toLowerCase() : '';
    const hostname = typeof self.HostName === 'string' ? self.HostName.trim() : '';
    return { nodeId: self.ID.trim(), dnsName, hostname };
  } catch {
    return null;
  }
}

function defaultExec(bin: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout));
    });
  });
}

function tailscaleCandidates(): string[] {
  if (process.platform === 'win32') {
    const bins = ['tailscale'];
    if (fs.existsSync(WIN_TAILSCALE)) bins.push(WIN_TAILSCALE);
    return bins;
  }
  return ['tailscale'];
}

export async function getTailscaleSelf(exec: TailscaleExec = defaultExec): Promise<TailscaleSelf | null> {
  const candidates = exec === defaultExec ? tailscaleCandidates() : ['tailscale'];
  for (const bin of candidates) {
    try {
      const stdout = await exec(bin, ['status', '--json'], DEFAULT_TIMEOUT_MS);
      const parsed = parseTailscaleSelf(stdout);
      if (parsed) return parsed;
    } catch {
      /* try next candidate or return null */
    }
  }
  return null;
}
