# exs: fingerprinted build server — design

## Intent

Native builds of the same app are repeated across many git worktrees: parallel AI
agents each get a worktree, and each worktree builds its own `ios/`, Pods and
DerivedData (several GB each, hundreds of GB across a busy machine). Most apps
are Expo / React Native projects with continuous native generation (`ios/`,
`android/` git-ignored). The goals: never build the same native binary twice,
never keep two build folders for the same app, route every build through one
server on the machine that decides what is fastest, and scale out to more Macs.

## Goals

- **Never build the same native binary twice.** A build is identified by a
  key; if the key exists, return the stored artifact instantly.
- **Single-flight.** Two requests for the same key while it is building share
  one build.
- **One build folder per project, not per worktree.** Builds run in a
  server-owned workspace per (project, platform), so Pods, Gradle and
  DerivedData stay warm across worktrees, and worktrees hold no build output.
- **Always-on local daemon** (LaunchAgent) with a CLI client.
- **Scale out to more Macs** by adding workers; the coordinator schedules.
- **Bounded disk.** LRU eviction of artifacts and workspaces under a budget.

## Non-goals (v1)

- Signed device / store builds (no code signing, no provisioning). v1 builds
  iOS Simulator `.app` and Android `.apk` (debug, or release with JS included).
- Replacing EAS or Metro. JS changes for debug builds still flow through Metro;
  only the native binary is cached.
- Driving simulators. Installing stays with the user's tools (simlock/argent,
  or `exs run`, which hands the binary to `expo run:<platform> --binary`).

## Anti-goals

- Returning a binary that does not match the source (a wrong cache hit is worse
  than a slow build). The worker re-fingerprints the synced source and refuses
  to publish when it does not match the requested key.
- Deleting anything from the user's worktrees automatically. `exs prune` is
  dry-run unless `--delete` is passed.

## The key (fingerprint)

`key = sha256(fingerprint, platform, variant, toolchain, [sourceHash])`, shown
as the first 24 hex chars.

- `fingerprint`: `@expo/fingerprint` `createFingerprintAsync(root, {platforms})`,
  the same hash Expo uses for "do I need a new native build". Uses the
  project's own copy from `node_modules` when installed (same version on every
  machine, because the lockfile is part of the fingerprint), otherwise the
  bundled copy.
- `platform`: `ios` (simulator) | `android`.
- `variant`: `debug` | `release`. Release embeds the JS bundle, so its key also
  includes `sourceHash` (a hash of every file that is shipped to the worker).
- `toolchain`: iOS uses the Xcode version (`27.1`), Android uses the JDK major.
  Workers must match it exactly.

## Architecture

```
 worktree A ─┐                  ┌─ worker: this Mac (ios, android)
 worktree B ─┼─ exs CLI ─HTTP─► coordinator ─┼─ worker: Mac #2 (ios)
 Mac #2 CLI ─┘   (fingerprint,   (sqlite,     └─ worker: Mac #3 …
                  source upload)  artifact store, scheduler)
```

One process type, `exs`, with roles:

- `exs daemon`: coordinator **and** a local worker (the default on this Mac).
- `exs worker --coordinator URL --token T`: worker only (other Macs).
- `exs build|run|status|prune|fingerprint`: client commands.

### Coordinator

- HTTP JSON API on `127.0.0.1:7787` by default (`listen` config for LAN or
  Tailscale). Bearer token from `~/.expo-server/config.json`.
- SQLite (`node:sqlite`) holds artifacts, jobs and workers.
- Artifact store `~/.expo-server/store/<key>/` holds the artifact (`.app`
  directory or `.apk`), `artifact.tgz` (for remote download), and `meta.json`.
- Endpoints:
  - `POST /v1/builds` → `{status:"hit", artifact}` or `{status, jobId, needsSource}`.
    Joins an existing queued or running job for the same key.
  - `PUT /v1/jobs/:id/source` (tgz) or source `{kind:"path"}` when the client
    and the worker share a host.
  - `GET /v1/jobs/:id?wait=s`: long-poll status. `GET /v1/jobs/:id/log`: the log.
  - `GET /v1/artifacts/:key` (meta), `GET /v1/artifacts/:key/download` (tgz).
  - Worker: `POST /v1/workers/register`, `GET /v1/workers/:id/next?wait=s`
    (long-poll and heartbeat), `POST /v1/jobs/:id/log`,
    `PUT /v1/jobs/:id/artifact`, `POST /v1/jobs/:id/fail`.
  - `GET /v1/status`: workers, queue, hit and miss counters, store size.

### Scheduler

A job is eligible for a worker that supports the platform, matches the
toolchain exactly, has free slots, and has free disk above `minFreeDiskGB`.
Among eligible workers, the score is:
`+100 if it has a warm workspace for this project+platform`,
`-50 * running/slots`, `+cpus`. A worker that misses heartbeats for 60 s is
marked offline and its running jobs are re-queued (at most 2 attempts). A
queued job without source after 10 min fails.

### Worker build pipeline

1. Sync the source into `~/.expo-server/work/<projectId>/<platform>/src`
   (rsync, preserving mtimes, `--delete`, excluding `node_modules`, `ios/build`,
   `ios/Pods`, `android/.gradle`, `android/**/build`, and also `ios/` and
   `android/` when they are git-ignored, since the generated native dirs belong
   to the workspace).
2. Install JS deps when the lockfile hash changed (npm, pnpm, yarn or bun by
   lockfile).
3. Re-fingerprint and compare with the job's fingerprint. Refuse on mismatch.
4. CNG: if the native dir is not tracked, run `expo prebuild --platform P
   --no-install` (no `--clean`, so Pods stay warm; retry once with `--clean`
   if the build fails).
5. iOS: `pod install` when the Podfile.lock or Podfile hash changed, then
   `xcodebuild -workspace … -scheme … -configuration Debug|Release -sdk
   iphonesimulator -destination 'generic/platform=iOS Simulator'
   -derivedDataPath <ws>/derived CODE_SIGNING_ALLOWED=NO build`.
   Android: `./gradlew assembleDebug|assembleRelease`.
6. Upload the artifact (tgz) to the coordinator. A local worker moves it in
   directly.

Per-worker `slots` defaults to 1 (native builds already use every core).

### Client

`exs build [--platform ios|android] [--variant debug|release] [--json]`:
fingerprint locally, ask the coordinator, upload the source if asked, stream
progress, and print the artifact path. On the coordinator host that path is
inside the store, so nothing is copied. On another Mac the artifact is
downloaded into `~/.expo-server/cache/<key>/`. `exs run ios -- <expo args>`
builds, then calls `npx expo run:ios --binary <path> …`.

### Disk

- `storeBudgetGB` (default 20): LRU by last access.
- `workspaceBudgetGB` (default 40): LRU eviction of whole workspaces.
- `exs prune [--delete]`: report (and optionally remove) build output that
  duplicates the server's job in the user's worktrees (`ios/build`,
  `ios/Pods`, `android/app/build`, `android/.gradle`, per-worktree
  DerivedData). It is a dry run by default.

## Approaches considered

1. **Coordinator + workers with fingerprint keys and server-owned workspaces
   (chosen).** It is correct by construction (Expo's own fingerprint), dedupes
   both artifacts and build folders, and gets warm incremental builds across
   worktrees.
2. **Shared cache layers only (ccache, Gradle remote cache, a shared
   DerivedData).** Builds still run per worktree and still create per-worktree
   build folders. Xcode embeds absolute paths, so sharing across worktree paths
   rarely hits. It does not meet "never build twice".
3. **Bazel or Buck remote execution.** It is the most granular, but needs
   rewriting every project's build. Far too heavy for Expo apps.

## Calls made without the user (correct me)

- The cut-off "So it should…" was read as "scale out to more Macs".
- The CLI is named `exs`, the port is 7787, and data lives in `~/.expo-server`.
- TypeScript on Node 26 (native type stripping, `node:sqlite`), with
  `@expo/fingerprint` as the only runtime dependency.
- v1 covers simulator and emulator builds, no signing.
- The default budgets are 20 GB of store and 40 GB of workspaces, because the
  disk is tight.

## Left to the builder

The exact SQLite schema, log streaming format, CLI output styling and test
fixtures.
