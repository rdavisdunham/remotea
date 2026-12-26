import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  resolveInsertion,
  regularFilePaths,
  SurfaceInsertionQueue,
  uploadEnabled,
  localInsertionText,
  remoteInsertionText,
  type PasteSource,
} from '../../src/main/remote-insert';

/**
 * What a paste or a drop types when its files stay on this computer: the
 * local path for files, the text as-is, nothing for an empty clipboard. A
 * pane's files go to its host elsewhere (RemoteHosts.insertionForFiles).
 */

const fs = await import('fs');
const os = await import('os');
const path = await import('path');
const FILE_A = path.join(os.tmpdir(), 'remotea-insert-a.png');

beforeEach(() => {
  fs.writeFileSync(FILE_A, 'a');
});

afterEach(() => {
  vi.restoreAllMocks();
});

const files = (...paths: string[]): PasteSource => ({ kind: 'files', localPaths: paths });

describe('insertion text', () => {
  it('quotes a local path only when it has whitespace', () => {
    expect(localInsertionText(['C:\\Temp\\a.png'])).toBe('C:\\Temp\\a.png');
    expect(localInsertionText(['C:\\My Temp\\a.png'])).toBe('"C:\\My Temp\\a.png"');
  });

  it('joins several local paths with a space', () => {
    expect(localInsertionText(['a.png', 'b.png'])).toBe('a.png b.png');
  });

  it('always single-quotes a remote path', () => {
    expect(remoteInsertionText(['/tmp/remotea-ssh-drop-1.png'])).toBe("'/tmp/remotea-ssh-drop-1.png'");
  });
});

describe('regularFilePaths', () => {
  it('keeps only absolute paths to regular files', () => {
    expect(regularFilePaths([FILE_A, os.tmpdir(), 'relative.png', 42, null])).toEqual([FILE_A]);
    expect(regularFilePaths('not-an-array')).toEqual([]);
  });
});

describe('SurfaceInsertionQueue', () => {
  it('runs gestures on one surface in order', async () => {
    const queue = new SurfaceInsertionQueue();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const started: string[] = [];

    const first = queue.enqueue('surf-1', async () => {
      started.push('first');
      await firstGate;
      return { text: 'first' };
    });
    const second = queue.enqueue('surf-1', async () => {
      started.push('second');
      return { text: 'second' };
    });

    await Promise.resolve();
    expect(started).toEqual(['first']);
    releaseFirst();
    await expect(first).resolves.toEqual({ text: 'first' });
    await expect(second).resolves.toEqual({ text: 'second' });
    expect(started).toEqual(['first', 'second']);
  });

  it('does not serialize unrelated surfaces', async () => {
    const queue = new SurfaceInsertionQueue();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const first = queue.enqueue('surf-1', async () => {
      await firstGate;
      return { text: 'first' };
    });
    const second = queue.enqueue('surf-2', async () => ({ text: 'second' }));

    await expect(second).resolves.toEqual({ text: 'second' });
    releaseFirst();
    await expect(first).resolves.toEqual({ text: 'first' });
  });

  it('suppresses running and queued results after cancellation', async () => {
    const queue = new SurfaceInsertionQueue();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const queuedTask = vi.fn(async () => ({ text: 'second' }));
    const first = queue.enqueue('surf-1', async () => {
      await firstGate;
      return { text: 'first' };
    });
    const second = queue.enqueue('surf-1', queuedTask);

    await Promise.resolve();
    queue.cancel('surf-1');
    releaseFirst();
    await expect(first).resolves.toEqual({ text: null });
    await expect(second).resolves.toEqual({ text: null });
    expect(queuedTask).not.toHaveBeenCalled();
  });

  it('continues after a rejected gesture', async () => {
    const queue = new SurfaceInsertionQueue();
    const first = queue.enqueue('surf-1', async () => { throw new Error('boom'); });
    const second = queue.enqueue('surf-1', async () => ({ text: 'second' }));
    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toEqual({ text: 'second' });
  });
});

describe('resolveInsertion', () => {
  it('inserts the local path for files', async () => {
    const r = await resolveInsertion(files(FILE_A));
    expect(r.text).toBe(localInsertionText([FILE_A]));
  });

  it('inserts the local path for something that is not a regular file', async () => {
    const r = await resolveInsertion(files(os.tmpdir()));
    expect(r.text).toBe(localInsertionText([os.tmpdir()]));
  });

  it('types clipboard text as-is', async () => {
    const r = await resolveInsertion({ kind: 'text', text: 'hello world' });
    expect(r.text).toBe('hello world');
  });

  it('inserts nothing for an empty clipboard', async () => {
    expect((await resolveInsertion({ kind: 'none' })).text).toBeNull();
  });

  it('inserts nothing when there are no paths', async () => {
    expect((await resolveInsertion(files())).text).toBeNull();
  });
});

describe('uploadEnabled', () => {
  it('defaults to on for both gestures when the section is absent', () => {
    expect(uploadEnabled(undefined, 'paste')).toBe(true);
    expect(uploadEnabled(undefined, 'drop')).toBe(true);
    expect(uploadEnabled({}, 'paste')).toBe(true);
  });

  it('keeps the two toggles independent', () => {
    // Disabling paste must not disable drop. This is the property the old
    // policy object carried; it lives here now.
    expect(uploadEnabled({ uploadOnPaste: false }, 'paste')).toBe(false);
    expect(uploadEnabled({ uploadOnPaste: false }, 'drop')).toBe(true);
    expect(uploadEnabled({ uploadOnDrop: false }, 'drop')).toBe(false);
    expect(uploadEnabled({ uploadOnDrop: false }, 'paste')).toBe(true);
  });

  it('only `false` disables it, so a malformed value stays on', () => {
    // The config mapper drops non-booleans, so an undefined here means the
    // user wrote something wrong — falling back to the documented default is
    // friendlier than silently turning the feature off.
    expect(uploadEnabled({ uploadOnPaste: undefined }, 'paste')).toBe(true);
  });
});
