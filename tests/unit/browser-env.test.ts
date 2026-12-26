import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

describe('pane BROWSER shim', () => {
  it('ships the shim as an LF bash script', () => {
    const raw = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'cli-bin', 'remotea-open-url'), 'utf8');
    expect(raw.startsWith('#!/usr/bin/env bash')).toBe(true);
    expect(raw).not.toMatch(/\r/);
  });
});
