# Codex session restore

Turn on **Settings -> Workspace -> Resume Codex sessions on restore**. Claude has its own independent checkbox. Both default to off.

A terminal runs on its host, so the host records which Codex conversation a tab has. The agent hooks that the host's session server installs (`~/.codex/hooks.json`, run through `remotea-hook.js --provider codex`) report the conversation ID, and the desktop app saves it with the layout. remotea stores only the ID and the provider. Codex owns the conversation history.

On restore, a tab whose host session is gone starts a new one and runs `codex resume <conversation-id>` in it. Two tabs in the same directory keep their own conversations. A tab reopened with Ctrl+Shift+T resumes its conversation even when the checkbox is off.

The desktop app does not check that the conversation still exists, because the history is on the host. Codex reports a conversation it no longer has in the terminal.

The app no longer wraps a Codex that runs on the same computer. The private PATH shims, the launch helper and its local relay were removed with the local terminals.
