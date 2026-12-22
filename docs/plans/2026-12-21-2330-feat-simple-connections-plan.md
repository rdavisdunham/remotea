---
title: Simple Connections Plan (app → server → Eridani)
type: feat
date: 2026-12-21
status: approved direction (2026-12-22); reviewed and updated with implementation details
repos: rdavisdunham/remotea, rdavisdunham/jarvis
execution: code
---

# Simple Connections Plan

## Goal

One Eridani sign-in per machine sets up everything: the server, the app, Dani and agent runs. No URLs, tokens or codes to
paste. Terminal traffic keeps going straight between your machines over Tailscale.

## Decisions

- **Devices are found automatically but added by hand.** Nothing connects until the owner clicks Add. *(Owner, 2026-12-22)*
- **Only the owner for now.** *(Owner, 2026-12-22)*
- **The desktop is a fresh Windows install.** Everything it needs must come from cloning the repo; there are no old
  settings on it to move. *(Owner, 2026-12-22)*
- **Eridani decides who may connect; Tailscale carries the connection.** *(Owner, 2026-12-22)*

## What broke on 2026-12-06

The server moved from WSL on `davispc` to `k7`. The service came up healthy, but:

1. Apps still held the old machine's URL.
2. `k7` generated a new access token, so the saved token is useless there.
3. `k7` generated a new server ID. The app pins that ID and refuses a different server at a saved URL.
4. The Eridani link was not active on `k7`. Its key and six repositories are in the backup folder
   `~/.config/remotea.wsl-backup-2026-12-06`. `remotea doctor` reports the missing link as "ok (optional)".

Nothing told the owner any of this. The app only showed the host as offline.

## Today

| Hop | Steps now | Secrets handled by hand |
|---|---|---|
| App → server | install, find the URL, run `remotea token`, paste both into Settings | 1 (full shell access, shared by every device) |
| Server → Eridani | Eridani Settings, New setup code, run `remotea eridani setup`, paste, answer prompts for targets, MCP and hooks | 2, inside one code |

Making a setup code revokes the keys of every other remotea server (`mint()` in
`apps/api/jarvis/remotea_host_routes.py` revokes by key name), so connecting a second host disconnects the first.

## Design

### Roles

| | Eridani | Tailscale |
|---|---|---|
| Does | Sign-in, list of servers and devices, Add and Remove, keys, Dani, runs | Encrypted direct connection, proof of which machine is calling |
| Never does | Carry terminal input or output between app and server | Decide which devices are added |
| If it is down | Added devices keep working; adding, Dani and runs wait | Apps cannot reach remote servers |

**Why not route terminals through Eridani:** every keystroke would travel to Eridani's host and back instead of directly
(about 5 ms on the owner's LAN), an Eridani deploy would freeze every terminal, and Eridani would see everything typed.

**Why two checks:** a device needs both an Add in Eridani and a matching Tailscale machine. A stolen Eridani key alone
does not open a terminal, and neither does being on the tailnet alone. This limits new terminal connections only: Eridani
can already start agents on a linked server.

### A. Sign in once per machine

The device-approval flow, as used to sign in a TV app. Server and app use the same one.

1. `remotea login` on a server, or **Sign in with Eridani** in the app, asks Eridani for a pairing: a private device code,
   a short user code, and an approval URL valid for 10 minutes.
2. The browser opens it. The page shows the machine name, whether it is a server or an app, and the short code. The owner
   clicks **Add device**. On a server with no browser, the URL opens on any signed-in device.
3. The machine collects its own keys once. Keys are created at collection, so plaintext is never stored.

- A server gets a link key and an MCP key. An app gets a narrower key: list servers, and later talk to Dani. An app key
  cannot start or control runs.
- Keys are bound to one machine. Adding one never revokes another's, unlike setup codes today (`mint()` in
  `apps/api/jarvis/remotea_host_routes.py`).
- Pair requests are limited per client IP. Approval needs a signed-in workspace owner.

### B. App to server

1. Each machine reports its Tailscale stable node ID when it pairs, and servers also report their Tailscale name.
2. The app asks Eridani for the owner's servers and connects to them directly. No port scanning.
3. The server receives the list of added devices over its Eridani link and saves a copy, so it works when Eridani is down.
4. On each connection the server runs `tailscale whois` on the caller. It admits the caller only if the node is on the
   saved list, belongs to the server's own Tailscale user, and has no tags. If `whois` fails, it refuses.

- **Found but not added:** a refused machine of the owner's appears in Eridani and in connected apps as "DavisPC wants to
  connect", with an Add button.
- **Remove** in Eridani reaches the server over the link and closes that device's connection at once. If the link is
  down, it applies when the link returns; `remotea devices remove <name>` on the server works immediately.
- The token stays for loopback callers (Glassface gateway) and under Advanced, for use without Eridani or Tailscale.
- **Moved server:** signing in on the new machine adds it to the list, and the app offers "Use k7 instead". Old
  workspaces and queued changes are not repointed.

### C. After sign-in

- The app lists git repositories found on the server; the owner ticks the ones Eridani may work in.
- Hooks and user-level MCP entries still ask first, because they edit the agents' own config files.
- Each host card shows two rows, app to server and server to Eridani, each with its state and at most one fix button.
- `remotea doctor` warns when a server that was linked before has no link.

### D. Dani

Replacing Tea with Dani needs the app to reach Eridani as the owner. The app key from step A is that sign-in, so the Dani
work adds a permission instead of a second login. Dani itself stays in its own plan.

## Work

Order: PR 0, then 1, 2, 3, 4, 5. PR 0 and PR 1 are in different repos and can run at the same time.

### PR 0. Refresh and merge the rename stack (remotea, #92 to #98)

The stack was held for the Windows move. The fresh desktop does not need that move, and these renames are internal to the
code. But `main` gained #99 to #109 since, and the stack's CI results are from 2026-11-19.

1. Bring `main` into #92, then carry it up the stack one branch at a time.
2. Resolve the two known conflicts: `src/renderer/pipe-bridge.ts` (from #93 up) and
   `remote-server/tests/queries.test.ts` (from #97 up).
3. Rename what newer code added. These merge cleanly but would break:
   - `window.wmux.pty.selected` in `src/renderer/components/SplitPane/SurfaceTabBar.tsx` and
     `src/renderer/hooks/useTerminal.ts` (in #92)
   - `__wmux_remoteRoster` in `src/renderer/pipe-bridge.ts` (in #93)
4. Merge #92 to #98 in order, each after its own CI is green. Merge nothing else to remotea's `main` meanwhile.

**Done when:** the name guard passes on `main`, and a fresh clone builds and opens on Windows.

An older app install that is kept, such as the Surface, still needs `npm run move` once for its settings.

### PR 1. Machine sign-in (eridani)

- Migration: bind `bot_credentials` to one machine (nullable, so existing keys keep working), and add tables for pending
  pairings and added devices.
- Endpoints: start a pairing, collect its keys, approve, list machines, remove one.
- Web: the **Add device** page, and a device list in Settings with Remove.
- Link: refuse a bound key used by another machine, and send the added-device list to servers, at connect and on change.

**Done when:** two servers stay linked together; expired, reused and wrong codes are refused; a non-owner cannot approve;
removing a device reaches a connected server; existing setup codes still work.

### PR 2. Server side (remotea)

- `remotea login` and `remotea devices list|remove`.
- Save the added-device list locally; check callers with `tailscale whois`; close a removed device's connection.
- Report refused machines of the owner's to Eridani and to connected apps.
- Importing the old repositories: `remotea login` keeps any `targets` already in `eridani.json`.

**Done when:** tests cover added, not added, removed, another Tailscale user, tagged node, `whois` failure, Eridani down,
and the token over loopback. The Glassface gateway still connects.

### PR 3. App side (remotea)

- **Sign in with Eridani**, the server list, "DavisPC wants to connect" with Add, and "Use k7 instead".
- The URL and token form moves under Advanced.

**Done when:** a fresh Windows clone reaches an open terminal on `k7` with one sign-in and nothing pasted.

### PR 4. Status and repositories (remotea)

- Two status rows on each host card, each with at most one fix button.
- The repository picker, and the `remotea doctor` warning for a lost link.

**Done when:** everything after `remotea login` can be done from the app.

### PR 5. Remove the old way (both repos)

- Remove setup codes and link-key paste. Update the docs, in-app help and `docs/remotea/e2e-test-list.md`.

**Done when:** no setup doc mentions pasting a token or code, except Advanced.

**Compatibility.** Tokens keep working throughout. Deploy PR 1 before PR 2.

## Final check on real machines

1. On `k7`, run `remotea login` and add it.
2. Clone remotea on the fresh desktop, sign in, add the desktop, and open a terminal on `k7`.
3. On the Surface, connect before adding it. Confirm it is refused and shows as wanting to connect, then add it.
4. Remove the Surface in Eridani. Confirm its terminal disconnects.
5. Make Eridani unreachable from `k7`. Confirm the desktop can still open a terminal.
6. Start an Eridani run on `k7` and confirm it finishes.

## Until this ships

Connect the app by hand: add a host with URL `ws://k7.tail957c2.ts.net:7717` and the output of `remotea token`. The
Eridani link on `k7` stays off until the owner approves reusing the old key or makes a new setup code. Keep the backup
folder until the link works, then delete it, because it holds old keys.

## Out of scope

Routing terminals through Eridani, Tailscale-free connections, native Windows hosting, teammates, phone console pairing,
automatic key renewal (keys last 365 days), and moving live sessions between machines.

## Review refinements (2026-12-22)

Added after auditing both repos (`rdavisdunham/remotea` at PR #109 and `rdavisdunham/jarvis` at PR #311):

1. **Eridani API paths & middleware:** Unauthenticated device-pairing endpoints (`POST /api/v1/auth/device/start` and
   `POST /api/v1/auth/device/collect`) live under `/api/v1/auth/device/` so `api.py`'s `security` middleware does not
   enforce browser-cookie or `eri_bot_` post-checks on them. Owner approval/management endpoints live under
   `/api/v1/remotea/...` (thin wrappers in `remotea_routes.py` for `evals/app/surface-inventory.json`). App-key
   endpoints live under `/api/v1/external/remotea/...`.
2. **Approval URL & Google OAuth:** The approval URL is `https://app.eridani.app/?pair=<USER_CODE>`.
   `google_auth.return_destination()` preserves `pair` across Google OAuth login redirect (like `invite`), and `App.tsx`
   preserves `?pair=` in URL sync until approval finishes or is dismissed. Approving a pairing auto-enables
   `remotea_enabled` if it was off.
3. **App key scope:** Add `"remotea:app"` (`PRIVILEGED`, personal-workspace-only) in `bot_access.py`, excluded from
   manual `BotSettings.tsx` creation alongside `agents:control` (update `tests/test_drift_guards.py`). Grants listing
   servers/devices and approving/dismissing server-verified wanted Tailscale nodes (never minting keys, starting runs,
   or opening the WS link).
4. **Tailscale JSON field mapping:** `tailscale status --json` exposes the stable node ID at `Self.ID`, while
   `tailscale whois --json <ip>` exposes it at `Node.StableID` (not numeric `Node.ID`), user ID at `Node.User`
   (matching `Self.UserID`), tags at `Node.Tags`, and DNS name with a trailing dot to strip. On Windows, locate
   `tailscale.exe` via `PATH` or `C:\Program Files\Tailscale\tailscale.exe`.
5. **Tokenless app→server auth & `/upload`:** `RemoteaServer.admit()` becomes `async`, checks Bearer token first
   (preserving loopback Glassface gateway, local CLI, and Advanced hosts), and when no `Authorization` header is present
   on a non-loopback caller, runs `tailscale whois` against the locally saved `devices.json`. Refused owner untagged
   nodes return `403` with `X-Remotea-Auth: device-not-added` (entering `'awaiting-approval'` instead of
   `'auth-failed'`, without triggering IP bans) and are reported via `device.wanted` to Eridani and `wantedDevices` to
   connected apps. Applies identically to WS upgrades and `POST /upload` (`checkContinue` included). Desktop
   `RemoteHostClient`, `upload.ts`, and `RemoteHosts.test()` support tokenless `authMode: 'tailscale'`.
6. **Link protocol additions:** Server `hello` advertises cap `"devices.sync"` and optional `tailscale_node_id`,
   `tailscale_dns_name`, `port`. Eridani sends non-journaled `devices.sync` right after `welcome` and whenever devices
   change (woken via `pg_notify('agent_link', host_id)` and digest-checked in `Link.tick()`). Server sends
   `device.wanted` (debounced) for refused owner nodes.
7. **Drift guards & PR 5 compatibility:** Register new Eridani tables (`remotea_devices`, `remotea_pairings`,
   `remotea_wanted_devices`) in `models.py` and document them in `docs/AGENT_CONTROL.md` ("Retention and redaction").
   In PR 5, also migrate `scripts/sandbox_smoke.py` and `tests/protocol_harness.py` off `/api/v1/remotea/setup-code` to
   device pairing, and prune `unusedLines` from `tests/name-guard-allowlist.json` in `remotea`.
