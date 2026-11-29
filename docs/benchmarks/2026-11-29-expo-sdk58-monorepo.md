# Benchmark: a production Expo SDK 58 monorepo, exs vs. the usual agent flow (2026-11-29)

Machine: an Apple-silicon Mac (14 cores, Xcode 27.1, JDK 17). App: a production Expo SDK 58 app (React Native 0.86.3, bun
monorepo, app in `apps/mobile`, `APP_VARIANT=dev`). Debug iOS Simulator build (arm64) unless noted.

**Old way** means what an agent ran before exs: `bun run ios:dev`, i.e. `expo prebuild --clean` (with pod install), then the
Xcode build that `expo run:ios` does, with DerivedData in the worktree's `ios/build`. The simulator launch is excluded,
and so is `bun install`, which both flows need.

Other agents' simulators were running during the whole session. The 1-minute load average ranged from 15 to 970, and
it is noted next to each number. Each cold pair was run back to back to share the same load.

## Time

| Situation | Old way | exs | Notes |
|---|---|---|---|
| First build of a native config, cold | 779 s | 719 s | Run back to back (load 25 to 100). On a quieter machine the old way took 384 s. |
| Re-run in a worktree that already built, nothing native changed | 850 s | **2.0 s** (hit) | `prebuild --clean` deletes `ios/`, where DerivedData lives, so the old way rebuilds from scratch every time. |
| Another worktree on the same commit | cold build (384–779 s) | **2.0 s** (hit) | |
| JS-only edit | an agent usually re-runs `ios:dev`: 850 s | **2.2 s** (hit) | The fingerprint ignores JS. |
| Native change (an Info.plist key) | 877 s | **84–90 s** | exs: prebuild 4–5 s, pods 35–40 s, Xcode 33–38 s. The new value was checked in each built app. |
| Switch back to a worktree whose build exists | cold build | **4.2 s** (hit) | |
| Android, cold | not measured | 802 s | 138 MB APK. A repeat is a hit. |
| Expo's own EAS build cache (`buildCacheProvider: "eas"`) for this commit | miss after 14.6 s, then a local build and an upload of the build to EAS | not used | |

## Disk

| | Old way | exs |
|---|---|---|
| Per worktree that runs `ios:dev` | +6.2 GB (4.7 GB DerivedData, 1.2 GB Pods) | 0 |
| Per worktree that builds Android | about +2 GB (`app/build`, `.cxx`) | 0 |
| Shared, once per app | none | iOS workspace 8.8 GB, Android workspace about 5 GB, about 0.2 GB per stored build (`.app` 192 MB, `.apk` 138 MB) |
| Native build output in checkouts today | **74.5 GB** (73.6 GB of it from 29 checkouts of this one app) | can be reclaimed with `exs prune --delete` |

Global ceiling for exs: 40 GB of workspaces and 20 GB of stored builds, with the least recently used evicted first.

## Fixes this benchmark found

- The workspace was not a git repo, so `@expo/fingerprint` missed the monorepo's root `.gitignore` rule for
  `apps/mobile/ios/`. It hashed the generated `ios/` and refused the next build because the fingerprint did not match.
  Fix: an empty git repo in the workspace.
- exs used its own `@expo/fingerprint` 0.22. Fix: it now uses the copy next to the app's `expo` package (0.20.13), so its keys match `expo run` and EAS.
- Warm rebuilds were as slow as cold ones (Xcode 287 s), for two reasons. Syncing from another worktree gave identical
  files new mtimes, and a clean prebuild plus pod install rewrote 682 files with unchanged bytes (codegen output,
  project files, Pods support files) with new mtimes. Fix: identical files are not copied, and regenerated files whose
  bytes did not change get their previous mtime back. Xcode then dropped to 33–38 s.
- Opening a dev client with `simctl openurl` leaves an "Open in <app>?" prompt. Fix: `exs install --port` launches with
  `--initialUrl http://localhost:<port>`, which expo-dev-launcher reads. The bundle then loaded straight from Metro.

## Agents

A fresh `claude -p` and a fresh `codex exec` session were each told to "run `bun run ios:dev`". Both ran
`APP_VARIANT=dev exs build ios` instead and got the stored `.app`. Claude loaded the `exs` skill, and Codex followed
`exs instructions`.
