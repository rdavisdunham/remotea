import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SECRET_PATTERNS, SECRETS, redact } from '../src/collector/redact';

interface PatternCase {
  name: string;
  patternIndex: number;
  matches: Array<[input: string, expected: string]>;
  nonMatches?: string[];
}

const PATTERN_CASES: PatternCase[] = [
  {
    name: 'OpenAI / Anthropic API keys (sk-, sk-proj-, sk-ant-)',
    patternIndex: 0,
    matches: [
      ['token sk-1234567890abcdefghij', 'token [redacted]'],
      ['key sk-proj-AbCdEf1234567890_xyz', 'key [redacted]'],
      ['key sk-ant-api03-1234567890abcdefgh', 'key [redacted]'],
    ],
    nonMatches: ['sk-short123', 'key-12345678901234567890'],
  },
  {
    name: 'GitHub classic tokens (ghp/gho/ghu/ghs/ghr)',
    patternIndex: 1,
    matches: [
      ['ghp_0123456789abcdefghijklmnopqrstuvwxyz', '[redacted]'],
      ['gho_0123456789abcdefghijklmnopqrstuvwxyz', '[redacted]'],
      ['ghu_0123456789abcdefghijklmnopqrstuvwxyz', '[redacted]'],
      ['ghs_0123456789abcdefghijklmnopqrstuvwxyz', '[redacted]'],
      ['ghr_0123456789abcdefghijklmnopqrstuvwxyz', '[redacted]'],
    ],
    nonMatches: ['ghp_short123', 'ghx_0123456789abcdefghijklmnopqrstuvwxyz'],
  },
  {
    name: 'GitHub fine-grained PAT (github_pat_)',
    patternIndex: 2,
    matches: [
      ['auth github_pat_11AAAAAA0000000000_BBBBBBBBBBBBBBBB done', 'auth [redacted] done'],
    ],
    nonMatches: ['github_pat_too_short'],
  },
  {
    name: 'AWS access key ID (AKIA)',
    patternIndex: 3,
    matches: [
      ['aws AKIA0123456789ABCDEF end', 'aws [redacted] end'],
    ],
    nonMatches: ['AKIA0123456789ABCDE', 'AKIA0123456789abcdef'],
  },
  {
    name: 'Slack tokens (xoxa/xoxb/xoxp/xoxr)',
    patternIndex: 4,
    matches: [
      ['xoxa-1234567890-abcdef', '[redacted]'],
      ['xoxb-1234567890-abcdef', '[redacted]'],
      ['xoxp-1234567890-abcdef', '[redacted]'],
      ['xoxr-1234567890-abcdef', '[redacted]'],
    ],
    nonMatches: ['xoxb-short', 'xoxc-1234567890-abcdef'],
  },
  {
    name: 'Eridani bot keys (eri_bot_)',
    patternIndex: 5,
    matches: [
      ['key eri_bot_0123456789abcdefghij_xyz', 'key [redacted]'],
    ],
    nonMatches: ['eri_bot_short'],
  },
  {
    name: 'Linear API keys (lin_api_)',
    patternIndex: 6,
    matches: [
      ['lin_api_0123456789abcdefghij', '[redacted]'],
    ],
    nonMatches: ['lin_api_short'],
  },
  {
    name: 'HTTP Bearer tokens (case-insensitive)',
    patternIndex: 7,
    matches: [
      ['Authorization: Bearer abcdefghij0123456789._~+/=-', 'Authorization: [redacted]'],
      ['bearer 0123456789abcdefghij', '[redacted]'],
      ['BEARER 0123456789abcdefghij', '[redacted]'],
    ],
    nonMatches: ['Bearer short_token', 'Bearer token'],
  },
  {
    name: 'JWTs (eyJ...)',
    patternIndex: 8,
    matches: [
      ['auth eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U ok', 'auth [redacted] ok'],
    ],
    nonMatches: ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0'],
  },
  {
    name: 'PEM private key blocks (complete and truncated)',
    patternIndex: 9,
    matches: [
      ['-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----\nafter', '[redacted]\nafter'],
      ['-----BEGIN PRIVATE KEY-----\nAAA\n-----END PRIVATE KEY-----', '[redacted]'],
      ['-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\ntruncat', '[redacted]'],
    ],
    nonMatches: ['-----BEGIN CERTIFICATE-----\nMIIEow\n-----END CERTIFICATE-----'],
  },
  {
    name: 'URL userinfo credentials',
    patternIndex: 10,
    matches: [
      ['postgres://app:s3cr3t-pw@db.internal:5432/x', 'postgres[redacted]db.internal:5432/x'],
      ['https://svc_user:pass1234@example.com/repo.git', 'https[redacted]example.com/repo.git'],
    ],
    nonMatches: ['https://host:8443/path@x', 'https://example.com/path'],
  },
  {
    name: 'password / secret / token / api_key assignments',
    patternIndex: 11,
    matches: [
      ['PASSWORD=hunter2hunter2 next', '[redacted] next'],
      ['Secret = 12345678', '[redacted]'],
      ['token: abcdefgh1234', '[redacted]'],
      ['api_key: "abcd1234efgh"', '[redacted]'],
    ],
    nonMatches: ['token=short', 'max_tokens: 4096', 'password_hash=none'],
  },
];

describe('redaction parity guard (collector/redact.ts vs docs/remotea/redaction.md)', () => {
  it('keeps exact 1:1 parity with the canonical pattern list in docs/remotea/redaction.md', () => {
    const doc = fs.readFileSync(path.join(__dirname, '../../docs/remotea/redaction.md'), 'utf8');
    const docPatterns = doc.split('```text\n')[1].split('\n```')[0].split('\n');
    expect(SECRET_PATTERNS).toEqual(docPatterns);
    expect(PATTERN_CASES.map((c) => c.patternIndex)).toEqual(SECRET_PATTERNS.map((_, i) => i));
  });

  for (const tc of PATTERN_CASES) {
    it(`matches and redacts cleanly: ${tc.name}`, () => {
      const single = new RegExp(`^(?:${SECRET_PATTERNS[tc.patternIndex]})$`);
      for (const [input, expected] of tc.matches) {
        expect(redact(input), JSON.stringify(input)).toBe(expected);
        const m = input.match(SECRETS);
        expect(m?.length).toBe(1);
        expect(single.test(m![0])).toBe(true);
      }
      for (const benign of tc.nonMatches ?? []) {
        expect(redact(benign), JSON.stringify(benign)).toBe(benign);
      }
    });
  }

  it('handles empty/nullish inputs and redacts multiple secrets in one payload', () => {
    expect(redact('')).toBe('');
    expect(redact(null)).toBe('');
    expect(redact(undefined)).toBe('');

    const mixed = [
      'openai=sk-1234567890abcdefghij',
      'gh=ghp_0123456789abcdefghijklmnopqrstuvwxyz',
      'aws=AKIA0123456789ABCDEF',
      'db=postgres://app:secret-pass@db.local:5432/app',
      'api_key: "abcd1234efgh"',
    ].join(' | ');

    expect(redact(mixed)).toBe(
      'openai=[redacted] | gh=[redacted] | aws=[redacted] | db=postgres[redacted]db.local:5432/app | [redacted]',
    );
  });
});
