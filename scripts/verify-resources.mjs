#!/usr/bin/env node
/**
 * Fail when a checked-in copy under resources/ has drifted from its source.
 *
 * ## Why this exists
 *
 * `resources/cli/*.js` is a duplicate with no enforcement of its own: a copy
 * of the `tsc` output in `dist/cli/`. Nothing kept it in step, and it had
 * silently rotted (#169): `resources/cli/remotea.js` was ~1700 diff lines
 * behind a build of its own source.
 *
 * This is the same failure as #137, where a second copy of the app icon went
 * stale for three releases. The lesson there was that a duplicate without
 * enforcement is not a duplicate, it is a time bomb — so rather than resync and
 * hope, the invariant is now checked.
 *
 * ## Who reads the copy
 *
 * A packaged app does not: `electron-builder.json` maps `dist/cli/*.js` into
 * the package. A session server does: it runs from a repo checkout and copies
 * `resources/cli/*.js` to the host's own CLI folder, where the agent hooks and
 * the `remotea` command run them.
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const problems = [];

/** Every file under `dir`, relative to it, recursively. */
function filesUnder(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...filesUnder(full).map((f) => join(entry, f)));
    else out.push(entry);
  }
  return out.sort();
}

/**
 * Compare two directories file-for-file, by content.
 *
 * `keep` narrows which files participate. The CLI case needs it: `tsc` also
 * emits `.d.ts` (and would emit `.js.map` if configured), none of which the
 * copy carries or the package ships — only the `.js` files matter.
 */
function compareDirs(sourceDir, copyDir, label, keep = () => true) {
  const source = join(root, sourceDir);
  const copy = join(root, copyDir);
  if (!existsSync(source)) return problems.push(`${label}: missing source ${sourceDir}`);
  if (!existsSync(copy)) return problems.push(`${label}: missing copy ${copyDir}`);

  const sourceFiles = filesUnder(source).filter(keep);
  const copyFiles = filesUnder(copy).filter(keep);

  for (const f of sourceFiles) {
    if (!copyFiles.includes(f)) problems.push(`${label}: ${relative(root, join(copy, f))} is missing`);
  }
  for (const f of copyFiles) {
    if (!sourceFiles.includes(f)) problems.push(`${label}: ${relative(root, join(copy, f))} has no source`);
  }
  for (const f of sourceFiles.filter((f) => copyFiles.includes(f))) {
    // Compared as bytes, and newline-normalised first: these files are checked
    // in on Windows with core.autocrlf in play, and a line-ending difference is
    // not drift worth failing a release over.
    const a = readFileSync(join(source, f), 'utf8').replace(/\r\n/g, '\n');
    const b = readFileSync(join(copy, f), 'utf8').replace(/\r\n/g, '\n');
    if (a !== b) problems.push(`${label}: ${relative(root, join(copy, f))} differs from ${sourceDir}/${f}`);
  }
}

// The CLI copies are build output, so they can only be checked once `dist/`
// exists. Skipping loudly rather than passing quietly — a check that silently
// does nothing is worse than no check, because it reads as coverage.
if (existsSync(join(root, 'dist/cli'))) {
  compareDirs('dist/cli', 'resources/cli', 'cli', (f) => f.endsWith('.js'));
} else {
  console.warn('[verify-resources] dist/cli not built — skipping the CLI artifact check.');
  console.warn('[verify-resources] Run `npm run build:main` first to include it.');
}

if (problems.length) {
  console.error('[verify-resources] checked-in copies have drifted from their sources:\n');
  for (const p of problems) console.error(`  ${p}`);
  console.error('\nRegenerate them:');
  console.error('  npm run build:main, then copy each file named above from dist/cli/ to resources/cli/');
  process.exit(1);
}

console.log('[verify-resources] resources/ copies match their sources.');
