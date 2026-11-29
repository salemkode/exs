import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, appendFileSync, symlinkSync, readlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { guard } from '../src/guard.ts';
import { upsertBlock, RULE, addGuard, setup } from '../src/setup.ts';
import { startMcp } from '../src/mcp.ts';
import { PassThrough } from 'node:stream';

function repo() {
  const d = mkdtempSync(join(tmpdir(), 'exs-guard-'));
  execFileSync('git', ['init', '-q'], { cwd: d });
  mkdirSync(join(d, 'apps', 'mobile'), { recursive: true });
  writeFileSync(join(d, 'apps', 'mobile', 'package.json'), '{}');
  writeFileSync(join(d, 'apps', 'mobile', 'app.config.ts'), 'export default {}');
  const other = mkdtempSync(join(tmpdir(), 'exs-guard-other-'));
  return { d, app: join(d, 'apps', 'mobile'), other };
}

test('guard blocks local native builds of an Expo app, from the app or the monorepo root', () => {
  const { d, app } = repo();
  for (const cmd of ['npx expo run:ios', 'bunx expo prebuild --clean', 'bun run ios', 'bun run ios:dev', 'bun run --cwd apps/mobile ios',
    'APP_VARIANT=dev npm run android', 'cd ios && pod install', 'xcodebuild -workspace ios/MyApp.xcworkspace -scheme MyApp build',
    'cd android && ./gradlew assembleDebug', 'yarn ios']) {
    assert.ok(guard(cmd, app), `should block: ${cmd}`);
  }
  assert.ok(guard('bun run ios', d), 'monorepo root');
  assert.ok(guard(`cd ${app} && npx expo run:ios`, '/'), 'cd prefix');
});

test('guard allows exs, escapes, unrelated commands and non-Expo projects', () => {
  const { app, other } = repo();
  for (const cmd of ['exs build ios', 'EXS_DIRECT=1 npx expo run:ios --device', 'bun test ios/foo.test.ts', 'git log -- ios',
    'bun run typecheck', 'ls android', 'grep -rn xcodebuild docs', 'bunx expo start --dev-client --port 8082']) {
    assert.equal(guard(cmd, app), null, `should allow: ${cmd}`);
  }
  assert.equal(guard('pod install', other), null, 'not an Expo app');
  assert.equal(guard('xcodebuild -workspace X.xcworkspace build', other), null);
});

test('hook speaks the PreToolUse deny format through bin/exs', async () => {
  const { app } = repo();
  const bin = join(import.meta.dirname, '..', 'bin', 'exs');
  const out = (payload: object) => new Promise<string>((res) => {
    const p = spawn(bin, ['hook'], { env: { ...process.env, EXS_HOME: mkdtempSync(join(tmpdir(), 'exs-h-')) } });
    let s = ''; p.stdout.on('data', (d) => { s += d; }); p.on('close', () => res(s));
    p.stdin.end(JSON.stringify(payload));
  });
  const denied = JSON.parse(await out({ tool_name: 'Bash', tool_input: { command: 'npx expo run:ios' }, cwd: app }));
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /exs build ios/);
  assert.equal(await out({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: app }), '');
});

test('setup rule block is inserted once and replaced in place', () => {
  const once = upsertBlock('# Mine\n\ntext\n', RULE);
  assert.ok(once.startsWith('# Mine') && once.includes('Native builds (exs)'));
  assert.equal(upsertBlock(once, RULE), once);
  const hooks: Parameters<typeof addGuard>[0] = {};
  assert.equal(addGuard(hooks, '/opt/homebrew/bin/exs hook', 'Bash'), true);
  assert.equal(addGuard(hooks, '/opt/homebrew/bin/exs hook', 'Bash'), false);
});

test('MCP server: initialize carries the instructions, tools/list has build and wait', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: string[] = [];
  output.on('data', (d) => lines.push(...String(d).split('\n').filter(Boolean)));
  const done = startMcp({ coordinator: 'http://127.0.0.1:9', token: 't', home: tmpdir() } as never, input as never, output as never);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'build', arguments: { cwd: 'relative', platform: 'ios' } } })}\n`);
  await new Promise((r) => setTimeout(r, 200));
  input.end();
  await done;
  const byId = Object.fromEntries(lines.map((l) => JSON.parse(l)).map((m) => [m.id, m]));
  assert.match(byId[1].result.instructions, /Rules for every agent/);
  assert.deepEqual(byId[2].result.tools.map((t: { name: string }) => t.name), ['build', 'wait', 'status', 'logs']);
  assert.equal(byId[3].result.isError, true);
  assert.match(byId[3].result.content[0].text, /absolute/);
});

test('dev-client deep link points the app at a Metro port', async () => {
  const { devClientUrl } = await import('../src/appid.ts');
  assert.equal(devClientUrl('exp+myapp', 'localhost', 8097), 'exp+myapp://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8097');
});

test('setup dry run reports every planned change without touching the home or running Claude', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'exs-setup-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const r = await setup('/exs/bin/exs', home, { dryRun: true, claude: async () => assert.fail('Claude ran') });
  for (const expected of ['.agents/skills/exs/SKILL.md', '.claude/skills/exs', '.claude/CLAUDE.md',
    '.claude/settings.json', '.codex/config.toml', '.codex/hooks.json', '.codex/AGENTS.md', 'mcp add', '.agents/exs-setup.json']) {
    assert.ok(r.done.some((entry) => entry.includes(expected)), expected);
  }
  assert.deepEqual(readdirSync(home), ['.claude', '.codex']);
  assert.deepEqual(readdirSync(join(home, '.claude')), []);
  assert.deepEqual(readdirSync(join(home, '.codex')), []);
});

test('setup on an empty home skips uninstalled agents and creates no files', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'exs-setup-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const r = await setup('/exs/bin/exs', home, { claude: async () => assert.fail('Claude ran') });
  assert.deepEqual(r.done, []);
  assert.equal(r.skipped.length, 2);
  assert.deepEqual(readdirSync(home), []);
});

test('setup uninstall removes owned entries and preserves existing permissions and later edits', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'exs-setup-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const settings = join(home, '.claude', 'settings.json');
  const rule = join(home, '.claude', 'CLAUDE.md');
  const toml = join(home, '.codex', 'config.toml');
  const userConfig = join(home, '.claude.json');
  const calls: string[][] = [];
  const userMcp: Record<string, { command: string; args: string[] }> = { other: { command: 'user-tool', args: [] } };
  const exs = "/path to/bin/exs";
  const claude = async (args: string[]) => {
    calls.push(args);
    if (args[1] === 'add') userMcp.exs = { command: exs, args: ['mcp'] };
    if (args[1] === 'remove') delete userMcp.exs;
    writeFileSync(userConfig, JSON.stringify({ mcpServers: userMcp }));
  };
  writeFileSync(userConfig, JSON.stringify({ mcpServers: userMcp }));
  writeFileSync(settings, '{"permissions":{"allow":["mcp__exs","Bash(other:*)"]}}');
  writeFileSync(rule, '# My rules\n\n');
  writeFileSync(toml, '# User settings\nmodel = "local"\n');
  await setup(exs, home, { claude });
  await setup(exs, home, { claude });
  const config = JSON.parse(readFileSync(settings, 'utf8'));
  assert.deepEqual(config.permissions.allow, ['mcp__exs', 'Bash(other:*)', 'Bash(exs:*)']);
  assert.equal(config.hooks.PreToolUse[0].hooks[0].command, "'/path to/bin/exs' hook");
  config.hooks.PreToolUse[0].hooks.push({ type: 'command', command: 'later-hook' });
  config.permissions.allow.push('Bash(later:*)');
  writeFileSync(settings, JSON.stringify(config));
  appendFileSync(rule, '\nLater notes.\n');
  appendFileSync(toml, '\n[other]\nvalue = true\n');
  await setup(exs, home, { claude, uninstall: true });
  assert.deepEqual(calls, [['mcp', 'add', '--scope', 'user', 'exs', '--', exs, 'mcp'], ['mcp', 'remove', '--scope', 'user', 'exs']]);
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), {
    permissions: { allow: ['mcp__exs', 'Bash(other:*)', 'Bash(later:*)'] },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'later-hook' }] }] },
  });
  assert.equal(readFileSync(rule, 'utf8'), '# My rules\n\n\nLater notes.\n');
  assert.equal(readFileSync(toml, 'utf8'), '# User settings\nmodel = "local"\n\n[other]\nvalue = true\n');
  assert.deepEqual(readdirSync(join(home, '.codex')), ['config.toml']);
  assert.equal(existsSync(join(home, '.agents')), false);
  assert.deepEqual(JSON.parse(readFileSync(userConfig, 'utf8')).mcpServers, userMcp);
});

test('setup skips user-provided MCP registrations and skill links', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'exs-setup-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex', 'skills'), { recursive: true });
  const claudePath = join(home, '.claude.json');
  const claudeConfig = '{"mcpServers":{"exs":{"command":"my-custom-exs"}}}';
  writeFileSync(claudePath, claudeConfig);
  const toml = join(home, '.codex', 'config.toml');
  const codexConfig = '[mcp_servers."exs"]\ncommand = "my-custom-exs"\n';
  writeFileSync(toml, codexConfig);
  const link = join(home, '.codex', 'skills', 'exs');
  symlinkSync('/existing-skill', link);
  const claude = async () => assert.fail('existing MCP registration was touched');
  await setup('/exs/bin/exs', home, { claude });
  await setup('/exs/bin/exs', home, { claude, uninstall: true });
  assert.equal(readFileSync(claudePath, 'utf8'), claudeConfig);
  assert.equal(readFileSync(toml, 'utf8'), codexConfig);
  assert.equal(readlinkSync(link), '/existing-skill');
});

test('setup writes through symlinked dotfiles, survives a missing claude CLI, and refreshes an old exs block', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'exs-setup-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, 'dotfiles'));
  const real = join(home, 'dotfiles', 'CLAUDE.md');
  const old = '<!-- exs:begin (managed by `exs setup`) -->\nold rules\n<!-- exs:end -->';
  writeFileSync(real, `# mine\n\n${old}\n`);
  symlinkSync(real, join(home, '.claude', 'CLAUDE.md'));
  const claude = async () => { throw Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }); };
  const r = await setup('/exs/bin/exs', home, { claude });
  assert.ok(r.skipped.some((s) => /claude CLI not found/.test(s)), r.skipped.join('\n'));
  assert.equal(readlinkSync(join(home, '.claude', 'CLAUDE.md')), real);
  assert.equal(readFileSync(real, 'utf8'), `# mine\n\n${RULE}\n`);
  assert.ok(existsSync(join(home, '.claude', 'settings.json')));
  await setup('/exs/bin/exs', home, { claude, uninstall: true });
  assert.equal(readFileSync(real, 'utf8'), '# mine\n\n\n');
});
