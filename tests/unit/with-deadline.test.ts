import { describe, it, expect, vi } from 'vitest';
import { withDeadline } from '../../src/main/with-deadline';

describe('withDeadline', () => {
  it('passes the real answer through when it arrives in time', async () => {
    await expect(withDeadline(Promise.resolve('real'), 1_000, 'fallback')).resolves.toBe('real');
  });

  it('treats a rejection as the timeout outcome', async () => {
    await expect(withDeadline(Promise.reject(new Error('x')), 1_000, 'fallback')).resolves.toBe('fallback');
  });

  it('answers with the fallback once the deadline passes', async () => {
    vi.useFakeTimers();
    try {
      const p = withDeadline(new Promise<string>(() => {}), 100, 'fallback');
      await vi.advanceTimersByTimeAsync(150);
      await expect(p).resolves.toBe('fallback');
    } finally {
      vi.useRealTimers();
    }
  });
});
