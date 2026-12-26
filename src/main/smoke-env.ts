// Side-effect module: imported FIRST by index.ts so it runs before any module
// that reads the instance name at load time (settings-store, session-persistence,
// the pipe path, Electron's userData). A `--smoke` run (smoke.ts) must never
// touch a real install: its own instance (pipe, %APPDATA%\remotea-smoke, own
// Electron profile), no updater, no detached DevTools in a dev build. An
// explicit instance name wins.
//
// It also seeds the one host the run opens a terminal on (RemoteHosts reads
// REMOTEA_SEED_HOST at startup): an address on this computer that nothing
// answers, so the run needs no session server and connects to nothing. That
// is always set, since the check passes on a terminal waiting for that host
// while it is offline. The fresh
// profile has no saved hosts and no Eridani account, so nothing else connects
// or signs in.
import { SMOKE_HOST, parseSmokeArgs } from './smoke';

if (parseSmokeArgs(process.argv, process.env)) {
  process.env.REMOTEA_SMOKE = '1';
  if (!process.env.REMOTEA_INSTANCE?.trim()) process.env.REMOTEA_INSTANCE = 'smoke';
  process.env.REMOTEA_DISABLE_UPDATER = '1';
  process.env.REMOTEA_NO_DEVTOOLS = '1';
  process.env.REMOTEA_SEED_HOST = JSON.stringify(SMOKE_HOST);
}
