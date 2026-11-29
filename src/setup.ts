import { execFile } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual, promisify } from 'node:util';

const run = promisify(execFile);
const BEGIN = '<!-- exs:begin (managed by `exs setup`) -->';
const END = '<!-- exs:end -->';
const MCP_BEGIN = '# exs:begin (managed by exs setup)';
const MCP_END = '# exs:end';
const STATE = '.agents/exs-setup.json';
const SKILL_DIR = '.agents/skills/exs';
const PERMISSIONS = ['mcp__exs', 'Bash(exs:*)'];

export const RULE = `${BEGIN}
# Native builds (exs)

- Build iOS simulator and Android emulator binaries of Expo apps with \`exs build ios|android\` or the exs MCP \`build\` tool. It builds once per fingerprint and shares the result across worktrees, agents and workers. A PreToolUse hook blocks redundant local builds in worktrees.
- Install with \`exs install ios|android\` and start Metro on your assigned port. Use simlock leases to share devices safely between agents. For a standalone device, use \`--device <address>\` or the single available device.
- Use \`EXS_DIRECT=1 <command>\` for builds exs cannot make, such as signed device or App Store builds. Run \`exs instructions\` for the full workflow.
${END}`;

const SKILL = `---
name: exs
description: Build, run or install Expo and React Native apps for iOS Simulator and Android Emulator through the shared exs build server.
---

exs builds each native binary once per fingerprint and shares it with worktrees, agents and workers.

1. Check the server with \`exs status\`. If it is unavailable, tell the user so they can restore it.
2. Read \`exs instructions\` for the workflow in this version.
3. Run \`APP_VARIANT=dev exs install ios\` to build or reuse, install and launch, then start Metro on your port. Use a simlock lease when sharing devices across agents.
`;

const paths = {
  claude: { dir: '.claude', rule: '.claude/CLAUDE.md', settings: '.claude/settings.json', link: '.claude/skills/exs', matcher: 'Bash' },
  codex: { dir: '.codex', rule: '.codex/AGENTS.md', settings: '.codex/hooks.json', link: '.codex/skills/exs', matcher: '*' },
  claudeMcp: '.claude.json',
  codexMcp: '.codex/config.toml',
  skill: `${SKILL_DIR}/SKILL.md`,
};
const agentNames = ['claude', 'codex'] as const;

type Hook = { command?: string; type?: string; timeout?: number };
type Group = { matcher?: string; hooks?: Hook[] };
type Settings = { permissions?: { allow?: string[] }; hooks?: Record<string, Group[]> };
type TextChange = { kind: 'text'; added: string; created: boolean };
type SettingsChange = {
  kind: 'settings';
  permissions: string[];
  permissionContainers: { permissions: boolean; allow: boolean };
  hook?: { matcher: string; entry: Hook; hooks: boolean; event: boolean };
  created: boolean;
};
type Change = TextChange | SettingsChange | { kind: 'link'; target: string } | { kind: 'mcp'; command: string };
type State = { files: Record<string, Change>; dirs: string[] };
type Step = { path: string; label: string; change?: Change; run: () => void | Promise<void> };

function readText(path: string) {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function installedAt(path: string) {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function inspect(path: string) {
  try { return lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function writeText(target: string, contents: string) {
  // Dotfile managers symlink these files: write through the link, keep the link.
  const path = inspect(target)?.isSymbolicLink() ? realpathSync(target) : target;
  const info = inspect(path);
  if (info && !info.isFile()) throw new Error(`expected a regular file at ${path}`);
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, contents, { flag: 'wx', mode: info ? info.mode & 0o777 : 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function shellQuote(arg: string) {
  return /^[\w./:-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
}

function appended(text: string, block: string) {
  return `${text ? '\n\n' : ''}${block}\n`;
}

export function upsertBlock(text: string, block: string) {
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END, start);
  if (start >= 0 && end > start) return text.slice(0, start) + block + text.slice(end + END.length);
  return text + appended(text, block);
}

function hasGuard(groups: Group[] = []) {
  return groups.some((group) => group.hooks?.some(({ command }) =>
    /(?:^|\/)exs['"]? hook$/.test(command ?? '')));
}

export function addGuard(hooks: Record<string, Group[]>, command: string, matcher: string) {
  if (hasGuard(hooks.PreToolUse)) return false;
  (hooks.PreToolUse ??= []).push({ matcher, hooks: [{ type: 'command', command, timeout: 10 }] });
  return true;
}

function addSettings(s: Settings, hookCmd: string, matcher: string, claude: boolean, created: boolean) {
  const change: SettingsChange = {
    kind: 'settings', permissions: [], created,
    permissionContainers: { permissions: s.permissions === undefined, allow: s.permissions?.allow === undefined },
  };
  if (claude) {
    const allow = ((s.permissions ??= {}).allow ??= []);
    for (const permission of PERMISSIONS) {
      if (allow.includes(permission)) continue;
      allow.push(permission);
      change.permissions.push(permission);
    }
  }
  const hooksMissing = s.hooks === undefined;
  const eventMissing = s.hooks?.PreToolUse === undefined;
  if (addGuard(s.hooks ??= {}, hookCmd, matcher)) {
    const entry = s.hooks.PreToolUse.at(-1)?.hooks?.[0];
    if (entry) change.hook = { matcher, entry, hooks: hooksMissing, event: eventMissing };
  }
  return change;
}

function removeSettings(s: Settings, change: SettingsChange) {
  const { permissions, permissionContainers, hook } = change;
  const allow = s.permissions?.allow;
  if (permissions.length && allow && s.permissions) {
    for (const permission of permissions) {
      const index = allow.indexOf(permission);
      if (index >= 0) allow.splice(index, 1);
    }
    if (permissionContainers.allow && !allow.length) {
      delete s.permissions.allow;
      if (permissionContainers.permissions && !Object.keys(s.permissions).length) delete s.permissions;
    }
  }
  if (!hook || !s.hooks?.PreToolUse) return;
  const groups = s.hooks.PreToolUse;
  const groupIndex = groups.findIndex((group) => group.matcher === hook.matcher &&
    group.hooks?.some((entry) => isDeepStrictEqual(hook.entry, entry)));
  const group = groups[groupIndex];
  if (group?.hooks) {
    const index = group.hooks.findIndex((entry) => isDeepStrictEqual(hook.entry, entry));
    group.hooks.splice(index, 1);
    if (!group.hooks.length && Object.keys(group).length === 2) groups.splice(groupIndex, 1);
  }
  if (hook.event && !groups.length) delete s.hooks.PreToolUse;
  if (hook.hooks && !Object.keys(s.hooks).length) delete s.hooks;
}

function claudeMcp(home: string) {
  const config: { mcpServers?: Record<string, { command?: string; args?: string[]; type?: string; env?: object }> } =
    JSON.parse(readText(join(home, paths.claudeMcp)) || '{}');
  return config.mcpServers?.exs;
}

function hasCodexMcp(toml: string) {
  const server = '(?:exs|"exs"|\'exs\')';
  const mcp = '(?:mcp_servers|"mcp_servers"|\'mcp_servers\')';
  const sections = new RegExp(`^\\s*(?:\\[\\[?\\s*)?${mcp}\\s*\\.\\s*${server}\\s*[.\\]=]`, 'm');
  const table = new RegExp(`^\\s*\\[\\s*${mcp}\\s*\\][^\\n]*\\n([^\\[]*)`, 'm');
  const inline = toml.match(new RegExp(`^\\s*${mcp}\\s*=\\s*\\{([^\\n]*)`, 'm'))?.[1];
  return sections.test(toml) || new RegExp(`^\\s*${server}\\s*[.=]`, 'm').test(toml.match(table)?.[1] ?? '') ||
    (inline !== undefined && new RegExp(`(?:^|,)\\s*${server}\\s*=`).test(inline));
}

function codexMcpBlock(exsBin: string) {
  const tools = ['build', 'wait', 'status', 'logs'].map((tool) =>
    `[mcp_servers.exs.tools.${tool}]\napproval_mode = "approve"`);
  return [MCP_BEGIN, `[mcp_servers.exs]\ncommand = ${JSON.stringify(exsBin)}\nargs = ["mcp"]\ntool_timeout_sec = 900`,
    ...tools, MCP_END].join('\n\n');
}

export function agentStatus(home = homedir()) {
  return agentNames.map((name) => {
    const agent = paths[name];
    const installed = installedAt(join(home, agent.dir));
    if (!installed) return { name, installed, configured: false };
    try {
      const s: Settings = JSON.parse(readText(join(home, agent.settings)) || '{}');
      const mcp = name === 'claude' ? claudeMcp(home) : hasCodexMcp(readText(join(home, paths.codexMcp)));
      const configured = Boolean(mcp && hasGuard(s.hooks?.PreToolUse) && existsSync(join(home, agent.link, 'SKILL.md')) &&
        readText(join(home, agent.rule)).includes(BEGIN) &&
        (name === 'codex' || PERMISSIONS.every((p) => s.permissions?.allow?.includes(p))));
      return { name, installed, configured };
    } catch {
      return { name, installed, configured: false };
    }
  });
}

function installSteps(exsBin: string, home: string, claude: (args: string[]) => Promise<void>, skipped: string[]) {
  const steps: Step[] = [];
  const file = (path: string) => join(home, path);
  const agents = agentNames.filter((name) => {
    const dir = file(paths[name].dir);
    if (installedAt(dir)) return true;
    skipped.push(`${name} is not installed (${dir})`);
    return false;
  });
  if (!agents.length) return steps;
  const append = (path: string, before: string, block: string) => {
    const added = appended(before, block);
    steps.push({
      path, label: `write ${file(path)}`, change: { kind: 'text', added, created: !inspect(file(path)) },
      run: () => writeText(file(path), before + added),
    });
  };
  const skill = inspect(file(paths.skill));
  // A skill from an older exs (same name, different text) is ours to refresh.
  const oldSkill = skill?.isFile() && readText(file(paths.skill)) !== SKILL && /^---\nname: exs\n/.test(readText(file(paths.skill)));
  if (!skill || oldSkill) {
    steps.push({ path: paths.skill, label: `write ${file(paths.skill)}`,
      change: { kind: 'text', added: SKILL, created: true }, run: () => writeText(file(paths.skill), SKILL) });
  }
  for (const name of agents) {
    const agent = paths[name];
    if (!inspect(file(agent.link))) steps.push({
      path: agent.link, label: `link ${file(agent.link)} → ${file(SKILL_DIR)}`,
      change: { kind: 'link', target: file(SKILL_DIR) }, run: () => symlinkSync(file(SKILL_DIR), file(agent.link)),
    });
    const rules = readText(file(agent.rule));
    if (!rules.includes(BEGIN)) append(agent.rule, rules, RULE);
    else if (!rules.includes(RULE)) {
      // An older exs wrote a different block: replace it in place so the rules match this version.
      steps.push({
        path: agent.rule, label: `update the exs block in ${file(agent.rule)}`, change: { kind: 'text', added: RULE, created: false },
        run: () => writeText(file(agent.rule), upsertBlock(readText(file(agent.rule)), RULE)),
      });
    }
    const s: Settings = JSON.parse(readText(file(agent.settings)) || '{}');
    const change = addSettings(s, `${shellQuote(exsBin)} hook`, agent.matcher, name === 'claude', !inspect(file(agent.settings)));
    if (change.hook || change.permissions.length) steps.push({
      path: agent.settings, label: `write ${file(agent.settings)}`, change,
      run: () => writeText(file(agent.settings), `${JSON.stringify(s, null, 2)}\n`),
    });
    if (name === 'claude' && !claudeMcp(home)) {
      const args = ['mcp', 'add', '--scope', 'user', 'exs', '--', exsBin, 'mcp'];
      steps.push({
        path: paths.claudeMcp, label: `run claude ${args.map(shellQuote).join(' ')} (updates ${file(paths.claudeMcp)})`,
        change: { kind: 'mcp', command: exsBin }, run: () => claude(args),
      });
    }
    if (name === 'codex') {
      const toml = readText(file(paths.codexMcp));
      if (!hasCodexMcp(toml)) {
        if (/^\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*=\s*\{/m.test(toml)) {
          skipped.push(`Codex MCP in ${file(paths.codexMcp)} uses an inline table; add exs to that table`);
        } else append(paths.codexMcp, toml, codexMcpBlock(exsBin));
      }
    }
  }
  return steps;
}

function uninstallSteps(state: State, home: string, claude: (args: string[]) => Promise<void>, skipped: string[]) {
  const steps: Step[] = [];
  const agentFiles = agentNames.flatMap((name) => [paths[name].rule, paths[name].settings, paths[name].link]);
  for (const path of [...agentFiles, paths.claudeMcp, paths.codexMcp, paths.skill]) {
    const change = state.files[path];
    if (!change) continue;
    const target = join(home, path);
    const info = inspect(target);
    if (!info) continue;
    if (change.kind === 'mcp') {
      const entry = claudeMcp(home);
      if (entry?.command !== change.command || !isDeepStrictEqual(entry.args, ['mcp']) ||
          (entry.type && entry.type !== 'stdio') || Object.keys(entry.env ?? {}).length) {
        if (entry) skipped.push(`preserving changed Claude MCP registration in ${target}`);
        continue;
      }
      steps.push({ path, label: `run claude mcp remove --scope user exs (updates ${target})`,
        run: () => claude(['mcp', 'remove', '--scope', 'user', 'exs']) });
      continue;
    }
    if (change.kind === 'link') {
      if (info.isSymbolicLink() && readlinkSync(target) === change.target) {
        steps.push({ path, label: `remove link ${target}`, run: () => rmSync(target) });
      } else skipped.push(`preserving changed link ${target}`);
      continue;
    }
    const followed = info.isSymbolicLink() ? statSync(target, { throwIfNoEntry: false }) : info;
    if (!followed?.isFile()) {
      skipped.push(`preserving changed file ${target}`);
      continue;
    }
    const before = readText(target);
    let after: string;
    let empty = false;
    if (change.kind === 'settings') {
      const s: Settings = JSON.parse(before);
      const old = JSON.stringify(s);
      removeSettings(s, change);
      if (JSON.stringify(s) === old) continue;
      empty = !Object.keys(s).length;
      after = `${JSON.stringify(s, null, 2)}\n`;
    } else {
      if (!before.includes(change.added) || (path === paths.skill && before !== change.added)) {
        skipped.push(`preserving changed file ${target}`);
        continue;
      }
      after = before.replace(change.added, '');
      empty = !after;
    }
    const remove = change.created && empty;
    steps.push({ path, label: `${remove ? 'remove' : 'write'} ${target}`,
      run: () => remove ? rmSync(target) : writeText(target, after) });
  }
  return steps;
}

function recordChange(state: State, step: Step) {
  const change = step.change;
  if (!change) return;
  const previous = state.files[step.path];
  if (change.kind === 'settings' && previous?.kind === 'settings') {
    change.created ||= previous.created;
    change.permissionContainers.permissions ||= previous.permissionContainers.permissions;
    change.permissionContainers.allow ||= previous.permissionContainers.allow;
    change.permissions = [...new Set([...previous.permissions, ...change.permissions])];
    change.hook ??= previous.hook;
  }
  state.files[step.path] = change;
}

export async function setup(exsBin: string, home = homedir(), {
  dryRun = false, uninstall = false,
  claude = async (args: string[]) => {
    const { CLAUDE_CONFIG_DIR: _customConfig, ...env } = process.env;
    await run('claude', args, { cwd: home, env: { ...env, HOME: home }, timeout: 15000 });
  },
} = {}) {
  const journal = join(home, STATE);
  const state: State = JSON.parse(readText(journal) || '{"files":{},"dirs":[]}');
  const skipped: string[] = [];
  const steps = uninstall ? uninstallSteps(state, home, claude, skipped) : installSteps(exsBin, home, claude, skipped);
  const done = steps.map((step) => step.label);
  const writeJournal = () => writeText(journal, `${JSON.stringify(state, null, 2)}\n`);
  if (uninstall) {
    if (!existsSync(journal)) return { done, skipped: [...skipped, 'no setup changes recorded for this home'] };
    done.push(`remove ${journal}`);
    for (const dir of [...state.dirs].reverse()) done.push(`remove ${join(home, dir)} if empty`);
    if (dryRun) return { done, skipped };
    for (const step of steps) {
      await step.run();
      delete state.files[step.path];
      writeJournal();
    }
    rmSync(journal);
    for (const dir of [...state.dirs].reverse()) {
      try { rmdirSync(join(home, dir)); } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    }
  } else if (steps.length) {
    // Record only new directories so uninstall can leave pre-existing directories alone.
    for (const path of [journal, ...steps.map((step) => join(home, step.path))]) {
      const missing = [];
      for (let dir = dirname(path); dir !== home && !existsSync(dir); dir = dirname(dir)) missing.unshift(relative(home, dir));
      for (const dir of missing) if (!state.dirs.includes(dir)) {
        state.dirs.push(dir);
        done.unshift(`create directory ${join(home, dir)}`);
      }
    }
    done.push(`write ${journal}`);
    if (dryRun) return { done, skipped };
    mkdirSync(dirname(journal), { recursive: true });
    for (const step of steps) {
      const previous = state.files[step.path];
      recordChange(state, step);
      writeJournal();
      mkdirSync(dirname(join(home, step.path)), { recursive: true });
      try {
        await step.run();
      } catch (error) {
        // Claude Code without its CLI on PATH (desktop app, IDE): register the MCP server later, keep going.
        if (step.change?.kind !== 'mcp' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        if (previous) state.files[step.path] = previous; else delete state.files[step.path];
        writeJournal();
        done.splice(done.indexOf(step.label), 1);
        skipped.push(`claude CLI not found; register the MCP server later with: claude mcp add --scope user exs -- ${shellQuote(exsBin)} mcp`);
      }
    }
  }
  return { done, skipped };
}
