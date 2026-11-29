/** The rules every agent follows, printed by `exs instructions` and sent as the MCP server's instructions. */
export const INSTRUCTIONS = `# Building native apps with exs

exs is this Mac's build server for Expo / React Native apps. It builds each native binary once per
@expo/fingerprint and shares it with every worktree, agent and Mac. A worktree that matches a stored build gets
its .app or .apk in about a second, with no ios/, android/, Pods or DerivedData in the worktree.

## Rules for every agent

- Get iOS simulator and Android emulator builds of an Expo app only from exs. Do not run \`expo run:ios\`,
  \`expo run:android\`, \`expo prebuild\`, \`bun run ios\` / \`ios:dev\` / \`android\`, \`pod install\`,
  \`xcodebuild\` or \`./gradlew assemble*\` in a worktree. Local builds can take several minutes and leave several gigabytes of build output per worktree.
- Build: \`exs build ios\` (or \`android\`) from the app or monorepo root. It prints the artifact path.
  Add \`--json\` for {status, key, artifactPath, appId}. Add \`--release\` for a JS-embedded build.
  Over MCP: the \`build\` tool, then \`wait\` with the jobId while it says "building".
- Pass the same env the project's script uses, the way the script sets it: \`APP_VARIANT=dev exs build ios\`
  for \`ios:dev\`. exs carries APP_VARIANT, EXPO_PUBLIC_* and the names in package.json "exs.env" to the build.
- Use a simlock lease when agents share simulators or emulators. \`exs install ios --port <metro port>\`
  builds or reuses the binary, installs it and opens its dev client on your Metro port. Without --port
  it launches the app normally. Android uses adb reverse and a dev-client deep link.
  Without simlock, use \`--device <UDID|booted>\` on iOS or \`--device <serial>\` on Android. exs can also
  select the single booted iOS simulator or connected Android device. Never use another caller's device.
- Debug builds load JS from Metro. Start Metro yourself on your assigned port, for example
  \`APP_VARIANT=dev bunx expo start --dev-client --port <port>\`. JS-only edits never need a new native build.
- A native change (a native dependency, a config plugin, app.config native fields) gives a new fingerprint.
  Run \`exs build\` again: exs rebuilds it once, incrementally, and every other worktree reuses it.
- When a build fails, read \`exs logs <jobId>\`. Do not fall back to a local build to get around it. If the
  task really needs one (a signed device or App Store build, which exs does not make), prefix the command with
  \`EXS_DIRECT=1\` and say why in your reply.
- Preserve the shared data directory (~/.exs, or ~/.expo-server for older installations) and leave the
  daemon running (LaunchAgent dev.exs.daemon). Other agents may be using them.
- \`exs status\` shows workers, active builds and cache hits. \`exs fingerprint ios\` prints the key without building.
`;
