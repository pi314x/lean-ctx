import { BRACE_LANGS, type Lang } from './lang.js';
import { maskCode } from './mask.js';

export type SymbolKind =
  | 'class'
  | 'interface'
  | 'type'
  | 'enum'
  | 'struct'
  | 'trait'
  | 'impl'
  | 'namespace'
  | 'contract'
  | 'function'
  | 'method'
  | 'constructor'
  | 'property'
  | 'const'
  | 'event'
  | 'modifier'
  | 'macro'
  | 'test'
  | 'section'
  | 'key';

export interface CodeSymbol {
  name: string;
  kind: SymbolKind;
  /** The enclosing class, impl, trait, contract or section. */
  parent?: string;
  /** First line, including doc comments and decorators directly above (1-based). */
  start: number;
  /** The declaration line itself (1-based). */
  line: number;
  /** Last line (1-based, inclusive). */
  end: number;
  signature: string;
  /** First line of the doc comment, when there is one. */
  doc?: string;
  depth: number;
}

export interface FileStructure {
  symbols: CodeSymbol[];
  /** The import block, collapsed: how many import lines and where. */
  imports?: { count: number; start: number; end: number };
}

const CONTAINERS: ReadonlySet<SymbolKind> = new Set<SymbolKind>(['class', 'interface', 'enum', 'struct', 'trait', 'impl', 'namespace', 'contract', 'test']);

const ID = '[A-Za-z_$][\\w$]*';
const TS_MODS = '(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?';
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'new', 'await', 'typeof', 'else', 'throw', 'do', 'try', 'case', 'yield', 'elif', 'foreach']);

interface Decl {
  name: string;
  kind: SymbolKind;
  /** Overrides the parent recorded for members (a Rust impl's members belong to the type). */
  memberParent?: string;
}

type Matcher = (line: string, container: CodeSymbol | undefined) => Decl | undefined;

const re = (source: string): RegExp => new RegExp(source);

const TS_TOP: [RegExp, SymbolKind][] = [
  [re(`^${TS_MODS}(?:abstract\\s+)?class\\s+(${ID})`), 'class'],
  [re(`^${TS_MODS}interface\\s+(${ID})`), 'interface'],
  [re(`^${TS_MODS}type\\s+(${ID})\\b[^=]*=`), 'type'],
  [re(`^${TS_MODS}(?:const\\s+)?enum\\s+(${ID})`), 'enum'],
  [re(`^${TS_MODS}(?:namespace|module)\\s+(${ID})`), 'namespace'],
  [re(`^${TS_MODS}(?:async\\s+)?function\\s*\\*?\\s*(${ID})?\\s*[<(]`), 'function']
];
const TS_VAR = re(`^${TS_MODS}(?:const|let|var)\\s+(${ID})\\s*(?::[^=]+)?=(.*)$`);
const TS_CTOR = /^(?:(?:public|private|protected)\s+)?constructor\s*\(/;
const TS_METHOD = re(`^(?:(?:public|private|protected|static|readonly|abstract|override|async|declare|get|set|accessor)\\s+)*\\*?\\s*(#?${ID})\\s*[?!]?\\s*(?:<[^>]*>)?\\s*\\(`);
const TS_ARROW_PROP = re(`^(?:(?:public|private|protected|static|readonly|override)\\s+)*(#?${ID})\\s*[?!]?\\s*(?::[^=]+)?=\\s*(?:async\\s*)?(?:\\(|${ID}\\s*=>)`);
const TS_PROP = re(`^(?:(?:public|private|protected|static|readonly|declare|override|abstract)\\s+)*(#?${ID})\\s*[?!]?\\s*:`);
const TS_FIELD = re(`^(?:(?:public|private|protected|static|readonly|declare|override)\\s+)*(#?${ID})\\s*[?!]?\\s*=(?!=)`);
const TS_TEST = /^(describe|it|test|suite|bench)(?:\.\w+)*\s*\(\s*(['"`])/;

function tsMatcher(raw: string[]): (index: number) => Matcher {
  return (index) => (line, container) => {
    if (container === undefined || container.kind === 'namespace') {
      for (const [pattern, kind] of TS_TOP) {
        const m = pattern.exec(line);
        if (m) return { name: m[1] ?? 'default', kind };
      }
      const v = TS_VAR.exec(line);
      if (v) {
        const rest = `${v[2] ?? ''} ${raw[index + 1] ?? ''}`;
        const isFunction = /^\s*(?:async\s*)?(?:function\b|\([^)]*$|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>|<)/.test(v[2] ?? '') && /=>|function\b/.test(rest);
        return { name: v[1] as string, kind: isFunction ? 'function' : 'const' };
      }
    } else if (container.kind === 'class' || container.kind === 'interface') {
      if (TS_CTOR.test(line)) return { name: 'constructor', kind: 'constructor' };
      const arrow = TS_ARROW_PROP.exec(line);
      if (arrow && /=>/.test(`${line} ${raw[index + 1] ?? ''}`)) return { name: arrow[1] as string, kind: 'method' };
      const method = TS_METHOD.exec(line);
      if (method && !KEYWORDS.has(method[1] as string)) return { name: method[1] as string, kind: 'method' };
      const field = TS_FIELD.exec(line);
      if (field && !KEYWORDS.has(field[1] as string)) return { name: field[1] as string, kind: 'property' };
      const prop = TS_PROP.exec(line);
      if (prop && !KEYWORDS.has(prop[1] as string)) return { name: prop[1] as string, kind: 'property' };
    } else if (container.kind === 'enum') {
      return undefined;
    }
    if (container === undefined || container.kind === 'test') {
      const t = TS_TEST.exec(line);
      if (t) {
        const quote = t[2] as string;
        const rawLine = (raw[index] ?? '').trim();
        const startQuote = rawLine.indexOf(quote);
        const endQuote = rawLine.indexOf(quote, startQuote + 1);
        const title = endQuote > startQuote ? rawLine.slice(startQuote + 1, endQuote) : t[1] as string;
        return { name: title, kind: 'test' };
      }
    }
    return undefined;
  };
}

const GO_FUNC = /^func\s+(?:\(\s*(?:[A-Za-z_]\w*\s+)?\*?\s*([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*)?([A-Za-z_]\w*)/;
const GO_TYPE = /^type\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+(struct|interface)?/;
const GO_VALUE = /^(?:const|var)\s+([A-Za-z_]\w*)/;

const goMatcher: Matcher = (line, container) => {
  if (container !== undefined) return undefined;
  const f = GO_FUNC.exec(line);
  if (f) return f[1] ? { name: f[2] as string, kind: 'method', memberParent: f[1] } : { name: f[2] as string, kind: 'function' };
  const t = GO_TYPE.exec(line);
  if (t) return { name: t[1] as string, kind: t[2] === 'struct' ? 'struct' : t[2] === 'interface' ? 'interface' : 'type' };
  const v = GO_VALUE.exec(line);
  if (v) return { name: v[1] as string, kind: 'const' };
  return undefined;
};

const RS_VIS = '(?:pub(?:\\s*\\([^)]*\\))?\\s+)?';
const RS_FN = re(`^${RS_VIS}(?:default\\s+)?(?:const\\s+)?(?:async\\s+)?(?:unsafe\\s+)?(?:extern\\s+(?:"[^"]*"\\s+)?)?fn\\s+([A-Za-z_]\\w*)`);
const RS_ITEM = re(`^${RS_VIS}(struct|enum|trait|union|type|mod|const|static)\\s+(?:mut\\s+)?([A-Za-z_]\\w*)`);
const RS_IMPL = /^(?:unsafe\s+)?impl\b\s*(?:<[^{]*?>)?\s*(.+?)\s*(?:\bwhere\b.*)?\{?\s*\}?\s*$/;
const RS_MACRO = /^macro_rules!\s*([A-Za-z_]\w*)/;
const RS_KIND: Record<string, SymbolKind> = { struct: 'struct', enum: 'enum', trait: 'trait', union: 'struct', type: 'type', mod: 'namespace', const: 'const', static: 'const' };

const rustMatcher: Matcher = (line, container) => {
  const inBody = container !== undefined && (container.kind === 'impl' || container.kind === 'trait');
  if (container !== undefined && !inBody && container.kind !== 'namespace') return undefined;
  const f = RS_FN.exec(line);
  if (f) return { name: f[1] as string, kind: inBody ? 'method' : 'function' };
  const item = RS_ITEM.exec(line);
  if (item) return { name: item[2] as string, kind: RS_KIND[item[1] as string] ?? 'type' };
  if (inBody) return undefined;
  const impl = RS_IMPL.exec(line);
  if (impl) {
    const target = (impl[1] as string).trim();
    const forMatch = /^(.+?)\s+for\s+(.+)$/.exec(target);
    const typeName = (forMatch ? (forMatch[2] as string) : target).replace(/<.*$/, '').trim();
    return { name: forMatch ? `${(forMatch[1] as string).trim()} for ${typeName}` : typeName, kind: 'impl', memberParent: typeName };
  }
  const macro = RS_MACRO.exec(line);
  if (macro) return { name: macro[1] as string, kind: 'macro' };
  return undefined;
};

const J_TYPE_MODS = '(?:(?:public|private|protected|internal|static|final|abstract|sealed|partial|readonly|unsafe|new|strictfp|non-sealed|open|data|inner|annotation|value|file|ref)\\s+)*';
const J_TYPE = re(`^${J_TYPE_MODS}(?:enum\\s+class|class|interface|enum|record\\s+struct|record|struct|@interface|object)\\s+([A-Za-z_]\\w*)`);
const J_TYPE_KIND = (line: string): SymbolKind =>
  /\binterface\b/.test(line) ? 'interface' : /\benum\b/.test(line) ? 'enum' : /\bstruct\b/.test(line) ? 'struct' : 'class';
const J_MEMBER_MODS = '(?:(?:public|private|protected|internal|static|final|abstract|sealed|override|virtual|async|synchronized|native|extern|unsafe|new|partial|default|readonly|transient|volatile|suspend|open|operator|inline|infix|tailrec)\\s+)*';
const J_CTOR = re(`^${J_MEMBER_MODS}([A-Z]\\w*)\\s*\\(`);
const J_METHOD = re(`^${J_MEMBER_MODS}(?:<[^>]+>\\s+)?[\\w.]+(?:<[^()]*?>)?(?:\\[\\])*\\??\\s+([A-Za-z_]\\w*)\\s*(?:<[^>]+>)?\\s*\\(`);
const CS_PROP = re(`^${J_MEMBER_MODS}[\\w.]+(?:<[^()]*?>)?(?:\\[\\])*\\??\\s+([A-Za-z_]\\w*)\\s*(?:\\{\\s*(?:get|set|init)\\b|=>)`);
const KT_FUN = /^(?:(?:public|private|protected|internal|inline|suspend|override|open|operator|infix|tailrec|abstract)\s+)*fun\s+(?:<[^>]+>\s+)?(?:[\w.]+\.)?([A-Za-z_]\w*)/;
const CS_NAMESPACE = /^namespace\s+([\w.]+)/;
const ANNOTATIONS = /^(?:@\w+(?:\.\w+)*(?:\([^)]*\))?\s+|\[[^\]]*\]\s*)+/;

function jvmMatcher(lang: Lang): Matcher {
  return (rawLine, container) => {
    const line = rawLine.replace(ANNOTATIONS, '');
    if (container === undefined || container.kind === 'namespace') {
      const ns = lang === 'csharp' ? CS_NAMESPACE.exec(line) : null;
      if (ns) return { name: ns[1] as string, kind: 'namespace' };
      const t = J_TYPE.exec(line);
      if (t) return { name: t[1] as string, kind: J_TYPE_KIND(line) };
      if (lang === 'kotlin') {
        const f = KT_FUN.exec(line);
        if (f) return { name: f[1] as string, kind: 'function' };
      }
      return undefined;
    }
    if (!['class', 'interface', 'enum', 'struct'].includes(container.kind)) return undefined;
    const t = J_TYPE.exec(line);
    if (t) return { name: t[1] as string, kind: J_TYPE_KIND(line) };
    if (lang === 'kotlin') {
      const f = KT_FUN.exec(line);
      return f ? { name: f[1] as string, kind: 'method' } : undefined;
    }
    const ctor = J_CTOR.exec(line);
    if (ctor && ctor[1] === container.name) return { name: ctor[1] as string, kind: 'constructor' };
    const m = J_METHOD.exec(line);
    if (m && !KEYWORDS.has(m[1] as string) && !/^(?:return|new|throw|else|await|yield)\b/.test(line)) return { name: m[1] as string, kind: 'method' };
    if (lang === 'csharp') {
      const p = CS_PROP.exec(line);
      if (p && !/^(?:return|var)\b/.test(line)) return { name: p[1] as string, kind: 'property' };
    }
    return undefined;
  };
}

const SOL_CONTRACT = /^(?:abstract\s+)?(contract|interface|library)\s+([A-Za-z_]\w*)/;
const SOL_MEMBER = /^(function|modifier|event|error|struct|enum)\s+([A-Za-z_]\w*)/;
const SOL_SPECIAL = /^(constructor|fallback|receive)\s*\(/;
const SOL_KIND: Record<string, SymbolKind> = { function: 'function', modifier: 'modifier', event: 'event', error: 'type', struct: 'struct', enum: 'enum' };

const solidityMatcher: Matcher = (line, container) => {
  if (container === undefined) {
    const c = SOL_CONTRACT.exec(line);
    if (c) return { name: c[2] as string, kind: c[1] === 'interface' ? 'interface' : 'contract' };
  } else if (container.kind !== 'contract' && container.kind !== 'interface') {
    return undefined;
  }
  const m = SOL_MEMBER.exec(line);
  if (m) {
    const kind = SOL_KIND[m[1] as string] ?? 'function';
    return { name: m[2] as string, kind: kind === 'function' && container !== undefined ? 'method' : kind };
  }
  const s = SOL_SPECIAL.exec(line);
  if (s) return { name: s[1] as string, kind: s[1] === 'constructor' ? 'constructor' : 'method' };
  return undefined;
};

const C_TYPE = /^(?:typedef\s+)?(struct|enum|union)\s+([A-Za-z_]\w*)\s*\{?\s*$/;
const C_FUNC = /^(?:(?:static|inline|extern|const|unsigned|signed|virtual)\s+)*[A-Za-z_][\w:<>,\s*&]*?[\s*&]([A-Za-z_][\w:~]*)\s*\([^;]*$/;
const C_DEFINE = /^#\s*define\s+([A-Za-z_]\w*)/;

const cMatcher: Matcher = (line, container) => {
  if (container !== undefined && container.kind !== 'namespace') return undefined;
  const t = C_TYPE.exec(line);
  if (t) return { name: t[2] as string, kind: t[1] === 'enum' ? 'enum' : 'struct' };
  const d = C_DEFINE.exec(line);
  if (d) return { name: d[1] as string, kind: 'const' };
  const f = C_FUNC.exec(line);
  if (f && !KEYWORDS.has(f[1] as string) && !/^(?:return|else|if|while|for)\b/.test(line)) return { name: f[1] as string, kind: 'function' };
  return undefined;
};

const IMPORT_LINE: Partial<Record<Lang, RegExp>> = {
  ts: /^\s*(?:import\b|export\s+(?:\*|\{[^}]*\})\s+from\b|(?:const|let|var)\s+[\w{}\s,]+=\s*require\()/,
  js: /^\s*(?:import\b|export\s+(?:\*|\{[^}]*\})\s+from\b|(?:const|let|var)\s+[\w{}\s,]+=\s*require\()/,
  python: /^(?:import\s|from\s+\S+\s+import\b)/,
  go: /^\s*(?:import\b|"[^"]*"\s*$|[A-Za-z_]\w*\s+"[^"]*"\s*$|\)\s*$)/,
  rust: /^\s*(?:pub\s+)?(?:use|extern\s+crate)\b/,
  java: /^\s*(?:import|package)\b/,
  kotlin: /^\s*(?:import|package)\b/,
  csharp: /^\s*using\s+[\w.=\s]+;/,
  solidity: /^\s*(?:import|pragma)\b/,
  c: /^\s*#\s*include\b/
};

function matcherFor(lang: Lang, raw: string[]): (index: number) => Matcher {
  switch (lang) {
    case 'ts':
    case 'js':
      return tsMatcher(raw);
    case 'go':
      return () => goMatcher;
    case 'rust':
      return () => rustMatcher;
    case 'java':
    case 'csharp':
    case 'kotlin': {
      const m = jvmMatcher(lang);
      return () => m;
    }
    case 'solidity':
      return () => solidityMatcher;
    default:
      return () => cMatcher;
  }
}

const nextCode = (masked: string[], from: number): string => {
  for (let k = from + 1; k < masked.length && k < from + 50; k += 1) {
    const t = (masked[k] as string).trim();
    if (t !== '') return t;
  }
  return '';
};

/** Last line of a declaration that starts at `index`, from bracket balance on the masked text. */
function findEnd(masked: string[], index: number, lang: Lang): number {
  let depth = 0;
  let opened = false;
  const limit = Math.min(masked.length, index + 20_000);
  for (let j = index; j < limit; j += 1) {
    const line = masked[j] as string;
    for (let k = 0; k < line.length; k += 1) {
      const c = line[k];
      if (c === '{' || c === '(' || c === '[') {
        depth += 1;
        opened = true;
      } else if (c === '}' || c === ')' || c === ']') {
        depth -= 1;
      }
    }
    if (depth > 0) continue;
    const t = line.trim();
    const next = nextCode(masked, j);
    if (opened) {
      if (next.startsWith('{') && !/[;}]$/.test(t)) continue;
      if (/\)$/.test(t) && /^(?:throws\b|where\b|:|->|=>)/.test(next)) continue;
      if (/^(?:\.[A-Za-z_]|\?\.|=>)/.test(next) || /(?:=>|[=,(|&+\-*/?:])$/.test(t)) {
        if (!(lang === 'go' && t.endsWith(')'))) continue;
      }
      return j;
    }
    if (t.endsWith(';') || t.endsWith('}')) return j;
    if (/[=,(|&+\-*/:?<.]$/.test(t) || /^[|&.?:=]/.test(next) || next.startsWith('{')) continue;
    return j;
  }
  return limit - 1;
}

const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#(?![[!]|\s*(?:include|define|if|endif|pragma))|--)/;
const DECORATOR_LINE = /^\s*(?:@[\w.]+|#\[|\[[A-Z][\w.]*(?:\(|\]))/;

function docAbove(raw: string[], index: number): { start: number; doc?: string } {
  let start = index;
  const docLines: string[] = [];
  for (let k = index - 1; k >= 0 && k >= index - 60; k -= 1) {
    const line = raw[k] as string;
    if (line.trim() === '') break;
    if (DECORATOR_LINE.test(line)) {
      start = k;
      continue;
    }
    if (/^\s*\/\/!/.test(line)) break; // a Rust inner doc comment documents the module, not the next item
    if (COMMENT_LINE.test(line)) {
      start = k;
      docLines.unshift(line);
      continue;
    }
    if (/^\s*\*\/\s*$/.test(line)) {
      start = k;
      continue;
    }
    break;
  }
  const doc = firstDocLine(docLines);
  return doc === undefined ? { start } : { start, doc };
}

function firstDocLine(lines: string[]): string | undefined {
  for (const line of lines) {
    const text = line
      .trim()
      .replace(/^(?:\/\/\/?|\/\*\*?|\*\/?|#+|--)\s?/, '')
      .replace(/\*\/\s*$/, '')
      .trim();
    if (text === '' || text.startsWith('@') || /^<\/?\w+>$/.test(text) || /^[-=*]+$/.test(text)) continue;
    return text.replace(/^<summary>\s*|\s*<\/summary>$/g, '').slice(0, 120);
  }
  return undefined;
}

function signatureOf(raw: string[], masked: string[], index: number, end: number, kind: SymbolKind): string {
  const rawParts: string[] = [];
  const codeParts: string[] = [];
  let depth = 0;
  const lineCount = kind === 'test' || kind === 'const' ? 1 : 6;
  for (let k = index; k <= end && k < index + lineCount; k += 1) {
    const line = raw[k] as string;
    const lead = line.length - line.trimStart().length;
    const part = line.slice(lead).trimEnd();
    const code = (masked[k] as string).slice(lead, lead + part.length);
    rawParts.push(part);
    codeParts.push(code);
    for (const c of code) {
      if (c === '(' || c === '[') depth += 1;
      else if (c === ')' || c === ']') depth -= 1;
    }
    if (depth <= 0) break;
  }
  let sig = rawParts.join(' ');
  const code = codeParts.join(' ');
  if (!['const', 'type', 'property', 'key', 'section', 'test'].includes(kind)) {
    // Cut where the body starts: the first "{" (or arrow) outside brackets that is not an object type after ":".
    let d = 0;
    for (let i = 0; i < code.length; i += 1) {
      const c = code[i];
      if (c === '(' || c === '[' || c === '<') d += 1;
      else if (c === ')' || c === ']' || (c === '>' && code[i - 1] !== '=')) d = Math.max(0, d - 1);
      else if (d === 0 && c === '=' && code[i + 1] === '>') {
        sig = `${sig.slice(0, i).trimEnd()} =>`;
        break;
      } else if (d === 0 && c === '{') {
        if (/:\s*$/.test(code.slice(0, i))) {
          // An object return type: skip to its closing brace.
          let inner = 0;
          for (; i < code.length; i += 1) {
            if (code[i] === '{') inner += 1;
            else if (code[i] === '}' && --inner === 0) break;
          }
          continue;
        }
        sig = sig.slice(0, i).trimEnd();
        break;
      }
    }
  }
  sig = sig.replace(/\s+/g, ' ').trim();
  return sig.length > 160 ? `${sig.slice(0, 157)}...` : sig;
}

function braceSymbols(raw: string[], masked: string[], lang: Lang): CodeSymbol[] {
  const depthAt: number[] = [];
  let depth = 0;
  for (const line of masked) {
    depthAt.push(depth);
    for (const c of line) {
      if (c === '{') depth += 1;
      else if (c === '}') depth = Math.max(0, depth - 1);
    }
  }
  const matcherAt = matcherFor(lang, raw);
  const symbols: CodeSymbol[] = [];
  const open: { symbol: CodeSymbol; bodyDepth: number; memberParent: string }[] = [];
  for (let i = 0; i < masked.length; i += 1) {
    const t = (masked[i] as string).trim();
    if (t === '' || t.startsWith('}')) continue;
    while (open.length > 0 && (open[open.length - 1] as { symbol: CodeSymbol }).symbol.end < i + 1) open.pop();
    const top = open[open.length - 1];
    const d = depthAt[i] as number;
    let container: CodeSymbol | undefined;
    if (top === undefined) {
      if (d !== 0) continue;
    } else {
      if (d !== top.bodyDepth) continue;
      container = top.symbol;
    }
    const decl = matcherAt(i)(t, container);
    if (decl === undefined) continue;
    const end = findEnd(masked, i, lang);
    const { start, doc } = docAbove(raw, i);
    const parentName = top?.memberParent ?? (decl.kind === 'method' ? decl.memberParent : undefined);
    const symbol: CodeSymbol = {
      name: decl.name,
      kind: decl.kind,
      ...(parentName !== undefined && container?.kind !== 'namespace' && container?.kind !== 'test' && { parent: parentName }),
      start: start + 1,
      line: i + 1,
      end: end + 1,
      signature: signatureOf(raw, masked, i, end, decl.kind),
      ...(doc !== undefined && { doc }),
      depth: open.length
    };
    symbols.push(symbol);
    if (CONTAINERS.has(decl.kind) && end > i) open.push({ symbol, bodyDepth: d + 1, memberParent: decl.memberParent ?? decl.name });
  }
  return symbols;
}

const PY_DEF = /^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/;
const PY_ASSIGN = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/;

function pythonSymbols(raw: string[], masked: string[]): CodeSymbol[] {
  const n = masked.length;
  const bracketAt: number[] = [];
  let depth = 0;
  for (const line of masked) {
    bracketAt.push(depth);
    for (const c of line) {
      if (c === '(' || c === '[' || c === '{') depth += 1;
      else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1);
    }
  }
  const indentOf = (line: string): number => (/^[ \t]*/.exec(line)?.[0] ?? '').replace(/\t/g, '    ').length;
  const blockEnd = (i: number, indent: number): number => {
    let last = i;
    let k = i + 1;
    while (k < n && (bracketAt[k] as number) > 0) last = k++;
    for (; k < n; k += 1) {
      const line = masked[k] as string;
      if (line.trim() === '') continue;
      if ((bracketAt[k] as number) === 0 && indentOf(line) <= indent) break;
      last = k;
    }
    return last;
  };
  const symbols: CodeSymbol[] = [];
  const stack: { name: string; indent: number; end: number; kind: SymbolKind }[] = [];
  for (let i = 0; i < n; i += 1) {
    const line = masked[i] as string;
    if ((bracketAt[i] as number) > 0) continue;
    const def = PY_DEF.exec(line);
    const assign = def ? null : PY_ASSIGN.exec(line);
    if (!def && !assign) continue;
    const indent = def ? indentOf(line) : 0;
    while (stack.length > 0 && ((stack[stack.length - 1] as { end: number }).end < i || (stack[stack.length - 1] as { indent: number }).indent >= indent)) stack.pop();
    const parent = stack[stack.length - 1];
    if (assign && stack.length > 0) continue;
    if (def && parent !== undefined && parent.kind !== 'class') continue;
    let end = i;
    if (def) end = blockEnd(i, indent);
    else while (end + 1 < n && (bracketAt[end + 1] as number) > 0) end += 1;
    let start = i;
    while (start > 0 && /^\s*@/.test(raw[start - 1] as string)) start -= 1;
    let doc: string | undefined;
    if (def) {
      let k = i;
      while (k < n && !/:\s*(?:#.*)?$/.test((masked[k] as string).trimEnd()) && k < i + 10) k += 1;
      const body = (raw[k + 1] ?? '').trim();
      const quote = /^[rRbBuU]?("""|''')/.exec(body);
      if (quote) {
        const inner = body.slice(quote[0].length).replace(/("""|''')\s*$/, '').trim();
        doc = inner !== '' ? inner.slice(0, 120) : (raw[k + 2] ?? '').trim().replace(/("""|''')\s*$/, '').slice(0, 120) || undefined;
      } else {
        const above = docAbove(raw, start);
        doc = above.doc;
      }
    }
    const kind: SymbolKind = def ? (def[2] === 'class' ? 'class' : parent !== undefined ? 'method' : 'function') : 'const';
    const name = def ? (def[3] as string) : (assign?.[1] as string);
    const sigParts: string[] = [];
    for (let k = i; k <= end && k < i + 6; k += 1) {
      sigParts.push((raw[k] as string).trim());
      if (/:\s*(?:#.*)?$/.test((masked[k] as string).trimEnd()) || !def) break;
    }
    let signature = sigParts.join(' ').replace(/\s+/g, ' ');
    if (!def && signature.length > 100) signature = `${signature.slice(0, 97)}...`;
    symbols.push({
      name,
      kind,
      ...(parent !== undefined && { parent: parent.name }),
      start: start + 1,
      line: i + 1,
      end: end + 1,
      signature: signature.length > 160 ? `${signature.slice(0, 157)}...` : signature,
      ...(doc !== undefined && doc !== '' && { doc }),
      depth: parent !== undefined ? 1 : 0
    });
    if (def) stack.push({ name, indent, end, kind });
  }
  return symbols;
}

function markdownSymbols(raw: string[]): CodeSymbol[] {
  const headings: { level: number; title: string; line: number }[] = [];
  let fence = false;
  raw.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) return;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) headings.push({ level: (m[1] as string).length, title: m[2] as string, line: i + 1 });
  });
  const symbols: CodeSymbol[] = [];
  const parents: { level: number; title: string }[] = [];
  headings.forEach((h, idx) => {
    let end = raw.length;
    for (let k = idx + 1; k < headings.length; k += 1) {
      if ((headings[k] as { level: number }).level <= h.level) {
        end = (headings[k] as { line: number }).line - 1;
        break;
      }
    }
    while (parents.length > 0 && (parents[parents.length - 1] as { level: number }).level >= h.level) parents.pop();
    const parent = parents[parents.length - 1];
    symbols.push({
      name: h.title,
      kind: 'section',
      ...(parent !== undefined && { parent: parent.title }),
      start: h.line,
      line: h.line,
      end: Math.max(h.line, end),
      signature: `${'#'.repeat(h.level)} ${h.title}`,
      depth: parents.length
    });
    parents.push(h);
  });
  return symbols;
}

function keySymbols(raw: string[], masked: string[], lang: Lang): CodeSymbol[] {
  const starts: { name: string; line: number; signature: string }[] = [];
  if (lang === 'json') {
    let depth = 0;
    masked.forEach((line, i) => {
      if (depth === 1) {
        const m = /^\s*"([^"]*)"\s*:/.exec(raw[i] as string);
        if (m) starts.push({ name: m[1] as string, line: i + 1, signature: (raw[i] as string).trim().slice(0, 120) });
      }
      for (const c of line) {
        if (c === '{' || c === '[') depth += 1;
        else if (c === '}' || c === ']') depth -= 1;
      }
    });
  } else if (lang === 'yaml') {
    raw.forEach((line, i) => {
      const m = /^([A-Za-z0-9_."'/-][^:#]*?):(?:\s|$)/.exec(line);
      if (m && !line.startsWith('-')) starts.push({ name: (m[1] as string).replace(/^["']|["']$/g, ''), line: i + 1, signature: line.trim().slice(0, 120) });
    });
  } else if (lang === 'toml') {
    raw.forEach((line, i) => {
      const table = /^\s*\[\[?([^\]]+)\]\]?/.exec(line);
      if (table) starts.push({ name: (table[1] as string).trim(), line: i + 1, signature: line.trim() });
    });
  }
  return starts.map((s, idx) => {
    let end = (starts[idx + 1]?.line ?? raw.length + 1) - 1;
    while (end > s.line && (raw[end - 1] as string).trim() === '') end -= 1;
    return { name: s.name, kind: 'key' as const, start: s.line, line: s.line, end, signature: s.signature, depth: 0 };
  });
}

function importsOf(raw: string[], lang: Lang): FileStructure['imports'] {
  const pattern = IMPORT_LINE[lang];
  if (pattern === undefined) return undefined;
  let count = 0;
  let first = -1;
  let last = -1;
  let inGoBlock = false;
  let inBraces = false;
  for (let i = 0; i < raw.length && i < 400; i += 1) {
    const line = raw[i] as string;
    const t = line.trim();
    if (lang === 'go' && /^import\s*\($/.test(t)) inGoBlock = true;
    const starts = pattern.test(line);
    const isImport = inGoBlock || inBraces || starts;
    if (isImport) {
      if ((starts || inGoBlock) && !inBraces && !/^[\s)}]*$/.test(t) && !/^import\s*\($/.test(t)) count += 1;
      if (first < 0) first = i;
      last = i;
      if ((lang === 'ts' || lang === 'js') && /^import\b[^'"]*\{[^}]*$/.test(t)) inBraces = true;
      else if (inBraces && /\}/.test(t)) inBraces = false;
      if (inGoBlock && t === ')') inGoBlock = false;
      continue;
    }
    if (t === '' || COMMENT_LINE.test(line) || /^['"]use strict['"];?$/.test(t)) continue;
    if (first >= 0) break;
  }
  return count > 0 ? { count, start: first + 1, end: last + 1 } : undefined;
}

/** Declarations, doc comments and the import block of one file. Regex rules, not a parser: see the README. */
export function detectStructure(text: string, lang: Lang): FileStructure {
  const raw = text.split(/\r?\n/);
  let symbols: CodeSymbol[] = [];
  if (BRACE_LANGS.has(lang)) symbols = braceSymbols(raw, maskCode(text, lang).split(/\r?\n/), lang);
  else if (lang === 'python') symbols = pythonSymbols(raw, maskCode(text, lang).split(/\r?\n/));
  else if (lang === 'markdown') symbols = markdownSymbols(raw);
  else if (lang === 'json' || lang === 'yaml' || lang === 'toml') symbols = keySymbols(raw, lang === 'json' ? maskCode(text, 'js').split(/\r?\n/) : raw, lang);
  const imports = importsOf(raw, lang);
  return imports === undefined ? { symbols } : { symbols, imports };
}

/**
 * The file's leading comment or module docstring (a few lines of text), indexed with every chunk of the file
 * as context, so "Great-circle distances on a spherical Earth" at the top of a file also finds `distance_km`.
 */
export function fileSummary(text: string): string {
  const lines = text.split(/\r?\n/, 40);
  const out: string[] = [];
  const triple = /"""|'''/;
  let inDocstring = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (out.length >= 4) break;
    if (inDocstring) {
      if (triple.test(line)) {
        const before = line.split(triple)[0]?.trim() ?? '';
        if (before !== '') out.push(before);
        break;
      }
      if (line !== '') out.push(line);
      continue;
    }
    if (line === '' || /^(?:#!|\/\/\s*SPDX|#\s*-\*-|['"]use strict['"]|package\s|pragma\s)/.test(line)) {
      if (out.length > 0) break;
      continue;
    }
    const py = /^[rRbBuU]?("""|''')(.*)$/.exec(line);
    if (py) {
      const rest = py[2] ?? '';
      const closed = triple.test(rest);
      const content = rest.split(triple)[0]?.trim() ?? '';
      if (content !== '') out.push(content);
      if (closed) break;
      inDocstring = true;
      continue;
    }
    const doc = /^(?:\/\/[!/]?|\/\*\*?|\*(?!\/)|#(?!\s*(?:include|define|if|import)\b))\s?(.*?)(?:\*\/)?$/.exec(line);
    if (doc) {
      const content = (doc[1] ?? '').trim();
      if (content !== '' && !content.startsWith('@')) out.push(content);
      continue;
    }
    break;
  }
  return out.join(' ').slice(0, 300);
}

export const qualifiedName = (symbol: CodeSymbol): string => (symbol.parent !== undefined ? `${symbol.parent}.${symbol.name}` : symbol.name);
