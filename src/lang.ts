export type Lang =
  | 'ts'
  | 'js'
  | 'python'
  | 'go'
  | 'rust'
  | 'java'
  | 'csharp'
  | 'solidity'
  | 'kotlin'
  | 'c'
  | 'markdown'
  | 'json'
  | 'yaml'
  | 'toml'
  | 'text';

const BY_EXTENSION: Record<string, Lang> = {
  ts: 'ts', tsx: 'ts', mts: 'ts', cts: 'ts',
  js: 'js', jsx: 'js', mjs: 'js', cjs: 'js',
  py: 'python', pyi: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  cs: 'csharp',
  sol: 'solidity',
  kt: 'kotlin', kts: 'kotlin',
  c: 'c', h: 'c', cc: 'c', cpp: 'c', cxx: 'c', hpp: 'c', hh: 'c',
  md: 'markdown', mdx: 'markdown', markdown: 'markdown',
  json: 'json', jsonc: 'json', json5: 'json',
  yml: 'yaml', yaml: 'yaml',
  toml: 'toml'
};

export function langOf(path: string): Lang {
  const dot = path.lastIndexOf('.');
  if (dot < 0 || dot < path.lastIndexOf('/')) return 'text';
  return BY_EXTENSION[path.slice(dot + 1).toLowerCase()] ?? 'text';
}

/** Languages whose blocks are delimited by braces, scanned by the same masker and brace tracker. */
export const BRACE_LANGS: ReadonlySet<Lang> = new Set<Lang>(['ts', 'js', 'go', 'rust', 'java', 'csharp', 'solidity', 'kotlin', 'c']);
