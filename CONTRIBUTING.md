# Contributing to exs

Use macOS, Git, and Node.js 22.13+ on the 22.x line or Node.js 24+. Set up a
checkout with npm.

```sh
git clone https://github.com/salemkode/exs.git
cd exs
npm ci
npm run typecheck
test_home=$(mktemp -d)
HOME="$test_home" EXS_HOME="$test_home/data" npm test
npm run build
npm pack --dry-run
```

`bin/exs` uses the compiled build when available. A fresh source checkout can
run the same command through Node's TypeScript support. Install Xcode and
CocoaPods for iOS builds or the Android SDK and a compatible JDK (17 or
newer) for Android builds.

## Try a fixture

Run this from the exs checkout. The fixture exercises the CLI and fingerprint
without a native build or an existing coordinator.

```sh
exs_bin="$PWD/bin/exs"
fixture=$(mktemp -d)
mkdir -p "$fixture/home" "$fixture/app/ios"
cd "$fixture/app"
printf '%s\n' '{"name":"my-app","version":"1.0.0"}' > package.json
printf '%s\n' '{"expo":{"name":"My App","slug":"my-app"}}' > app.json
printf '%s\n' "platform :ios, '17.0'" > ios/Podfile
HOME="$fixture/home" EXS_HOME="$fixture/data" npm_config_yes=false "$exs_bin" fingerprint ios
```

For coordinator or worker integration tests, use a temporary `EXS_HOME` and
a free `EXS_PORT`, or use the fixtures in `test/` that bind to an ephemeral
port. Test agent setup with a temporary home and test device commands through
an injected runner.

## Changes and reviews

Open an issue to discuss a large change. Use a feature branch and make small,
focused commits with imperative subjects such as `Add Android SDK diagnostics`.
Add a regression test when changing observable behavior. Include the commands
you ran and their results in your pull request.
