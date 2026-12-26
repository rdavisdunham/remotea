# Remotea task guide

[Complete settings reference](settings-reference.md) · [Alignment and morning acceptance checklist](alignment.md)


Remotea organizes terminals, coding agents and project tools on this computer and connected hosts.

## Start on this computer

<a id="start"></a>

Create a workspace and select a local shell in Settings → Workspace. New workspaces start with one terminal. Settings → Workspace and saved layout presets can specify a different arrangement. Local Windows terminals and installed coding agents work without a host or Eridani. Closing their owning window ends local processes.

## Connect a host

<a id="hosts"></a>

Settings → Remote hosts connects this desktop to a Remotea session server using its URL and token. Host terminals can survive desktop disconnection while the host and service remain available. WSL on this same PC is still a host; PC sleep or shutdown can stop it. Offline terminal status is unknown.

While no host is set up, asking for a terminal (a new workspace, tab or split) shows a connect screen instead. It offers Eridani sign-in and adding a host; once a host is added, a terminal opens on it.

## Arrange workspaces, panes and tabs

<a id="workspace"></a>

A workspace groups panes and tabs; a pane can contain terminals or documents. Each device keeps its arrangement. Launch profiles supply location, shell, directory and startup commands; startup commands execute when a terminal starts.

## Work with coding agents

<a id="agents"></a>

On a remote host, that host’s server sets up agent status hooks: the app offers to install them when a connected host reports them missing, and remotea hooks status on the host shows what is installed. The app sets up no agent on this computer. Working, Needs you and Idle describe activity, not task acceptance. Prompt history records supported captured input, not system instructions. Resume continues a supported provider conversation in a new process.

Chat replies also have an unread state, independent of agent activity. Use the terminal status bar or tab menu to mark a chat unread or set a server reminder. See [chat attention and reminders](chat-attention.md).

## Find and organize terminals with Dani

<a id="dani"></a>
<a id="tea"></a>

Dani is the same assistant you talk to in Eridani; in Remotea it is the host assistant. It used to be called Tea, and its settings still live in the host's `tea-state.json`.

Open **Dani** in the sidebar footer and select a connected host. Dani shares its conversation, terminal summaries and settings across apps using that host. Ask where you were working, request a terminal rename, move a terminal into an existing workspace, mark it unread or set a reminder. When Dani opens a terminal, it outlines that terminal until you click it. Open buttons in Dani replies also select and highlight matching terminals in this window. Enter sends a message. Shift+Enter inserts a new line.

Set up Dani under **Settings → Dani** and choose the host. **Configure Dani** opens this page for the host selected in the conversation panel. Choose the new provider type, add its connection, enter the base URL and API key, then save. The saved-key indicator confirms storage while the password field clears. **Test connection and find models** saves pending edits and shows its result beside the connection. It populates visible model dropdowns, with manual model-ID entry available. Switching API format clears model choices bound to that connection so you can choose models for the new provider. Choose a conversational model and a background model, then **Test selected models** to check tool calling, result replay and structured summaries. Enable Dani and save. Sonnet is suggested for conversation and Haiku for quick metadata. Native OpenAI Responses and explicitly selected OpenAI-compatible gateways are also supported.

Keys are write-only and stored in the host's private configuration directory. A blank key field preserves the stored key. Use **Remove saved key** and save to delete a credential, or remove the connection and save. Connection and model tests make real provider requests and may incur API usage charges.

Expand a workspace's terminal list to see quick work summaries alongside current activity. Dani generates names for terminals without custom names. A name you set takes precedence across devices. Use **Use automatic name** in a tab's context menu to clear your override. Summaries keep updating under custom names. The recent-activity label identifies exchanges captured since the displayed summary.

A collapsed workspace previews one terminal by name and status. Unread or waiting terminals appear first, with the latest activity deciding between them. Otherwise it shows the most recently active terminal. Expanding shows all terminals in their existing order, including sidebar answer buttons when available. Clicking a terminal opens that exact tab and acknowledges its current unread state. Expand and collapse preserve unread state. Hover the workspace title for branch and directory context.

Dani makes an initial name, one-sentence summary and rolling memory from the first captured exchange, then updates all three together after ten further completed exchanges per terminal. The rolling memory carries forward the overall goal, decisions, unresolved issues and progress in up to 200 words. Dani searches that memory alongside the latest ten redacted exchanges, so new context remains searchable between summary updates. Refresh and Retry summaries can request an earlier update. The memory and batch count persist on the host across restarts. Switching the terminal to another harness conversation starts fresh context for that conversation.

Dani shows a thinking bubble while requesting a reply, then streams its text into the same conversation bubble. A cursor and Responding indicator show generation in progress. You can scroll through earlier messages while new text arrives. Interrupted text is marked as a partial reply. Continue saved turn replaces that draft in place.

Dani saves accepted messages and action receipts before continuing. Closing the desktop leaves host work running. After a host restart or provider interruption, **Continue saved turn** reconciles confirmed actions. **Cancel turn** abandons the remaining work. Previously applied names and reminders remain recorded. If delivery is unconfirmed, refresh and retry the same message to reconcile its saved ID.

When the host is linked to Eridani, Dani can also read your Eridani work: the runs (active or recent), one run in detail, your tasks by title, and the **Needs you** list of what is waiting on your decision. When a run's terminal is on this host, Dani can point it out. These lookups are read-only: approving, starting, stopping and answering happen in Eridani, or by talking to Dani there. A host that is not linked, or an Eridani that does not answer within 15 seconds, gets a plain "not available" reply. See [Dani](tea.md#eridani-lookups).

## Inspect Eridani work

<a id="eridani"></a>

Run `remotea login` on the server and click **Sign in with Eridani** in Settings → Remote hosts to connect both hops with no URLs, tokens, or setup codes to paste. Tick repositories under the connected host card to let Eridani work in them. Host link keys, agent MCP keys and manual Advanced tokens have different purposes. A task describes work; a run is one execution and may have no task. Open this run in Eridani to inspect verification, approval and recovery. Terminal exit or agent idle does not prove success. Native Windows Eridani execution is not available.

Supported managed runs keep questions and plans available for later answers in Eridani. The run header shows the workflow stage; the activity line above its message input shows current model or tool activity. Pause preserves the workspace and pending decisions. Resume reconciles interrupted work, while Cancel ends execution and retains its history. Queued, saved and delivered messages have separate receipts.

A managed terminal displays the conversation with separate user, assistant, and tool sections while Eridani controls it. A persistent notice and disabled input explain who has control. You can scroll, select, copy, and find text. Use **Take over** below the transcript, **Ctrl+Shift+Space** in the focused pane, or **Take over in terminal** in Host activity to continue the same conversation in its native terminal. A conflicting custom shortcut takes priority. Input stays disabled until the host confirms terminal ownership; uncertain confirmation can offer an explicit retry after a fresh connected registry update. The transfer persists across reconnects; Eridani displays **Terminal has control**.

Final acceptance, cancellation, failure, and a reached run limit close the run's server terminals after process exit is confirmed. Plan approval, questions, pauses, and disconnects leave terminals open. Worktrees, provider conversations, and Eridani history remain available. A live terminal you have taken over is protected from automatic closure. Cleanup requires updated API and server support; older hosts keep their existing behavior.

If a separate worker takes over after planning, the planner's terminal closes once that worker has successfully attached and is live. The worker continues in its own terminal. A failed or pending worker start leaves the planner available, and a planner continuing as the worker keeps the same terminal.

Legacy terminal sessions retain their native provider approval behavior. Model and effort choices come from the host's verified installed harness, and unsupported choices require correction instead of a silent substitution. An activity gap is shown as **No recent output · last reported …**, preserving the last observed activity without claiming the agent is still actively producing output.

### Managed Claude permissions

Managed planners and reviewers use Claude Plan mode with source-edit tools denied. Workers use Auto mode for routine development work. The host pre-approves role-authorized Eridani coordination calls through Claude's permission callback when the request is mode-driven and the run is bound. Planners can read their task, ask interview questions and submit drafts. Reviewers can read and submit reviews. Workers can read and update plan steps. Each role can link its session to the task.

The run approval card handles exceptional requests, including explicit permission rules and recovered unapproved actions. After a recovered action is explicitly allowed and the harness confirms consuming that decision, the session returns to its configured role mode. The separate plan approval card controls when implementation starts.

## Use files and Git

<a id="files"></a>

File and Git operations belong to a location and directory. Host filesystem access does not imply desktop worktree or Git feature parity. Git review is read-only; editing files can detect concurrent changes. Links open in your system browser, which runs on this computer: localhost refers here, so use a reachable host URL or a configured tunnel.

## Leave and return safely

<a id="return"></a>

Hide on this device removes a host view without requesting termination. End session on this host affects every attached device; inspect the close summary. Reconnect attaches to a reachable host session. Workspace snapshots save all workspaces, tabs and terminal preferences in this window; restoring applies those preferences and rebuilds local processes, not process memory. Layout presets create one workspace. Recovery decisions and provider conversation resume are separate.

## Pair a phone

<a id="phone"></a>

Settings → Phone access serves a browser console from this desktop. View only cannot type; Control permits input separately. Pairing credentials differ from host and Eridani credentials. The desktop must remain running and reachable; quitting it disconnects phone access even if host terminals continue.

## Automate the correct endpoint

<a id="cli"></a>

The desktop package exposes remotea and injects working remotea compatibility shims. On a host, remotea administers the server; remotea may reach only a status bridge. Run remotea identify and remotea capabilities before using a command family. A successful ping does not establish workspace control. Desktop --remote addresses a desktop CLI bridge, not a session-server WebSocket.

## Customize and troubleshoot

<a id="customize"></a>

Settings search finds controls and their scope. User TOML configuration can override UI preferences after reload; custom locale files fall back to English. F1 shows live shortcuts; Settings → Shortcuts and the command palette reflect rebinding. TRACE, agent navigator/office, prompt outline and snapshots remain available. Report desktop/host versions and redacted diagnostics; never include tokens. Windows desktop and Linux/WSL host are current support boundaries.


### Eridani runs in the desktop sidebar

Manual workspaces appear in the main list. Eridani task workspaces appear in the collapsible **Eridani runs** section above the sidebar footer. The section starts collapsed and remembers expansion across app restarts. Expand it to select a task workspace and read its run status. Settings → Remote hosts can group these rows under repository headings.

Host registry updates separate Eridani-originated tabs from manual workspaces using their saved run binding. Tab identities and live host sessions carry through the layout move. Manual workspace reordering and **Close others** operate within the manual section, with the corresponding behavior inside the Eridani section.

### Resume a desktop terminal on a wearable

In **Settings → Remote Console**, enable the console and choose **Pair device**. Select **Share all terminal tabs and work summaries** when pairing a client that needs your full desktop list. The setting belongs to this pairing. The phone's regular agent list and its status ordering stay available. The device must reach this desktop’s Remote Console through the configured secure route.

A paired client can request the `terminals` WebSocket message after the ordinary v1 handshake. The response identifies each open terminal tab, its workspace, status, available summary and last deliberate interaction. Opening a terminal on the desktop, through a paired client’s `selected` message, or typing into it records a visit. Background output and repeated snapshots leave the order alone. Remote hosts advertise `sessionRecency` when they can publish visits from other devices too. Terminals with no known visit follow the visited terminals.

The desktop snapshot uses the normal `attach` and `term.reset` messages and retains the pane’s desktop geometry. The catalog exposes a host-backed terminal’s process identity when known, so a wearable can match it to a separately authorized, guarded input route. Desktop-local terminals support reading through the catalog.
