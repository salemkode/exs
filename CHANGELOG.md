# Changelog

## 0.1.0

- Cache iOS Simulator and Android Emulator builds by Expo fingerprint, variant
  and toolchain. Concurrent requests for the same key share a build.
- Reuse native build workspaces across Git worktrees and schedule jobs across
  compatible Mac workers.
- Install cached binaries and attach dev clients to Metro. Use a simlock lease
  or select a simulator or emulator directly.
- Connect Claude Code and Codex through MCP, an agent skill and a guard hook.
  Preview setup and undo the changes made by setup.
- Diagnose runtime, toolchain and coordinator problems with `exs doctor`.
- Distribute compiled JavaScript as `exs-cli` on npm. Use `~/.exs` by default
  and continue to use existing `~/.expo-server` data when applicable.
