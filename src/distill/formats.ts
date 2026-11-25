/**
 * Summaries for output formats that are common and easy to recognise. Each returns the key facts as a few lines,
 * or undefined when the output is not that format. The generic reducer still runs underneath, so a summarizer that
 * misses something loses nothing: error lines are kept by the reducer regardless.
 */
export interface FormatSummary {
  format: string;
  summary: string[];
  /** Per-line priority overrides (index → priority), for formats where the generic guess is wrong. */
  priorities?: Map<number, number>;
}

const unique = (items: string[], limit: number): string[] => {
  const out = [...new Set(items.map((item) => item.trim()).filter((item) => item !== ''))];
  return out.length > limit ? [...out.slice(0, limit), `… and ${out.length - limit} more`] : out;
};

function vitest(lines: string[]): FormatSummary | undefined {
  const files = lines.find((line) => /^\s*Test Files\s+\d/.test(line));
  const tests = lines.find((line) => /^\s*Tests\s+\d/.test(line));
  if (files === undefined && tests === undefined) return undefined;
  const failed = unique(
    lines.flatMap((line) => {
      const m = /^\s*(?:FAIL|×|✗|✕)\s+(.+?)(?:\s+\[[^\]]*\])?(?:\s+\d+(?:\.\d+)?\s*m?s)?\s*$/.exec(line);
      return m && / > |\.(?:test|spec)\./.test(m[1] as string) ? [m[1] as string] : [];
    }),
    15
  );
  const summary = [files, tests, lines.find((line) => /^\s*(?:Errors|Type Errors)\s+\d/.test(line))].filter((line): line is string => line !== undefined).map((line) => line.trim());
  if (failed.length > 0) summary.push('Failed:', ...failed.map((name) => `  ${name}`));
  return { format: 'vitest', summary };
}

function jest(lines: string[]): FormatSummary | undefined {
  const tests = lines.find((line) => /^Tests:\s+/.test(line));
  if (tests === undefined) return undefined;
  const suites = lines.find((line) => /^Test Suites:\s+/.test(line));
  const failed = unique(
    lines.flatMap((line) => {
      const m = /^\s*●\s+(.+›.+)$/.exec(line);
      return m ? [m[1] as string] : [];
    }),
    15
  );
  const summary = [suites, tests].filter((line): line is string => line !== undefined);
  if (failed.length > 0) summary.push('Failed:', ...failed.map((name) => `  ${name}`));
  return { format: 'jest', summary };
}

function tsc(lines: string[]): FormatSummary | undefined {
  const errors = lines.filter((line) => /(?:\(\d+,\d+\):?|:\d+:\d+)\s*-?\s*error TS\d+:/.test(line));
  if (errors.length === 0) return undefined;
  const files = new Set(errors.map((line) => line.replace(/(?:\(\d+,\d+\):?|:\d+:\d+)\s*-?\s*error TS\d+:.*$/, '').trim()));
  const found = lines.find((line) => /^Found \d+ errors?/.test(line));
  return { format: 'tsc', summary: [`tsc: ${errors.length} error${errors.length === 1 ? '' : 's'} in ${files.size} file${files.size === 1 ? '' : 's'}`, ...(found ? [found.trim()] : [])] };
}

function pytest(lines: string[]): FormatSummary | undefined {
  const final = [...lines].reverse().find((line) => /^=+ .*\b(?:passed|failed|error|errors|skipped|no tests ran)\b.* in [\d.]+s.*=+\s*$/.test(line));
  if (final === undefined) return undefined;
  const failed = unique(lines.filter((line) => /^(?:FAILED|ERROR) \S+/.test(line)), 20);
  return { format: 'pytest', summary: [final.replace(/^=+\s*|\s*=+$/g, ''), ...failed] };
}

function cargo(lines: string[]): FormatSummary | undefined {
  const results = lines.filter((line) => /^test result: /.test(line));
  if (results.length === 0) return undefined;
  const failed = unique(lines.filter((line) => /^test \S+ \.\.\. FAILED$/.test(line)).map((line) => line.replace(/^test | \.\.\. FAILED$/g, '')), 20);
  return { format: 'cargo test', summary: [...unique(results, 5), ...(failed.length > 0 ? ['Failed:', ...failed.map((name) => `  ${name}`)] : [])] };
}

function goTest(lines: string[]): FormatSummary | undefined {
  const fails = lines.filter((line) => /^\s*--- FAIL: /.test(line));
  const pkgs = lines.filter((line) => /^(?:ok|FAIL|---)\s+\S+/.test(line) && !/^--- /.test(line));
  if (fails.length === 0 && !pkgs.some((line) => /^ok\s+\S+\s+[\d.]+s/.test(line) || /^FAIL\s+\S+\s+[\d.]+s/.test(line))) return undefined;
  const ok = pkgs.filter((line) => line.startsWith('ok')).length;
  const failedPkgs = pkgs.filter((line) => line.startsWith('FAIL'));
  return { format: 'go test', summary: [`go test: ${ok} package${ok === 1 ? '' : 's'} ok, ${failedPkgs.length} failed`, ...unique(fails, 20), ...unique(failedPkgs, 10)] };
}

function npm(lines: string[], command: string): FormatSummary | undefined {
  if (!/^(?:npm|pnpm|yarn)\b/.test(command) && !lines.some((line) => /^npm (?:warn|WARN|ERR!|error)\b/.test(line))) return undefined;
  const warns = lines.filter((line) => /^npm (?:warn|WARN)\b/.test(line));
  const deprecated = warns.filter((line) => /deprecated/.test(line)).length;
  const errors = lines.filter((line) => /^npm (?:ERR!|error)\b/.test(line));
  const added = lines.filter((line) => /^(?:added|removed|changed|up to date|audited) /.test(line) || /\d+ vulnerabilit/.test(line));
  if (warns.length === 0 && errors.length === 0 && added.length === 0) return undefined;
  const priorities = new Map<number, number>();
  lines.forEach((line, i) => {
    if (/^npm (?:warn|WARN) deprecated/.test(line)) priorities.set(i, 20);
  });
  return {
    format: 'npm',
    summary: [
      `npm: ${errors.length} error line${errors.length === 1 ? '' : 's'}, ${warns.length} warning${warns.length === 1 ? '' : 's'}${deprecated > 0 ? ` (${deprecated} deprecation)` : ''}`,
      ...unique(added, 4)
    ],
    priorities
  };
}

function gitStatus(lines: string[], command: string): FormatSummary | undefined {
  if (!/^git\s+status\b/.test(command)) return undefined;
  const counts = new Map<string, number>();
  const groups = new Map<string, number>();
  const priorities = new Map<number, number>();
  let section = '';
  lines.forEach((line, i) => {
    if (/^Untracked files:/.test(line)) section = 'untracked';
    else if (/^Changes (?:not staged|to be committed)/.test(line)) section = 'tracked';
    const porcelain = /^([ MADRCU?!]{2}) (.+)$/.exec(line);
    const long = /^\t(?:(modified|new file|deleted|renamed|both modified|typechange):\s+)?(.+)$/.exec(line);
    let status: string | undefined;
    let path: string | undefined;
    if (porcelain) {
      status = (porcelain[1] as string).trim() === '??' ? 'untracked' : (porcelain[1] as string).trim();
      path = porcelain[2];
    } else if (long) {
      status = long[1] ?? (section === 'untracked' ? 'untracked' : 'changed');
      path = long[2];
    }
    if (status === undefined || path === undefined) return;
    counts.set(status, (counts.get(status) ?? 0) + 1);
    if (status === 'untracked') {
      const dir = path.split('/').slice(0, 2).join('/');
      groups.set(dir, (groups.get(dir) ?? 0) + 1);
      priorities.set(i, 15);
    } else {
      priorities.set(i, 70);
    }
  });
  if (counts.size === 0) return undefined;
  const summary = [`git status: ${[...counts.entries()].map(([status, n]) => `${status} ${n}`).join(', ')}`];
  const untracked = counts.get('untracked') ?? 0;
  if (untracked > 10) {
    summary.push(`untracked by directory: ${[...groups.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([dir, n]) => `${dir} (${n})`).join(', ')}`);
  }
  return { format: 'git status', summary, priorities };
}

function gitLog(lines: string[]): FormatSummary | undefined {
  if (!/^commit [0-9a-f]{7,40}\b/.test(lines[0] ?? '')) return undefined;
  const commits: string[] = [];
  const priorities = new Map<number, number>();
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^commit ([0-9a-f]{7,40})/.exec(lines[i] as string);
    if (!m) {
      priorities.set(i, 2);
      continue;
    }
    priorities.set(i, 2);
    let author = '';
    let date = '';
    let subject = '';
    for (let k = i + 1; k < lines.length && !/^commit [0-9a-f]{7,40}/.test(lines[k] as string); k += 1) {
      const line = lines[k] as string;
      if (line.startsWith('Author:')) author = line.replace(/^Author:\s*/, '').replace(/\s*<[^>]*>/, '');
      else if (line.startsWith('Date:')) date = line.replace(/^Date:\s*/, '').trim();
      else if (subject === '' && /^\s{4}\S/.test(line)) subject = line.trim();
    }
    const day = /\d{4}-\d{2}-\d{2}/.exec(date)?.[0] ?? date.split(' ').slice(1, 5).join(' ');
    commits.push(`${(m[1] as string).slice(0, 9)} ${day} ${author}: ${subject}`);
  }
  return { format: 'git log', summary: [`git log: ${commits.length} commit${commits.length === 1 ? '' : 's'} (hash, date, author: subject)`, ...commits], priorities };
}

function gitDiff(lines: string[]): FormatSummary | undefined {
  if (!lines.some((line) => /^diff --git /.test(line))) return undefined;
  const files: { name: string; add: number; del: number }[] = [];
  const priorities = new Map<number, number>();
  lines.forEach((line, i) => {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (header) {
      files.push({ name: header[2] as string, add: 0, del: 0 });
      priorities.set(i, 75);
      return;
    }
    const current = files[files.length - 1];
    if (current === undefined) return;
    if (line.startsWith('@@')) priorities.set(i, 65);
    else if (line.startsWith('+++') || line.startsWith('---') || /^(?:index|new file|deleted file|similarity|rename) /.test(line)) priorities.set(i, 5);
    else if (line.startsWith('+')) {
      current.add += 1;
      priorities.set(i, 35);
    } else if (line.startsWith('-')) {
      current.del += 1;
      priorities.set(i, 35);
    } else priorities.set(i, 12);
  });
  const add = files.reduce((n, f) => n + f.add, 0);
  const del = files.reduce((n, f) => n + f.del, 0);
  return {
    format: 'git diff',
    summary: [`git diff: ${files.length} file${files.length === 1 ? '' : 's'}, +${add} -${del}`, ...files.slice(0, 40).map((f) => `  ${f.name} +${f.add} -${f.del}`), ...(files.length > 40 ? [`  … and ${files.length - 40} more files`] : [])],
    priorities
  };
}

/** The first summarizer that recognises the output wins. */
export function summarize(lines: string[], command: string): FormatSummary | undefined {
  return (
    gitStatus(lines, command) ??
    gitLog(lines) ??
    gitDiff(lines) ??
    vitest(lines) ??
    jest(lines) ??
    pytest(lines) ??
    cargo(lines) ??
    goTest(lines) ??
    tsc(lines) ??
    npm(lines, command)
  );
}
