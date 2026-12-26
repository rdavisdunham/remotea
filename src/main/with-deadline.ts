/**
 * Resolve `p`, or resolve `fallback` once `ms` has passed — whichever is first.
 *
 * The timer is always cleared, including on the fast path: an outstanding
 * `setTimeout` keeps the event loop alive.
 */
export function withDeadline<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const done = (v: T): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => done(fallback), ms);
    // A rejection is the same outcome as a timeout: the caller gets the fallback.
    p.then(done, () => done(fallback));
  });
}
