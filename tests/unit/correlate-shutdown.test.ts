import { describe, it, expect } from 'vitest';
import { correlateShutdown } from '../../src/cli/remotea';

// Issue #214: a crash that lands on a `will-quit` line in main.log is a
// shutdown race, not a runtime crash. `remotea` diagnoses it by matching the
// crash time against those lines.

describe('correlateShutdown', () => {
  // Event Log times carry a LOCAL offset; main.log's carry Z. Comparing them as
  // text is how the six crashes in #214 stayed invisible — they must be parsed
  // to instants first. These are the reporter's real values.
  const log = [
    '2026-08-31T21:26:05.097Z pid=20284 start version=2.6.0 electron=43.0.0 guard=true',
    '2026-08-31T23:39:03.990Z pid=20284 will-quit ptys=7 guard=true',
    '2026-08-31T23:47:28.307Z pid=17852 start version=2.6.0 electron=43.0.0 guard=true',
  ];

  it('matches a crash across the timezone difference', () => {
    const hit = correlateShutdown('2026-08-31T18:39:06.5144083-05:00', log);
    expect(hit).not.toBeNull();
    expect(hit!.event).toBe('will-quit');
    expect(hit!.deltaMs).toBeGreaterThanOrEqual(0);
    expect(hit!.deltaMs).toBeLessThan(30_000);
  });

  it('does not claim a will-quit that came AFTER the crash', () => {
    // That one belongs to a later run and says nothing about this crash.
    expect(correlateShutdown('2026-08-31T18:00:00.0000000-05:00', log)).toBeNull();
  });

  it('does not claim a shutdown that is merely the nearest one hours away', () => {
    expect(correlateShutdown('2026-09-01T14:00:00.0000000-05:00', log)).toBeNull();
  });

  it('is silent rather than wrong on an unparseable time or an empty log', () => {
    expect(correlateShutdown('not a date', log)).toBeNull();
    expect(correlateShutdown('2026-08-31T18:39:06.5144083-05:00', [])).toBeNull();
    expect(correlateShutdown('2026-08-31T18:39:06.5144083-05:00', ['garbage'])).toBeNull();
  });

  it('ignores lifecycle lines that are not a shutdown', () => {
    // A `start` line one second before a crash is a relaunch, not a cause.
    expect(correlateShutdown('2026-08-31T18:47:29.0000000-05:00', [
      '2026-08-31T23:47:28.307Z pid=17852 start version=2.6.0 electron=43.0.0 guard=true',
    ])).toBeNull();
  });
});
