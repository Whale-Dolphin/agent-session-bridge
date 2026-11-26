import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { agentUnavailable, ENV, type Environment } from '@/environment';
import type { HarnessId } from '@agent-bridge/protocol';
import { agentTelemetryOff } from '@/agent/agentTelemetry';

export type AcpAgentConfig = {
  command: string;
  args: string[];
  /**
   * The agent's own terminal sign-in (ACP terminal auth), as arguments to `command`: where it is not
   * `<agent> login` and no Subscriptions account runs it. The daemon runs it to sign a machine in
   * (agentSignIn.ts); a not-signed-in notice names it.
   */
  signInArgs?: string[];
};

/** The ACP agents' names for the user (messages, cards), by their AgentBridge id. */
export const ACP_AGENT_NAMES: Record<string, string> = { opencode: 'OpenCode', gemini: 'Gemini', pi: 'Pi', kimi: 'Kimi', copilot: 'Copilot', grok: 'Grok', dsh: 'DeepSeek Harness', cursor: 'Cursor', antigravity: 'Antigravity' }

export const KNOWN_ACP_AGENTS: Record<string, AcpAgentConfig> = {
  // Its ACP flag depends on the version installed (geminiAcpArgs).
  gemini: { command: 'gemini', args: ['--acp'] },
  opencode: { command: 'opencode', args: ['acp'] },
  // DeepSeek Harness speaks ACP through its official "acp" profile (dsh 0.2+, @deepseek-ai/dsh-acp-app).
  dsh: { command: 'dsh', args: ['--profile', 'acp'] },
  // Grok Build: `grok agent stdio` runs the agent without its TUI, speaking ACP (grok 1.0.70).
  grok: { command: 'grok', args: ['agent', 'stdio'] },
  // GitHub Copilot CLI's ACP server, over stdio by default (docs.github.com, Copilot CLI ACP server; preview).
  copilot: { command: 'copilot', args: ['--acp'] },
  // Kimi Code: `kimi acp` runs it as an ACP server over stdio (@moonshot-ai/kimi-code 2.4).
  kimi: { command: 'kimi', args: ['acp'] },
  // Pi speaks its own RPC; the pi-acp bridge (npm pi-acp) runs `pi --mode rpc` and speaks ACP.
  pi: { command: 'pi-acp', args: [] },
  // Cursor CLI's ACP server over stdio (cursor.com/docs/cli/acp). Run as `cursor-agent`, the name its
  // installer also creates: `agent`, its main name, is Grok's too (Grok's installer links both).
  cursor: { command: 'cursor-agent', args: ['acp'] },
  // Antigravity CLI's ACP server over stdio (antigravity.google/docs/cli/acp), on the machine's own
  // `agy` sign-in. It replaced Gemini CLI for personal Google accounts (2026-06-18).
  antigravity: { command: 'agy', args: ['acp'], signInArgs: ['acp', '--login'] },
};

/** dsh 0.2 starts only when `import.meta.main` is set, which Node has from 24.2 on. */
const DSH_MIN_NODE: [number, number] = [24, 2];

/** A command's `--version` as major and minor ("v24.2.0" from Node, "0.67.0" from Gemini CLI). */
function readCommandVersion(command: string): [number, number] | undefined {
  const result = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 5_000 });
  const match = result.status === 0 ? result.stdout.trim().match(/^v?(\d+)\.(\d+)/) : null;
  return match ? [Number(match[1]), Number(match[2])] : undefined;
}

/**
 * Gemini CLI's ACP flag: `--acp` from 0.33.0 (2026-03-11, google-gemini/gemini-cli#21171), when
 * `--experimental-acp` was deprecated (it may be dropped); before, only the old one. Checked in both
 * packages (0.32.1 has only the old option, 0.33.0 both). The new one when the version cannot be read.
 */
const GEMINI_ACP_SINCE: [number, number] = [0, 33];

export function geminiAcpArgs(version: [number, number] | undefined = readCommandVersion('gemini')): string[] {
  const older = version !== undefined && (version[0] < GEMINI_ACP_SINCE[0] || (version[0] === GEMINI_ACP_SINCE[0] && version[1] < GEMINI_ACP_SINCE[1]));
  return [older ? '--experimental-acp' : '--acp'];
}

/**
 * Node binaries worth trying, best guesses first: this process's, PATH's, then common install places.
 * Not this process's when it is the app's Electron: without ELECTRON_RUN_AS_NODE (removed at start,
 * src/index.ts) that binary opens AgentBridge instead of printing a version, and the check hung
 * until its timeout.
 */
export function nodeCandidates(home: string = homedir(), execPath: string | null = process.versions.electron ? null : process.execPath): string[] {
  const nvm = join(home, '.nvm', 'versions', 'node');
  const nvmNodes = existsSync(nvm)
    ? readdirSync(nvm).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map((v) => join(nvm, v, 'bin', 'node'))
    : [];
  return [...(execPath ? [execPath] : []), 'node', join(home, '.local', 'node24', 'bin', 'node'), ...nvmNodes, '/opt/homebrew/bin/node', '/usr/local/bin/node'];
}

/**
 * How to run dsh: its own script under a Node new enough for it (the `dsh` on PATH runs under
 * whatever `node` comes first, where dsh 0.2 silently does nothing). Undefined if dsh is not
 * installed or no such Node is found.
 */
export function resolveDshCommand(readVersion: (node: string) => [number, number] | undefined = readCommandVersion, candidates: string[] = nodeCandidates()): { command: string; script: string } | undefined {
  let script: string | undefined;
  try {
    const found = spawnSync('/usr/bin/which', ['dsh'], { encoding: 'utf8', timeout: 5_000 }).stdout.trim();
    script = found ? realpathSync(found) : undefined;
  } catch {
    script = undefined;
  }
  if (!script) return undefined;
  for (const node of candidates) {
    if (node.startsWith('/') && !existsSync(node)) continue;
    const version = readVersion(node);
    if (version && (version[0] > DSH_MIN_NODE[0] || (version[0] === DSH_MIN_NODE[0] && version[1] >= DSH_MIN_NODE[1]))) return { command: node, script };
  }
  return undefined;
}

/** `opencode --version` of one binary, or undefined if it does not run (killed, missing, too slow). */
function readOpenCodeVersion(command: string): string | undefined {
  const result = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 5_000, windowsHide: true });
  const version = result.status === 0 ? result.stdout.trim().match(/\d+\.\d+\.\d+/)?.[0] : undefined;
  return version;
}

function compareVersions(a: string, b: string): number {
  const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/**
 * The OpenCode to run: the newest that answers `--version`, between the official installer's
 * binary (~/.opencode/bin) and the one on PATH. Either can be stale: an old npm `opencode-ai`
 * under nvm that macOS kills on launch, or an old official install, whose `opencode acp`
 * never answers initialize.
 */
export function resolveOpenCodeCommand(home: string = homedir(), readVersion: (command: string) => string | undefined = readOpenCodeVersion): string {
  const installed = join(home, '.opencode', 'bin', 'opencode');
  const candidates = [...(existsSync(installed) ? [installed] : []), 'opencode'];
  let best: { command: string; version: string } | undefined;
  for (const command of candidates) {
    const version = readVersion(command);
    if (version && (!best || compareVersions(version, best.version) > 0)) best = { command, version };
  }
  return best?.command ?? candidates[0];
}

/** dsh under a new enough Node; fails with what to install when there is none. */
function dshLaunch(args: string[]): { command: string; args: string[] } {
  const resolved = resolveDshCommand();
  if (!resolved) throw new Error('DeepSeek Harness 0.2 needs Node 24.2 or newer on this machine (and dsh installed).');
  return { command: resolved.command, args: [resolved.script, ...args] };
}

export type ResolvedAcpAgentConfig = {
  agentName: string;
  command: string;
  args: string[];
  /** For the agent's own environment: its telemetry switches (agentTelemetry.ts), for a known agent. */
  env: Record<string, string>;
};

export function resolveAcpAgentConfig(cliArgs: string[]): ResolvedAcpAgentConfig {
  if (cliArgs.length === 0) {
    throw new Error('Usage: agent-bridge acp <agent-name> or agent-bridge acp -- <command> [args]');
  }

  if (cliArgs[0] === '--') {
    const command = cliArgs[1];
    if (!command) {
      throw new Error('Missing command after "--". Usage: agent-bridge acp -- <command> [args]');
    }
    return {
      agentName: command,
      command,
      args: cliArgs.slice(2),
      env: {},
    };
  }

  const agentName = cliArgs[0];
  const known = KNOWN_ACP_AGENTS[agentName];
  if (known) {
    const passthroughArgs = cliArgs
      .slice(1)
      // Backward-compatible with old OpenCode docs/flags.
      .filter((arg) => !(agentName === 'opencode' && arg === '--acp'));
    const launch = agentName === 'dsh'
      ? dshLaunch(known.args)
      : { command: agentName === 'opencode' ? resolveOpenCodeCommand() : known.command, args: agentName === 'gemini' ? geminiAcpArgs() : known.args };
    // Its reporting off unless the user keeps it: in every start of it, a session's or a one-off's.
    const telemetryOff = agentTelemetryOff(agentName as HarnessId);
    return {
      agentName,
      command: launch.command,
      args: [...launch.args, ...telemetryOff.args, ...passthroughArgs],
      env: telemetryOff.env,
    };
  }

  return {
    agentName,
    command: agentName,
    args: cliArgs.slice(1),
    env: {},
  };
}

/**
 * Why `agent-bridge acp …` typed by hand may not run this agent here, or undefined: in AgentBridge Dev
 * only an agent whose home it keeps apart (environment.ts agents), and never a command of the user's
 * own (`--`), whose folders are unknown (Security, 11-19). The daemon's sessions check the same.
 */
export function acpRefusal(agentName: string, customCommand: boolean, env: Environment = ENV): string | undefined {
  if (customCommand && env.agents !== 'all') return `A command of your own is not available in ${env.name}: its folders are unknown.`
  return agentUnavailable(agentName, env)
}

