import { spawn } from 'node:child_process';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import type { RunRule } from './config.js';
import type { PathGuard } from './paths.js';

export class RunRefused extends Error {}

const isWindows = process.platform === 'win32';

/** Environment variables a command may see. Everything else (tokens, keys, cloud credentials) is dropped. */
export const SAFE_ENV = [
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'TZ', 'USER', 'USERNAME', 'LOGNAME', 'SHELL',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR',
  'GOPATH', 'GOROOT', 'GOCACHE', 'GOMODCACHE', 'GOFLAGS', 'CARGO_HOME', 'RUSTUP_HOME', 'JAVA_HOME', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'PYENV_ROOT',
  'NVM_DIR', 'NVM_BIN', 'PNPM_HOME', 'VOLTA_HOME', 'COREPACK_HOME'
];

/** Set for every command: no colours, no pagers, no prompts, CI-style output. */
export const FORCED_ENV: Record<string, string> = {
  NO_COLOR: '1',
  FORCE_COLOR: '0',
  CI: '1',
  TERM: 'dumb',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
  GIT_TERMINAL_PROMPT: '0',
  npm_config_progress: 'false',
  npm_config_fund: 'false',
  npm_config_update_notifier: 'false'
};

export function scrubEnv(source: NodeJS.ProcessEnv, extra: string[]): Record<string, string> {
  const allowed = new Set([...SAFE_ENV, ...extra].map((name) => name.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && allowed.has(name.toUpperCase())) env[name] = value;
  }
  return { ...env, ...FORCED_ENV };
}

const globToRegExp = (pattern: string): RegExp =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);

const sameCommand = (a: string, b: string): boolean =>
  isWindows ? a.toLowerCase().replace(/\.exe$/, '') === b.toLowerCase().replace(/\.exe$/, '') : a === b;

/** Characters that mean something to cmd.exe. A `.cmd` that has to go through cmd.exe gets none of them. */
const CMD_UNSAFE = /[&|<>^%!"`()\r\n]/;

/**
 * Deny by default: the command must be a bare program name with a matching rule, the leading arguments must
 * match one of the rule's subcommand patterns, no argument may match a denied pattern, and no argument may name
 * a path outside the project root.
 */
export function checkCommand(rules: RunRule[], command: string, args: string[], cwd: string, guard: PathGuard): RunRule {
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(command)) {
    throw new RunRefused(`"${command}" is not a bare program name. ctx_run takes a program name and an argument list, with no paths, pipes or shell syntax.`);
  }
  for (const arg of args) {
    if (/[\0\r\n]/.test(arg)) throw new RunRefused('Arguments may not contain NUL or line breaks.');
  }
  const candidates = rules.filter((rule) => sameCommand(rule.command, command));
  if (candidates.length === 0) {
    const allowed = [...new Set(rules.map((rule) => rule.command))];
    throw new RunRefused(
      `"${command}" is not on the ctx_run allowlist${allowed.length > 0 ? ` (allowed: ${allowed.join(', ')})` : ' (the allowlist is empty: add rules under run.allow in lean-context.config.json)'}. Use your own shell tool if the user permits it.`
    );
  }
  let reason = '';
  for (const rule of candidates) {
    if (rule.subcommands !== undefined) {
      const ok = rule.subcommands.some((sequence) => {
        const patterns = sequence.split(/\s+/);
        return patterns.length <= args.length && patterns.every((pattern, i) => globToRegExp(pattern).test(args[i] as string));
      });
      if (!ok) {
        reason = `"${command} ${args.slice(0, 2).join(' ')}" is not an allowed form; allowed: ${rule.subcommands.map((s) => `${command} ${s}`).join(', ')}`;
        continue;
      }
    }
    const denied = args.find((arg) => rule.denyArgs.some((pattern) => globToRegExp(pattern).test(arg) || globToRegExp(pattern).test(arg.split('=')[0] as string)));
    if (denied !== undefined) {
      reason = `the argument "${denied}" is denied for ${command}`;
      continue;
    }
    for (const arg of args) {
      const values = arg.includes('=') ? [arg, arg.slice(arg.indexOf('=') + 1)] : [arg];
      for (const value of values) {
        if (value.startsWith('~')) throw new RunRefused(`The argument "${arg}" points into a home directory; only paths inside the project are allowed.`);
        const looksLikePath = isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || value.split(/[\\/]/).includes('..');
        if (looksLikePath) {
          try {
            guard.resolve(resolve(cwd, value));
          } catch {
            throw new RunRefused(`The argument "${arg}" names a path outside the project root, which ctx_run refuses.`);
          }
        }
      }
    }
    return rule;
  }
  throw new RunRefused(`Refused: ${reason}.`);
}

export interface Executable {
  file: string;
  prefix: string[];
  /** True when the command goes through cmd.exe (a .cmd/.bat that is not a recognisable Node shim). */
  viaCmd: boolean;
}

const isExecutable = (path: string): boolean => {
  try {
    if (!statSync(path).isFile()) return false;
    if (!isWindows) accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * Reads the target of an npm-generated `.cmd` shim, so the script runs as `node <script>` without cmd.exe.
 * Two shapes exist: cmd-shim (`"%_prog%"  "%dp0%\..\pkg\bin\x" %*`) and npm's own (`"%NODE_EXE%" "%NPM_CLI_JS%" %*`).
 */
export function nodeShimTarget(shimPath: string, content: string): string | undefined {
  const dir = dirname(shimPath);
  const cmdShim = /"%_prog%"\s+"%dp0%\\([^"]+)"\s+%\*/.exec(content);
  if (cmdShim && /_prog=(?:%dp0%\\)?node(?:\.exe)?"/i.test(content)) return join(dir, cmdShim[1] as string);
  const npmStyle = /"%NODE_EXE%"\s+"%(\w+)%"\s+%\*/.exec(content);
  if (npmStyle) {
    const variable = npmStyle[1] as string;
    const set = new RegExp(`SET\\s+"${variable}=%~dp0\\\\([^"]+)"`, 'i').exec(content);
    if (set) return join(dir, set[1] as string);
  }
  return undefined;
}

/** Finds the program on PATH (then in the project's node_modules/.bin, after PATH so it cannot shadow system tools). */
export function resolveExecutable(command: string, root: string, env: Record<string, string>, args: string[]): Executable {
  const pathValue = Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? '';
  const dirs = [...pathValue.split(delimiter).filter((dir) => dir !== ''), join(root, 'node_modules', '.bin')];
  const extensions = isWindows
    ? (Object.entries(env).find(([name]) => name.toUpperCase() === 'PATHEXT')?.[1] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((ext) => /^\.(?:com|exe|bat|cmd)$/i.test(ext))
    : [''];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = join(dir, `${command}${/\.[a-z]+$/i.test(command) && isWindows ? '' : ext}`);
      if (!isExecutable(candidate)) continue;
      if (!isWindows || /\.(?:exe|com)$/i.test(candidate)) return { file: candidate, prefix: [], viaCmd: false };
      let content = '';
      try {
        content = readFileSync(candidate, 'utf8');
      } catch {
        continue;
      }
      const target = nodeShimTarget(candidate, content);
      if (target !== undefined && isExecutable(target)) return { file: process.execPath, prefix: [target], viaCmd: false };
      const unsafe = args.find((arg) => CMD_UNSAFE.test(arg));
      if (unsafe !== undefined) {
        throw new RunRefused(`${command} is a batch file that would run through cmd.exe, and the argument "${unsafe}" contains characters cmd.exe interprets. Refused.`);
      }
      const comspec = join(env.SYSTEMROOT ?? env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
      return { file: comspec, prefix: ['/d', '/s', '/c', `"${[candidate, ...args].map((part) => `"${part}"`).join(' ')}"`], viaCmd: true };
    }
  }
  throw new RunRefused(`"${command}" was not found on PATH.`);
}

export interface RunOutcome {
  exitCode: number | null;
  signal: string | null;
  output: string;
  bytes: number;
  truncated: boolean;
  timedOut: boolean;
  ms: number;
}

function killTree(pid: number | undefined, env: Record<string, string>): void {
  if (pid === undefined) return;
  try {
    if (isWindows) {
      spawn(join(env.SYSTEMROOT ?? env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    // Already gone.
  }
}

/** Runs without a shell, with a scrubbed environment, a timeout and an output cap. stdout and stderr are interleaved as they arrive. */
export function execute(
  exe: Executable,
  args: string[],
  options: { cwd: string; env: Record<string, string>; timeoutMs: number; maxOutputBytes: number; signal?: AbortSignal }
): Promise<RunOutcome> {
  const started = performance.now();
  return new Promise((resolvePromise) => {
    const child = spawn(exe.file, exe.viaCmd ? exe.prefix : [...exe.prefix, ...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: exe.viaCmd,
      detached: !isWindows,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const onData = (chunk: Buffer): void => {
      if (truncated) return;
      if (bytes + chunk.length > options.maxOutputBytes) {
        chunks.push(chunk.subarray(0, options.maxOutputBytes - bytes));
        bytes = options.maxOutputBytes;
        truncated = true;
        killTree(child.pid, options.env);
        return;
      }
      chunks.push(chunk);
      bytes += chunk.length;
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid, options.env);
    }, options.timeoutMs);
    const abort = (): void => killTree(child.pid, options.env);
    options.signal?.addEventListener('abort', abort, { once: true });
    const finish = (exitCode: number | null, signal: string | null, extra = ''): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      resolvePromise({
        exitCode,
        signal,
        output: Buffer.concat(chunks).toString('utf8') + extra,
        bytes,
        truncated,
        timedOut,
        ms: Math.round(performance.now() - started)
      });
    };
    child.on('error', (error) => finish(null, null, `\n[lean-context] could not start the command: ${error.message}`));
    child.on('close', (code, signal) => finish(code, signal));
  });
}
