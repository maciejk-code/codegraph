/**
 * WordPress hook → callback synthesis.
 *
 * `do_action('x')` runs whatever `add_action('x', …)` put there, usually from
 * another file and often from another plugin, so nothing in the text of the
 * firing code names what it calls. This whole-graph pass joins the two by hook
 * name: the function (or template file) that fires a hook → each callback
 * registered on it.
 *
 * Two sources, and an edge says which it came from:
 *
 *  - The text. A hook's name is worked out as the set of strings it can be: from
 *    literals, class constants, what a property is set to in the class and those
 *    above and below it (`'thankyou_' . $this->id`), a list walked by `foreach`,
 *    what a method returns, what a method's own class passes it, and
 *    `current_filter()`. A part that can't be worked out stands for any text.
 *    Such a name links to the same name written the same way, and to a hook that
 *    nobody fires by its whole name when no more specific name fits it; those
 *    edges are marked `dynamic`. A callback counts when its function or class
 *    can be told from the registration. A closure has no node of its own: the
 *    edge goes to the function it is written in, marked `closure`.
 *  - A recording (`.codegraph-wp-hooks.jsonl` in the project root), written by
 *    the mu-plugin in scripts/wordpress/ on a development site: which code
 *    fired a hook and what WordPress then ran. Those edges are `observed`.
 *
 * The code that registers a callback links to it too (`references`), so one on a
 * core hook (`init`), which only WordPress fires, is seen to be used.
 * What can't be told links nothing.
 */
import type { Edge, Node } from '../types';
import type { ResolutionContext } from './types';
import type { MaybeYield } from './cooperative-yield';
import { stripCommentsForRegex } from './strip-comments';
import { nodesAroundLineIn } from './nodes-around';
import { enclosingFn, lineAt } from './synth-utils';
import { isTestPath } from '../search/query-utils';

const PHP_FILE = /\.(?:php|inc|phtml)$/i;
/** Not a method, a static call, a variable or a declaration of the same name. */
const CALL_RE =
  /(?:(->|::)(?=add_?(?:action|filter)\b)|(?<![\w$>:])(?<!\bfunction\s{1,8}&?)\\?)(addAction|addFilter|add_action|add_filter|do_action|apply_filters|do_action_ref_array|apply_filters_ref_array|do_action_deprecated|apply_filters_deprecated|wp_schedule_event|wp_schedule_single_event)\s*\(/g;
/** Where the hook's name is among the arguments of a call that fires one. */
const FIRE_HOOK_ARG: Readonly<Record<string, number>> = {
  do_action: 0, apply_filters: 0, do_action_ref_array: 0, apply_filters_ref_array: 0,
  do_action_deprecated: 0, apply_filters_deprecated: 0,
  // WP-Cron runs the hook later.
  wp_schedule_event: 2, wp_schedule_single_event: 1,
};
const CLASS_KINDS: ReadonlySet<string> = new Set(['class', 'trait', 'enum', 'interface']);
/** A hook with more pairs than this (WordPress's own `init`, indexed whole) is left out, not cut short. */
const MAX_PAIRS_PER_HOOK = 2000;
/** Letters a partly known name must spell out. */
const MIN_PATTERN_LETTERS = 6;
/** Stands in a hook's name for a part only known when the code runs. */
const ANY = '\0';
/** Stands for `current_filter()` until it is known which hooks run the function it is in. */
const CURRENT = '\x01';
/** A name that could be more strings than this counts as not known. */
const MAX_VALUES = 400;
/** How far a name is followed through variables, properties, methods and parameters. */
const MAX_DEPTH = 14;
const CLOSURE_RE = /^(?:static\s+)?(?:function\b|fn\b)/;
/** A class that lists its hooks for an event manager to register: `'save_post' => 'on_save'`. */
const SUBSCRIBED_RE = /\bfunction\s+get_?subscribed_?events\s*\(/i;
/** The recording of a running site's hooks, one JSON object per line. */
export const WORDPRESS_HOOK_RECORDING = '.codegraph-wp-hooks.jsonl';
/** Arguments are read no further than this from their call. */
const MAX_ARGS_LENGTH = 4000;

/** Whether an edit to this file can change what the pass finds (for sync). */
export function hasWordPressHookPattern(filePath: string, content: string): boolean {
  return PHP_FILE.test(filePath)
    && (/(?:add_?[Aa]ction|add_?[Ff]ilter|do_action|apply_filters|wp_schedule_)\w*\s*\(/.test(content) || SUBSCRIBED_RE.test(content));
}

/** The top-level arguments from just after a call's `(`, each trimmed; null when it doesn't close. */
function readArgs(src: string, from: number): string[] | null {
  const args: string[] = [];
  const end = Math.min(src.length, from + MAX_ARGS_LENGTH);
  let depth = 0;
  let start = from;
  for (let i = from; i < end; i++) {
    const c = src[i]!;
    if (c === "'" || c === '"') {
      for (i++; i < end && src[i] !== c; i++) if (src[i] === '\\') i++;
    } else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) {
        if (c !== ')') return null;
        const last = src.slice(start, i).trim();
        if (last) args.push(last);
        return args;
      }
      depth--;
    } else if (c === ',' && depth === 0) {
      args.push(src.slice(start, i).trim());
      start = i + 1;
      // The hook and its callback come first: a long body after them is not read.
      if (args.length === 3) return args;
      if (args.length === 1 && CLOSURE_RE.test(src.slice(start, start + 200).trimStart())) return [args[0]!, 'function'];
    }
  }
  return null;
}

/** The text of a string literal with nothing interpolated; null for anything else. */
function plainString(expr: string): string | null {
  const single = /^'((?:[^'\\]|\\[\s\S])*)'$/.exec(expr);
  if (single) return single[1]!.replace(/\\([\\'])/g, '$1');
  const double = /^"((?:[^"\\$]|\\[\\"$])*)"$/.exec(expr);
  return double ? double[1]!.replace(/\\([\s\S])/g, '$1') : null;
}

const simpleName = (s: string): string => s.slice(s.lastIndexOf('\\') + 1);

/** `text` split at each `at` outside strings and brackets, each part trimmed. */
function splitTop(text: string, at: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'" || c === '"') {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++;
    } else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 0 && text.startsWith(at, i)) {
      parts.push(text.slice(start, i).trim());
      i += at.length - 1;
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}
/** The text from just after an opening bracket to the one that closes it; null when it doesn't close. */
function bracketBody(text: string, from: number): string | null {
  let depth = 1;
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'" || c === '"') {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++;
    } else if (c === '(' || c === '[' || c === '{') depth++;
    else if ((c === ')' || c === ']' || c === '}') && --depth === 0) return text.slice(from, i);
  }
  return null;
}
/** The expression that starts at `from`: up to the `;` or the closing bracket that ends it. */
function expressionAt(text: string, from: number): string {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'" || c === '"') {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++;
    } else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { if (--depth < 0) return text.slice(from, i).trim(); }
    else if (c === ';' && depth === 0) return text.slice(from, i).trim();
  }
  return '';
}
/** What `a ? b : c`, `a ?: b` or `a ?? b` can be; null for anything else. */
function choices(expr: string): string[] | null {
  const either = splitTop(expr, '??');
  if (either.length > 1) return either;
  let depth = 0;
  let mark = -1;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i]!;
    if (c === "'" || c === '"') {
      for (i++; i < expr.length && expr[i] !== c; i++) if (expr[i] === '\\') i++;
    } else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 0 && c === '?' && expr[i + 1] !== '-' && mark < 0) mark = i;
    else if (depth === 0 && c === ':' && (expr[i + 1] === ':' || expr[i - 1] === ':')) continue;
    else if (depth === 0 && c === ':' && mark >= 0) {
      const yes = expr.slice(mark + 1, i).trim() || expr.slice(0, mark).trim();
      return [yes, expr.slice(i + 1).trim()];
    }
  }
  return null;
}
/** Whether the text between two places leaves a block it was in at the first. */
function leavesBlock(src: string, from: number, to: number): boolean {
  let depth = 0;
  for (let i = from; i < to; i++) {
    const c = src[i]!;
    if (c === "'" || c === '"') {
      for (i++; i < to && src[i] !== c; i++) if (src[i] === '\\') i++;
    } else if (c === '{') depth++;
    else if (c === '}' && --depth < 0) return true;
  }
  return false;
}
/** The arguments when all of `expr` is one call of `name`. */
function callArgs(expr: string, name: string): string[] | null {
  const m = new RegExp(`^\\\\?${name}\\s*\\(`).exec(expr);
  const body = m && bracketBody(expr, m[0].length);
  return body !== null && m![0].length + body.length + 1 === expr.length ? splitTop(body, ',').filter((a) => a !== '') : null;
}

/** Whether a partly known name spells enough to link by. */
const saysEnough = (name: string): boolean => name.replace(/[^A-Za-z]/g, '').length >= MIN_PATTERN_LETTERS;
/** What a partly known name fits. */
function patternOf(name: string): RegExp {
  return new RegExp(`^${name.split(ANY).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^\\s\\0]+')}$`);
}

/** A file being read: its text without comments, and its nodes. */
interface Text { file: string; src: string; nodes: readonly Node[] }
interface Site { file: string; line: number }
interface Callback { node: Node; closure?: true }
interface Registration extends Site { target: Node; closure?: true }
interface Firing extends Site { source: Node }

export async function wordPressHookEdges(ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  const registered = new Map<string, Map<string, Registration>>();
  const fired = new Map<string, Map<string, Firing>>();

  const enclosingClass = (nodes: readonly Node[], line: number): Node | null => {
    let best: Node | null = null;
    for (const n of nodesAroundLineIn(nodes, line)) {
      if (!CLASS_KINDS.has(n.kind) || n.startLine > line || (n.endLine ?? n.startLine) < line) continue;
      if (!best || n.startLine >= best.startLine) best = n;
    }
    return best;
  };

  /** The full names a file's `use` lines give its short ones, and its namespace. */
  const namesIn = new Map<string, { ns: string; uses: Map<string, string> }>();
  const fullName = (written: string, file: string): string => {
    if (written.startsWith('\\')) return written.slice(1);
    let names = namesIn.get(file);
    if (!names) {
      const { src } = textOf(file);
      names = { ns: /^\s*(?:<\?php\s+)?namespace\s+([\w\\]+)/m.exec(src)?.[1] ?? '', uses: new Map() };
      for (const m of src.matchAll(/^\s*use\s+(?!function\b|const\b)([\w\\]+)(?:\s+as\s+(\w+))?\s*;/gm)) names.uses.set(m[2] ?? simpleName(m[1]!), m[1]!.replace(/^\\/, ''));
      for (const m of src.matchAll(/^\s*use\s+([\w\\]+)\\\{([^}]*)\}/gm)) for (const part of m[2]!.split(',')) {
        const one = /^\s*([\w\\]+)(?:\s+as\s+(\w+))?\s*$/.exec(part);
        if (one) names.uses.set(one[2] ?? simpleName(one[1]!), `${m[1]!.replace(/^\\/, '')}\\${one[1]}`);
      }
      namesIn.set(file, names);
    }
    const [head, ...rest] = written.split('\\');
    const used = names.uses.get(head!);
    return [used ?? (names.ns ? `${names.ns}\\${head}` : head!), ...rest].join('\\');
  };
  /** The one class of this name; with several, the one the name means in `file`. */
  const classNamed = (written: string, file: string): Node | null => {
    const found = ctx.getNodesByName(simpleName(written)).filter((n) => n.language === 'php' && CLASS_KINDS.has(n.kind));
    if (found.length <= 1) return found[0] ?? null;
    const means = (full: string): Node | null => {
      const exact = found.filter((n) => n.qualifiedName.replace(/\\/g, '::') === full.replace(/\\/g, '::'));
      return exact.length === 1 ? exact[0]! : null;
    };
    const here = found.filter((n) => n.filePath === file);
    // A name in a string is always the full one.
    return means(fullName(written, file)) ?? means(written.replace(/^\\/, '')) ?? (here.length === 1 && !written.includes('\\') ? here[0]! : null);
  };

  /** What one class extends, implements and uses: its own, not those of every class of its name. */
  const parentsOf = (cls: Node): Node[] =>
    ctx.getSupertypeNodes?.(cls.id)
      ?? (ctx.getSupertypes?.(cls.name, 'php') ?? []).flatMap((name) => classNamed(name, cls.filePath) ?? []);

  /** `method` as `cls` declares it, or the nearest supertype or trait that does. */
  const methodOf = (cls: Node, method: string): Node | null => {
    const lower = method.toLowerCase();
    let level = [cls];
    const seen = new Set([cls.id]);
    for (let depth = 0; depth < 6 && level.length > 0; depth++) {
      const above: Node[] = [];
      for (const c of level) {
        const own = ctx.getNodesInFile(c.filePath).find(
          (n) => n.kind === 'method' && n.name.toLowerCase() === lower
            && n.startLine >= c.startLine && n.startLine <= (c.endLine ?? c.startLine),
        );
        if (own) return own;
        for (const up of parentsOf(c)) if (!seen.has(up.id)) { seen.add(up.id); above.push(up); }
      }
      level = above;
    }
    return null;
  };

  /** The files last read, without their comments. */
  const texts = new Map<string, Text>();
  const textOf = (file: string): Text => {
    let text = texts.get(file);
    if (text) return text;
    text = { file, src: stripCommentsForRegex(ctx.readFile(file) ?? '', 'php'), nodes: ctx.getNodesInFile(file) };
    if (texts.size >= 200) texts.delete(texts.keys().next().value!);
    texts.set(file, text);
    return text;
  };
  /** Where a class is written: its file, and the offsets it spans there. */
  const bodyOf = (cls: Node): { text: Text; from: number; to: number } => {
    const text = textOf(cls.filePath);
    let from = 0;
    for (let line = 1; line < cls.startLine && from >= 0; line++) from = text.src.indexOf('\n', from) + 1 || -1;
    let to = Math.max(from, 0);
    for (let line = cls.startLine; line <= (cls.endLine ?? cls.startLine); line++) {
      const next = text.src.indexOf('\n', to);
      if (next < 0) { to = text.src.length; break; }
      to = next + 1;
    }
    return { text, from: Math.max(from, 0), to };
  };
  const above = (cls: Node): Node[] => {
    const out: Node[] = [];
    const seen = new Set([cls.id]);
    for (let level = [cls]; level.length > 0 && out.length < 20;) {
      const next: Node[] = [];
      for (const c of level) for (const up of parentsOf(c)) if (!seen.has(up.id)) { seen.add(up.id); next.push(up); }
      out.push(...next);
      level = next;
    }
    return out;
  };
  let children: Map<string, Node[]> | null = null;
  const below = (cls: Node): Node[] => {
    if (!children) {
      children = new Map();
      for (const c of ctx.getNodesByKind('class')) {
        if (c.language !== 'php' || isTestPath(c.filePath)) continue;
        for (const up of parentsOf(c)) {
          const of = children.get(up.id);
          if (of) of.push(c); else children.set(up.id, [c]);
        }
      }
    }
    const out: Node[] = [];
    const seen = new Set([cls.id]);
    for (let level = [cls]; level.length > 0 && out.length < 500;) {
      const next: Node[] = [];
      for (const c of level) for (const down of children.get(c.id) ?? []) if (!seen.has(down.id)) { seen.add(down.id); next.push(down); }
      out.push(...next);
      level = next;
    }
    return out;
  };
  /** Variables whose value is known while one round of a `foreach` is read. */
  const bound = new Map<string, string>();
  let boundIn: string | undefined;
  /** One call being followed into a function: what its parameters are given there. */
  interface Frame { fn: string; args: Map<string, Written>; parent: Frame | null }
  let frame: Frame | null = null;
  const inFrame = <T>(to: Frame | null, run: () => T): T => {
    const was = frame;
    frame = to;
    try { return run(); } finally { frame = was; }
  };
  const families = new Map<string, Node[]>();
  /** A class with those above and below it: whose code `$this` in it can be running. */
  let runningAs: { cls: Node; line: Node[] } | null = null;
  const familyOf = (cls: Node): Node[] => {
    // `$this` known to be one class: that class and what it extends.
    if (runningAs && runningAs.line.some((c) => c.id === cls.id)) return runningAs.line;
    let of = families.get(cls.id);
    if (!of) families.set(cls.id, (of = [cls, ...above(cls), ...below(cls)]));
    return of;
  };
  interface Written { expr: string; at: number; text: Text; frame?: Frame; each?: true }
  const foundIn = new Map<string, Written[]>();
  /** What `re`'s first group matches in the text of each of `classes`, or the expression that follows it; `key` names the search. */
  const writtenIn = (classes: Node[], key: string, re: RegExp): Written[] => {
    const out: Written[] = [];
    for (const c of classes) {
      const k = `${c.id}#${key}`;
      let found = foundIn.get(k);
      if (!found) {
        const { text, from, to } = bodyOf(c);
        found = [...text.src.slice(from, to).matchAll(re)].map((m) => ({
          expr: m[1] === undefined ? expressionAt(text.src, from + m.index! + m[0].length) : m[1].trim(), at: from + m.index!, text,
        }));
        foundIn.set(k, found);
      }
      out.push(...found);
    }
    return out;
  };
  const lines = new Map<string, Node[]>();
  const lineOf = (cls: Node): Node[] => {
    let of = lines.get(cls.id);
    if (!of) lines.set(cls.id, (of = [cls, ...above(cls)]));
    return of;
  };
  /**
   * What `find` gives for `$this` in `cls`: for each class the object can be,
   * what the nearest class from it upwards has. So a value `cls` inherits is
   * left out when it, or the class below it, has its own.
   */
  const nearest = (cls: Node, find: (c: Node) => Written[]): Written[] => {
    const known = runningAs && runningAs.line.some((c) => c.id === cls.id) ? [runningAs.line] : [cls, ...below(cls)].map(lineOf);
    const out = new Map<string, Written>();
    for (const line of known) {
      for (const c of line) {
        const found = find(c);
        for (const w of found) out.set(`${w.text.file}:${w.at}`, w);
        if (found.length) break;
      }
    }
    return [...out.values()];
  };
  /** Everything a property can be set to, its default included. */
  const propertySet = (cls: Node, name: string): Written[] => {
    const re = new RegExp(`(?:\\b(?:public|protected|private|static|var|readonly|\\??[A-Za-z_\\\\]+)\\s+\\$|\\$this->|\\b(?:self|static|parent)::\\$)${name}\\s*=(?![=>])\\s*`, 'g');
    return nearest(cls, (c) => writtenIn([c], `$${name}`, re));
  };

  const functionNamed = (written: string, file: string): Node | null => {
    const found = ctx.getNodesByName(simpleName(written)).filter((n) => n.language === 'php' && n.kind === 'function');
    if (found.length <= 1) return found[0] ?? null;
    // Several plugins may declare one name: the one the registering file declares, else none.
    const here = found.filter((n) => n.filePath === file);
    if (here.length === 1) return here[0]!;
    if (!written.includes('\\')) return null;
    const full = written.replace(/^\\/, '').replace(/\\/g, '::');
    const exact = found.filter((n) => n.qualifiedName.replace(/\\/g, '::') === full);
    return exact.length === 1 ? exact[0]! : null;
  };

  /** Whether a place is in the parameter list of the function it is in: `$name = ''` there is a default. */
  const inParams = (nodes: readonly Node[], src: string, at: number): boolean => {
    const fn = enclosingFn(nodes, lineAt(src, at));
    if (!fn) return false;
    const open = src.slice(Math.max(0, at - 4000), at).search(new RegExp(`\\bfunction\\s+&?${fn.name}\\s*\\((?![\\s\\S]*\\bfunction\\s+&?${fn.name}\\s*\\()`));
    if (open < 0) return false;
    const start = src.indexOf('(', Math.max(0, at - 4000) + open) + 1;
    const inside = bracketBody(src, start);
    return inside !== null && at < start + inside.length;
  };

  /** The last `$name = value;` above `at` in the same function (or both outside one). */
  const lastAssigned = (name: string, src: string, at: number, nodes: readonly Node[]): { value: string; at: number } | null => {
    const from = Math.max(0, at - 20000);
    const made = [...src.slice(from, at).matchAll(new RegExp(`\\$${name}\\s*=(?![=>])\\s*`, 'g'))].pop();
    if (!made) return null;
    const madeAt = from + made.index!;
    const scope = (i: number): string | undefined => enclosingFn(nodes, lineAt(src, i))?.id;
    return scope(madeAt) === scope(at) && !inParams(nodes, src, madeAt) ? { value: expressionAt(src, madeAt + made[0].length), at: madeAt } : null;
  };

  /** The class an expression in class position is of: `$this`, `self::class`, `Foo::class`, `'Foo'`, `new Foo()`, `$obj`. */
  const classOf = (expr: string, src: string, at: number, file: string, nodes: readonly Node[], depth = 0): Node | null => {
    if (/^(?:&\s*)?\$this$|^(?:self|static)::class$|^__CLASS__$|^(?:get_class\(\s*\$this\s*\)|get_called_class\(\s*\))$/.test(expr)) {
      return enclosingClass(nodes, lineAt(src, at));
    }
    if (/^\(?\s*new\s+(?:self|static)\b/.test(expr)) return enclosingClass(nodes, lineAt(src, at));
    const named = /^(\\?[A-Za-z_][\w\\]*)::class$/.exec(expr) ?? /^\(?\s*new\s+(\\?[A-Za-z_][\w\\]*)/.exec(expr);
    if (named) return classNamed(named[1]!, file);
    // `Foo::instance()`, `container()->get( Foo::class )`
    const made1 = /^(\\?[A-Za-z_][\w\\]*)::(?:get_?)?instance\(\s*\)$/i.exec(expr) ?? /->get\(\s*(\\?[A-Za-z_][\w\\]*)::class\s*\)$/.exec(expr);
    if (made1) return /^(?:self|static)$/.test(made1[1]!) ? enclosingClass(nodes, lineAt(src, at)) : classNamed(made1[1]!, file);
    const property = /^(?:\$this->|(?:self|static)::\$)([A-Za-z_]\w*)$/.exec(expr);
    if (property) {
      const cls = enclosingClass(nodes, lineAt(src, at));
      if (!cls || depth >= 3) return null;
      const typed = writtenIn([cls, ...above(cls)], `:${property[1]}`,
        new RegExp(`\\b(?:public|protected|private|readonly|static)\\s+\\??(\\\\?[A-Z][\\w\\\\]*)\\s+\\$${property[1]}\\b`, 'g'))[0];
      if (typed) return classNamed(typed.expr, typed.text.file);
      for (const set of propertySet(cls, property[1]!)) {
        const of = set.expr === 'null' ? null : classOf(set.expr, set.text.src, set.at, set.text.file, set.text.nodes, depth + 1);
        if (of) return of;
      }
      return null;
    }
    if (/\)$/.test(expr) && !/^\(?\s*new\b/.test(expr)) {
      const text = textOf(file);
      for (const w of depth < 3 ? memberOf(expr, text, at) ?? [] : []) {
        const of = classOf(w.expr, w.text.src, w.at, w.text.file, w.text.nodes, depth + 1);
        if (of) return of;
      }
      return null;
    }
    const text = plainString(expr);
    if (text !== null) return /^\\?[A-Za-z_][\w\\]*$/.test(text) ? classNamed(text, file) : null;
    const variable = /^(?:&\s*)?\$([A-Za-z_]\w*)$/.exec(expr);
    if (!variable) return null;
    const made = lastAssigned(variable[1]!, src, at, nodes);
    if (made) return depth < 4 ? classOf(made.value, src, made.at, file, nodes, depth + 1) : null;
    const fn = enclosingFn(nodes, lineAt(src, at));
    const type = fn && paramsOf(fn).find((p) => p.name === variable[1])?.type;
    return type ? classNamed(type, file) : null;
  };

  const namedCallbackOf = (expr: string, src: string, at: number, file: string, nodes: readonly Node[]): Node | null => {
    const text = plainString(expr);
    if (text !== null) {
      const parts = text.split('::');
      if (parts.length === 2) {
        const cls = classNamed(parts[0]!, file);
        return cls && methodOf(cls, parts[1]!);
      }
      return /^\\?[A-Za-z_][\w\\]*$/.test(text) ? functionNamed(text, file) : null;
    }
    // `__NAMESPACE__ . '\\boot'`
    const inNamespace = /^__NAMESPACE__\s*\.\s*(['"][\s\S]*['"])$/.exec(expr);
    if (inNamespace) {
      const ns = /^\s*(?:<\?php\s+)?namespace\s+([\w\\]+)/m.exec(src)?.[1];
      const rest = plainString(inNamespace[1]!) ?? inNamespace[1]!.slice(1, -1);
      const name = rest.replace(/^\\+/, '');
      if (!ns || !/^[A-Za-z_][\w\\]*(?:::\w+)?$/.test(name)) return null;
      const [head, method] = name.split('::');
      if (method === undefined) return functionNamed(`${ns}\\${head}`, file);
      const cls = classNamed(`${ns}\\${head}`, file);
      return cls && methodOf(cls, method);
    }
    // `$n( 'boot' )`, with `$n = fn( $f ) => __NAMESPACE__ . "\\$f"`
    const helped = /^\$([A-Za-z_]\w*)\(\s*(['"][\w\\]+['"])\s*\)$/.exec(expr);
    if (helped) {
      const made = lastAssigned(helped[1]!, src, at, nodes);
      return made && CLOSURE_RE.test(made.value) && made.value.includes('__NAMESPACE__')
        ? functionNamed(`${fullName('x', file).slice(0, -2)}\\${plainString(helped[2]!)}`, file) : null;
    }
    // `$this->boot(...)`, `self::boot(...)`, `boot(...)`
    const firstClass = /^(?:(\$this|self|static|\\?[A-Za-z_][\w\\]*)(?:->|::))?(\\?[A-Za-z_][\w\\]*)\s*\(\s*\.\.\.\s*\)$/.exec(expr);
    if (firstClass) {
      const [, on, name] = firstClass;
      if (!on) return functionNamed(name!, file);
      const cls = classOf(on === '$this' ? on : `${on}::class`, src, at, file, nodes);
      return cls && methodOf(cls, name!);
    }
    // `[$this, 'boot']`, `array($this, 'boot')`
    const array = /^(?:\[|array\s*\()([\s\S]*)[\])]$/i.exec(expr);
    if (!array) return null;
    const pair = readArgs(`${array[1]})`, 0);
    const named = pair?.length !== 2 ? [] : plainString(pair[1]!) === null ? namesOf(pair[1]!, textOf(file), at) : [plainString(pair[1]!)];
    const method = named.length === 1 && named[0] !== ANY ? named[0]! : null;
    if (!method || !/^\w+$/.test(method)) return null;
    const cls = classOf(pair![0]!, src, at, file, nodes);
    // On `$this`, the method the running class has.
    const running = cls && runningAs && /^(?:&\s*)?\$this$/.test(pair![0]!) && runningAs.line.some((c) => c.id === cls.id) ? runningAs.cls : cls;
    return running && methodOf(running, method);
  };

  const joinAll = (sets: string[][]): string[] => {
    let out = [''];
    for (const set of sets) {
      const with_ = out.length * set.length > MAX_VALUES ? [ANY] : set;
      out = out.flatMap((a) => with_.map((b) => a + b));
    }
    return [...new Set(out.map((n) => n.replace(/\0+/g, ANY)))];
  };

  interface Walk { list: string; key: boolean; at: number; names: string[] }
  /** The `foreach` around `at` that sets `$name`, or null when `$name` is set again after it. */
  const walked = (name: string, t: Text, at: number, after: number): Walk | null => {
    const from = Math.max(after, at - 20000, 0);
    let found: Walk | null = null;
    for (const m of t.src.slice(from, at).matchAll(/\bforeach\s*\(/g)) {
      const start = from + m.index!;
      const head = bracketBody(t.src, start + m[0].length);
      const as = head === null ? -1 : head.search(/\sas\s(?![\s\S]*\sas\s)/);
      if (as < 0) continue;
      const names = splitTop(head!.slice(as + 4), '=>').map((n) => n.replace(/^&/, ''));
      const index = names.indexOf(`$${name}`);
      if (index >= 0) found = { list: head!.slice(0, as).trim(), key: names.length === 2 && index === 0, at: start, names };
    }
    return found && enclosingFn(t.nodes, lineAt(t.src, found.at))?.id === enclosingFn(t.nodes, lineAt(t.src, at))?.id ? found : null;
  };

  interface Param { name: string; preset: string | null; type?: string }
  const paramLists = new Map<string, Param[]>();
  const paramsOf = (fn: Node): Param[] => {
    let list = paramLists.get(fn.id);
    if (!list) {
      const { text, from, to } = bodyOf(fn);
      const open = new RegExp(`\\bfunction\\s+&?${fn.name}\\s*\\(`).exec(text.src.slice(from, to));
      const inside = open && bracketBody(text.src, from + open.index + open[0].length);
      list = (inside ? splitTop(inside, ',') : []).flatMap((p) => {
        const m = /\$([A-Za-z_]\w*)\s*(?:=\s*([\s\S]*))?$/.exec(p);
        const type = /(?:^|[\s?])(\\?[A-Z][\w\\]*)\s+&?\s*\$/.exec(p)?.[1];
        return m ? [{ name: m[1]!, preset: m[2] ?? null, ...(type ? { type } : {}) }] : [];
      });
      paramLists.set(fn.id, list);
    }
    return list;
  };
  interface Call { args: string[]; at: number; text: Text; each?: true }
  /** Calls of global functions, by name, for the names looked for so far. */
  const globalCalls = new Map<string, Array<{ file: string; at: number; args: string[] }>>();
  /** Functions whose calls are still to be looked for; the site that needs them is read again after. */
  const wanted = new Set<string>();
  let deferred = false;
  const methodCalls = new Map<string, Call[]>();
  /** The calls of a function: a method's by its own class, a global function's anywhere. */
  const callsTo = (fn: Node): Call[] => {
    if (fn.kind !== 'method') {
      const known = globalCalls.get(fn.name);
      if (!known) { wanted.add(fn.name); deferred = true; return []; }
      return known.map((c) => ({ args: c.args, at: c.at, text: textOf(c.file) }));
    }
    const cls = enclosingClass(ctx.getNodesInFile(fn.filePath), fn.startLine);
    if (!cls) return [];
    const key = `${fn.id}#${runningAs?.cls.id ?? ''}`;
    let out = methodCalls.get(key);
    if (out) return out;
    out = [];
    const calls = new RegExp(`(?:\\$this->|\\b(?:self|static|parent)::)${fn.name}\\s*\\(`, 'g');
    const passed = new RegExp(`['"]${fn.name}['"]`);
    for (const { text, from: a, to: b } of familyOf(cls).map(bodyOf)) {
      const body = text.src.slice(a, b);
      for (const m of body.matchAll(calls)) {
        const inside = bracketBody(text.src, a + m.index! + m[0].length);
        if (inside !== null) out.push({ args: splitTop(inside, ','), at: a + m.index!, text });
      }
      if (passed.test(body)) for (const m of body.matchAll(/\barray_(walk|map)\s*\(/g)) {
        const args = splitTop(bracketBody(text.src, a + m.index! + m[0].length) ?? '', ',');
        const [list, by] = m[1] === 'walk' ? [args[0], args[1]] : [args[1], args[0]];
        if (list && by && passed.test(by)) out.push({ args: [list], at: a + m.index!, text, each: true });
      }
    }
    methodCalls.set(key, out);
    return out;
  };
  /** The parameter `$name` is at a place, with the function it is of; null when it is none. */
  const paramAt = (name: string, t: Text, at: number): { fn: Node; index: number; preset: string | null } | null => {
    const fn = enclosingFn(t.nodes, lineAt(t.src, at));
    const index = fn ? paramsOf(fn).findIndex((p) => p.name === name) : -1;
    return index < 0 ? null : { fn: fn!, index, preset: paramsOf(fn!)[index]!.preset };
  };
  /** What a parameter is given, by the call being followed or else by every call. */
  const given = (name: string, t: Text, at: number): Written[] => {
    const param = paramAt(name, t, at);
    if (!param) return [];
    if (frame?.fn === param.fn.id) {
      const arg = frame.args.get(name);
      return arg ? [arg] : param.preset !== null ? [{ expr: param.preset, at, text: t }] : [];
    }
    return callsTo(param.fn).flatMap((c) => {
      const expr = c.args[param.index] || param.preset;
      return expr ? [{ expr, at: c.at, text: c.text, each: c.each }] : [];
    });
  };
  /** Reads what `w` holds where it is written: a parameter's argument in the caller's frame. */
  const reading = <T>(w: Written, run: () => T): T => (w.frame ? inFrame(w.frame, run) : run());
  const argsFor = (fn: Node, args: string[], text: Text, at: number, parent: Frame | null): Map<string, Written> => {
    const out = new Map<string, Written>();
    paramsOf(fn).forEach((p, i) => {
      if (args[i]) out.set(p.name, { expr: args[i]!, at, text, ...(parent ? { frame: parent } : {}) });
    });
    return out;
  };

  interface Item { key: string | null; value: string; at: number; text: Text }
  /** The items a list is written with; null when it can't be read. */
  const itemsOf = (expr: string, t: Text, at: number, depth: number): Item[] | null => {
    if (depth > MAX_DEPTH) return null;
    const filtered = callArgs(expr, 'apply_filters');
    if (filtered) return filtered[1] ? itemsOf(filtered[1], t, at, depth + 1) : null;
    const wrapped = callArgs(expr, 'array_(?:unique|filter|values)');
    if (wrapped) return wrapped[0] ? itemsOf(wrapped[0], t, at, depth + 1) : null;
    const keys = callArgs(expr, 'array_keys');
    if (keys) return keys[0] ? (itemsOf(keys[0], t, at, depth + 1) ?? []).flatMap((i) => (i.key === null ? [] : [{ ...i, key: null, value: i.key }])) : null;
    const merged = callArgs(expr, 'array_merge') ?? (splitTop(expr, ' + ').length > 1 ? splitTop(expr, ' + ') : null);
    if (merged) return merged.flatMap((m) => itemsOf(m, t, at, depth + 1) ?? []);
    const cast = /^\(array\)\s*([\s\S]*)$/.exec(expr);
    if (cast) return itemsOf(cast[1]!, t, at, depth + 1);
    const items = callArgs(expr, 'array') ?? (expr.startsWith('[') && bracketBody(expr, 1)?.length === expr.length - 2 ? splitTop(expr.slice(1, -1), ',') : null);
    if (items) {
      return items.filter((i) => i !== '').map((item) => {
        const pair = splitTop(item, '=>');
        return { key: pair.length === 2 ? pair[0]! : null, value: pair[pair.length - 1]!, at, text: t };
      });
    }
    const variable = /^\$([A-Za-z_]\w*)$/.exec(expr);
    if (variable && variable[1] !== 'this') {
      const made = lastAssigned(variable[1]!, t.src, at, t.nodes);
      if (made) return itemsOf(made.value, t, made.at, depth + 1);
      const from = given(variable[1]!, t, at).filter((g) => !g.each);
      return from.length ? from.flatMap((g) => reading(g, () => itemsOf(g.expr, g.text, g.at, depth + 1)) ?? []) : null;
    }
    const member = memberOf(expr, t, at);
    return member?.length ? member.flatMap((m) => reading(m, () => itemsOf(m.expr, m.text, m.at, depth + 1)) ?? []) : null;
  };
  /** The keys or values of a list, each as the strings it can be; null when the list can't be read. */
  const listOf = (expr: string, key: boolean, t: Text, at: number, depth: number): string[] | null =>
    itemsOf(expr, t, at, depth)?.flatMap((i) => {
      const part = key ? i.key : i.value;
      return part === null ? [] : namesOf(part, i.text, i.at, depth + 1).filter((n) => n !== ANY);
    }) ?? null;

  /** What a property, a class constant or a method without arguments can hold; null for any other expression. */
  const memberOf = (expr: string, t: Text, at: number): Written[] | null => {
    const here = (): Node | null => enclosingClass(t.nodes, lineAt(t.src, at));
    const property = /^(?:\$this->|(?:self|static)::\$)([A-Za-z_]\w*)$/.exec(expr);
    if (property) {
      const cls = here();
      return cls ? propertySet(cls, property[1]!) : [];
    }
    const constant = /^(self|static|parent|\\?[A-Za-z_][\w\\]*)::([A-Za-z_]\w*)$/.exec(expr);
    if (constant && constant[2] !== 'class') {
      const own = /^(?:self|static|parent)$/.test(constant[1]!);
      const cls = own ? here() : classNamed(constant[1]!, t.file);
      if (!cls) return [];
      const from = constant[1] === 'static' ? familyOf(cls) : [cls, ...above(cls)];
      const found = writtenIn(from, `const ${constant[2]}`, new RegExp(`\\bconst\\s+(?:[A-Za-z]+\\s+)?${constant[2]}\\s*=\\s*`, 'g'));
      return constant[1] === 'static' ? found : found.slice(0, 1);
    }
    const call = /^(\$this->|(?:self|static|parent)::|\\?(?=[A-Za-z_]))([A-Za-z_][\w\\]*)\s*\(/.exec(expr);
    const inside = call && bracketBody(expr, call[0].length);
    if (!call || inside === null || call[0].length + inside.length + 1 !== expr.length) return null;
    const args = splitTop(inside, ',');
    const returned = (own: Node): Written[] => {
      const into: Frame = { fn: own.id, args: argsFor(own, args, t, at, frame), parent: frame };
      return writtenIn([own], 'return', /\breturn\b\s*(?!;)/g).map((w) => ({ ...w, frame: into }));
    };
    if (!/[>:]$/.test(call[1]!)) {
      const fn = functionNamed(call[2]!, t.file);
      return fn ? returned(fn) : null;
    }
    const method = [expr, call[2]!];
    {
      const cls = here();
      if (!cls) return [];
      return nearest(cls, (c) => {
        const own = ctx.getNodesInFile(c.filePath).find((n) => n.kind === 'method' && n.name === method[1]
          && n.startLine >= c.startLine && n.startLine <= (c.endLine ?? c.startLine));
        return own ? returned(own) : [];
      });
    }
  };

  /** The strings `expr` can be, with ANY for each part that can't be worked out. */
  const namesOf = (expr: string, t: Text, at: number, depth = 0): string[] => {
    const text = plainString(expr);
    if (text !== null) return [text];
    if (depth > MAX_DEPTH || expr === '') return [ANY];
    const parts = splitTop(expr, '.');
    if (parts.length > 1) return joinAll(parts.map((p) => namesOf(p, t, at, depth + 1)));
    if (/^"[\s\S]*"$/.test(expr)) {
      const sets: string[][] = [];
      let last = 0;
      const inside = expr.slice(1, -1);
      for (const m of inside.matchAll(/\{(\$[^}]*)\}|\$\{[^}]*\}|(\$\w+(?:->\w+)?)(\[[^\]]*\])?/g)) {
        sets.push([inside.slice(last, m.index!)], m[3] ? [ANY] : namesOf(m[1] ?? m[2] ?? '', t, at, depth + 1));
        last = m.index! + m[0].length;
      }
      return joinAll([...sets, [inside.slice(last)]]);
    }
    if (expr === '__FUNCTION__') return [enclosingFn(t.nodes, lineAt(t.src, at))?.name ?? ANY];
    if (expr === '__CLASS__' || expr === 'self::class') return [enclosingClass(t.nodes, lineAt(t.src, at))?.qualifiedName.replaceAll('::', '\\') ?? ANY];
    if (/^\\?current_(?:filter|action)\(\s*\)$/.test(expr)) {
      const fn = enclosingFn(t.nodes, lineAt(t.src, at));
      return [fn ? `${CURRENT}${fn.id}${CURRENT}` : ANY];
    }
    const either = choices(expr);
    if (either) return [...new Set(either.flatMap((e) => namesOf(e, t, at, depth + 1)))];
    if (/^\([\s\S]*\)$/.test(expr) && bracketBody(expr, 1)?.length === expr.length - 2) return namesOf(expr.slice(1, -1).trim(), t, at, depth + 1);
    const format = callArgs(expr, 'sprintf');
    if (format) {
      const parts = plainString(format[0] ?? '')?.split(/%(?:\d+\$)?[sd]/);
      if (!parts || parts.some((p) => p.includes('%'))) return [ANY];
      return joinAll(parts.flatMap((p, i) => (i === 0 ? [[p]] : [namesOf(format[i] ?? '', t, at, depth + 1), [p]])));
    }
    if (/^\\?[A-Z][A-Z0-9_]*(?:\\[A-Z][A-Z0-9_]*)*$/.test(expr)) return [globalConstant(simpleName(expr)) ?? ANY];
    const filtered = callArgs(expr, 'apply_filters');
    if (filtered) return filtered[1] ? namesOf(filtered[1], t, at, depth + 1) : [ANY];
    const all = (found: Written[]): string[] => {
      const names = new Set<string>();
      for (const f of found) {
        for (const n of reading(f, () => (f.each ? listOf(f.expr, false, f.text, f.at, depth + 1) ?? [ANY] : namesOf(f.expr, f.text, f.at, depth + 1)))) names.add(n);
        if (names.size > MAX_VALUES) return [ANY];
      }
      names.delete('');
      return names.size === 0 ? [ANY] : [...names];
    };
    const variable = /^\$([A-Za-z_]\w*)$/.exec(expr);
    if (variable && variable[1] !== 'this') {
      const name = variable[1]!;
      const scope = enclosingFn(t.nodes, lineAt(t.src, at))?.id;
      if (bound.has(name) && boundIn === (scope ?? t.file)) return [bound.get(name)!];
      const { made, settled } = assignedBefore(name, t, at);
      const walk = walked(name, t, at, made[0]?.at ?? 0);
      if (walk) {
        const list = listOf(walk.list, walk.key, t, walk.at, depth + 1);
        return list?.length && list.length <= MAX_VALUES ? [...new Set(list)] : [ANY];
      }
      const names = new Set(made.flatMap((m) => (m.append
        ? joinAll([namesOf(expr, t, m.at, depth + 1), namesOf(m.value, t, m.at, depth + 1)])
        : namesOf(m.value, t, m.at, depth + 1))));
      if (!settled) {
        const key = `${scope}#${name}`;
        const open = frame === null && runningAs === null;
        let from = open ? paramNames.get(key) : undefined;
        if (!from) {
          // A function that hands its parameter to itself comes back here.
          if (open) paramNames.set(key, [ANY]);
          const before = deferred;
          deferred = false;
          const passed = given(name, t, at);
          from = passed.length ? all(passed) : made.length ? [] : [ANY];
          if (open && !deferred) paramNames.set(key, from); else if (open) paramNames.delete(key);
          deferred ||= before;
        }
        for (const n of from) names.add(n);
      }
      return names.size === 0 || names.size > MAX_VALUES ? [ANY] : [...names];
    }
    const member = memberOf(expr, t, at);
    return member ? all(member) : [ANY];
  };
  const constantValues = new Map<string, string | null>();
  /** What `const X = 'x';` outside a class or `define( 'X', 'x' )` gives a constant that is given one value. */
  const globalConstant = (name: string): string | null => {
    let value = constantValues.get(name);
    if (value === undefined) {
      const found = new Set<string>();
      for (const n of ctx.getNodesByName(name)) {
        if (n.language !== 'php' || n.kind !== 'constant') continue;
        const { text, from } = bodyOf(n);
        const m = new RegExp(`(?:\\bconst\\s+${name}\\s*=|\\bdefine\\s*\\(\\s*['"][\\w\\\\]*${name}['"]\\s*,)\\s*('[^']*'|"[^"$]*")`).exec(text.src.slice(from, from + 400));
        found.add((m && plainString(m[1]!)) ?? '');
      }
      value = found.size === 1 ? [...found][0]! || null : null;
      constantValues.set(name, value);
    }
    return value;
  };
  const paramNames = new Map<string, string[]>();
  /**
   * What `$name` is set to before `at` in the same function, last first, back
   * to the one that is sure to have run: one inside an `if` that is over by
   * then may not have.
   */
  const assignedBefore = (name: string, t: Text, at: number): { made: Array<{ value: string; at: number; append: boolean }>; settled: boolean } => {
    const from = Math.max(0, at - 20000);
    const scope = (i: number): string | undefined => enclosingFn(t.nodes, lineAt(t.src, i))?.id;
    const here = scope(at);
    const made: Array<{ value: string; at: number; append: boolean }> = [];
    const found = [...t.src.slice(from, at).matchAll(new RegExp(`\\$${name}\\s*(\\.?)=(?![=>])\\s*`, 'g'))];
    for (const m of found.reverse()) {
      const start = from + m.index!;
      if (scope(start) !== here || inParams(t.nodes, t.src, start)) break;
      made.push({ value: expressionAt(t.src, start + m[0].length), at: start, append: m[1] === '.' });
      if (!leavesBlock(t.src, start, at)) return { made, settled: true };
      if (made.length >= 12) break;
    }
    return { made, settled: false };
  };
  /** The names a hook written as `expr` can have, those that say too little left out. */
  const hookNamesOf = (expr: string, t: Text, at: number): string[] =>
    namesOf(expr, t, at).filter((n) => n !== '' && !/\s/.test(n) && (!n.includes(ANY) || saysEnough(n.replace(/\x01[^\x01]*\x01/g, 'current'))));
  const callbackOf = (expr: string, src: string, at: number, file: string, nodes: readonly Node[]): Callback | null => {
    let written = expr;
    let from = at;
    for (let depth = 0; depth < 3; depth++) {
      if (CLOSURE_RE.test(written)) {
        const inside = enclosingFn(nodes, lineAt(src, from)) ?? nodes.find((n) => n.kind === 'file');
        return inside ? { node: inside, closure: true } : null;
      }
      const variable = /^\$([A-Za-z_]\w*)$/.exec(written);
      if (!variable || variable[1] === 'this') break;
      const known = boundIn === (enclosingFn(nodes, lineAt(src, from))?.id ?? file) ? bound.get(variable[1]!) : undefined;
      if (known !== undefined) {
        const node = known.includes(ANY) ? null : namedCallbackOf(`'${known.replace(/\\/g, '\\\\')}'`, src, from, file, nodes);
        return node && { node };
      }
      const made = lastAssigned(variable[1]!, src, from, nodes);
      if (!made) return null;
      written = made.value;
      from = made.at;
    }
    const node = namedCallbackOf(written, src, from, file, nodes);
    return node && { node };
  };

  /** The hooks each callback runs on, by its node id. */
  const hooksOf = new Map<string, Set<string>>();
  const firings: Array<{ hook: string; firing: Firing; inTest: boolean }> = [];
  /** The hooks something other than a test fires by their whole name. */
  const firedByName = new Set<string>();
  let scanned = 0;
  interface Found { hooks: string[]; callback: Callback; file: string; line: number }
  let foundHere: Found[] = [];
  const isParam = (expr: string, t: Text, at: number): string | null => {
    const v = /^\$([A-Za-z_]\w*)$/.exec(expr)?.[1];
    if (!v || v === 'this' || (bound.has(v) && boundIn === (enclosingFn(t.nodes, lineAt(t.src, at))?.id ?? t.file))) return null;
    return !lastAssigned(v, t.src, at, t.nodes) && !walked(v, t, at, 0) && paramAt(v, t, at) ? v : null;
  };
  /**
   * A registration: the hook as the `add_action` writes it (`hook`), and its
   * callback where it can be read (`cb`). The two are the same place, unless a
   * function wraps `add_action` and takes the callback as a parameter: then the
   * callback is each caller's, and the hook is read as that call makes it.
   */
  const register = (hook: Written, cb: Written, inner: Frame | null, outer: Frame | null, depth: number): void => {
    const { text, at } = cb;
    const { src, nodes, file } = text;
    const line = lineAt(src, at);
    const written = cb.expr;
    const pair = /^(?:\[|array\s*\()\s*([^,]+),\s*(\$\w+)\s*,?\s*[\])]$/i.exec(written);
    const viaMethod = pair ? isParam(pair[2]!, text, at) : null;
    const via = isParam(written, text, at) ?? viaMethod;
    if (via && depth < 4) {
      const fn = paramAt(via, text, at)!.fn;
      const calls = callsTo(fn);
      if (calls.length <= 2000) for (const call of calls) {
        const args = argsFor(fn, call.args, call.text, call.at, null);
        const arg = args.get(via);
        if (!arg || call.each) continue;
        const into: Frame = { fn: fn.id, args, parent: null };
        if (outer) for (const a of outer.args.values()) a.frame = into;
        if (viaMethod) {
          const names = plainString(arg.expr);
          if (names) register(hook, { ...cb, expr: `[${pair![1]}, '${names}']` }, inner ?? into, into, 4);
        } else register(hook, arg, inner ?? into, into, depth + 1);
      }
      return;
    }
    const add = (): void => {
      const hooks = inFrame(inner, () => hookNamesOf(hook.expr, hook.text, hook.at));
      const callback = hooks.length ? inFrame(null, () => callbackOf(written, src, at, file, nodes)) : null;
      if (callback) foundHere.push({ hooks, callback, file, line });
    };
    // `foreach ( $hooks as $hook => $method ) add_action( $hook, [ $this, $method ] )`: item by item,
    // so each hook goes with its own method.
    const round = (): void => {
      const used = /\$([A-Za-z_]\w*)(?!\w|->|::)/g;
      for (const v of CLOSURE_RE.test(written) ? [] : written.matchAll(used)) {
        if (v[1] === 'this') continue;
        const walk = walked(v[1]!, text, at, lastAssigned(v[1]!, src, at, nodes)?.at ?? 0);
        const items = walk && itemsOf(walk.list, text, walk.at, 1);
        if (!walk || !items || items.length > MAX_VALUES) continue;
        const [value, key] = [walk.names[walk.names.length - 1]!, walk.names.length === 2 ? walk.names[0]! : null];
        for (const item of items) {
          const values = namesOf(item.value, item.text, item.at, 1);
          const keys = item.key === null ? [] : namesOf(item.key, item.text, item.at, 1);
          boundIn = enclosingFn(nodes, line)?.id ?? file;
          if (values.length === 1 && values[0] !== ANY) bound.set(value.slice(1), values[0]!);
          if (key && keys.length === 1 && keys[0] !== ANY) bound.set(key.slice(1), keys[0]!);
          if (bound.size) add();
          bound.clear();
        }
        return;
      }
      add();
    };
    // `[ $this, 'output' ]` runs the method of the class the object is: once for each class it can be.
    const cls = /^(?:\[|array\s*\()\s*&?\s*\$this\s*,|^\$this->/i.test(written) ? enclosingClass(nodes, line) : null;
    const kinds = cls && (cls.kind === 'class' || cls.kind === 'trait') ? below(cls) : [];
    if (kinds.length === 0 || kinds.length > MAX_VALUES) { round(); return; }
    // An abstract class is never what the object is.
    const isAbstract = cls!.kind === 'trait' || /\babstract\b[^{;]*$/.test(src.slice(0, src.indexOf('{', bodyOf(cls!).from)).slice(-300));
    for (const kind of isAbstract ? kinds : [cls!, ...kinds]) {
      runningAs = { cls: kind, line: lineOf(kind) };
      round();
      runningAs = null;
    }
  };

  /** Reads one call; false when it needs calls of a function not looked for yet. */
  const readSite = (site: Site_, last: boolean): boolean => {
    const { file, at, fn, args } = site;
    const text = textOf(file);
    const line = lineAt(text.src, at);
    deferred = false;
    foundHere = [];
    if (fn === 'add_action' || fn === 'add_filter') {
      const place = { at, text };
      register({ ...place, expr: args[0]! }, { ...place, expr: site.onObject ? `[${args[1]}, ${args[2]}]` : args[1]! }, null, null, 0);
      if (deferred && !last) return false;
      for (const f of foundHere) keep(f);
      return true;
    }
    const written = args[FIRE_HOOK_ARG[fn]!];
    const hooks = written ? hookNamesOf(written, text, at) : [];
    if (deferred && !last) return false;
    // A template fires its hooks outside any function.
    const source = enclosingFn(text.nodes, line) ?? text.nodes.find((n) => n.kind === 'file');
    if (source) for (const hook of hooks) firings.push({ hook, firing: { source, file, line }, inTest: isTestPath(file) });
    return true;
  };
  const keep = ({ hooks, callback, file, line }: Found): void => {
    const target = callback.node;
    for (const hook of hooks) {
      let of = registered.get(hook);
      if (!of) registered.set(hook, (of = new Map()));
      if (!of.has(target.id)) of.set(target.id, { target, file, line, closure: callback.closure });
      let runs = hooksOf.get(target.id);
      if (!runs) hooksOf.set(target.id, (runs = new Set()));
      runs.add(hook);
    }
  };
  /** The hooks a class lists in `get_subscribed_events()`, each with its method or methods. */
  const readSubscribed = (text: Text): void => {
    for (const own of text.nodes) {
      if (own.kind !== 'method' || !/^get_?subscribed_?events$/i.test(own.name)) continue;
      const cls = enclosingClass(text.nodes, own.startLine);
      if (!cls) continue;
      for (const w of writtenIn([own], 'return', /\breturn\b\s*(?!;)/g)) {
        for (const item of itemsOf(w.expr, w.text, w.at, 1) ?? []) {
          if (item.key === null) continue;
          const first = (expr: string): string[] => {
            const text_ = plainString(expr);
            if (text_ !== null) return [text_];
            const parts = itemsOf(expr, item.text, item.at, 2) ?? [];
            const head = parts[0] ? plainString(parts[0].value) : null;
            return head !== null ? [head] : parts.flatMap((p) => first(p.value));
          };
          const hooks = hookNamesOf(item.key, item.text, item.at);
          for (const name of hooks.length ? first(item.value) : []) {
            const node = methodOf(cls, name);
            if (node) keep({ hooks, callback: { node }, file: text.file, line: own.startLine });
          }
        }
      }
    }
  };

  interface Site_ { file: string; at: number; fn: string; onObject: boolean; args: string[] }
  let later: Site_[] = [];
  for (const file of ctx.getAllFiles()) {
    if ((++scanned & 15) === 0) await onYield();
    if (!PHP_FILE.test(file)) continue;
    const content = ctx.readFile(file);
    if (!content || !hasWordPressHookPattern(file, content)) continue;
    const text = textOf(file);
    for (const m of text.src.matchAll(CALL_RE)) {
      const args = readArgs(text.src, m.index! + m[0].length);
      const adds = /^add/.test(m[2]!);
      const site: Site_ = { file, at: m.index!, fn: adds ? 'add_action' : m[2]!, onObject: !!m[1], args: args ?? [] };
      // `$loader->add_action( 'x', $object, 'method' )`, `Hooks::addAction( 'x', Foo::class, 'method' )`: a plugin's own list of hooks.
      if (!args || (adds && args.length < 2) || (site.onObject && !adds) || (!m[1] && /^add[AF]/.test(m[2]!))) continue;
      // `Hooks::addAction( 'x', [ $this, 'boot' ] )` is as `add_action`; it takes no third argument that names a method.
      if (site.onObject && (args.length < 3 || plainString(args[2]!) === null)) {
        // A bare name says too little there: whose `add_action` it is isn't known.
        if (plainString(args[1]!) !== null) continue;
        site.onObject = false;
      }
      if (!readSite(site, false)) later.push(site);
    }
    if (SUBSCRIBED_RE.test(content)) readSubscribed(text);
  }
  // Sites inside a function that is given the hook or the callback: they need
  // that function's calls, from any file. A caller may be given it in turn.
  for (let turn = 0; later.length > 0 && turn < 4; turn++) {
    const names = [...wanted].filter((n) => !globalCalls.has(n));
    for (const n of names) globalCalls.set(n, []);
    wanted.clear();
    if (names.length > 0) {
      const calls = new RegExp(`(?<![\\w$>:])(?<!\\bfunction\\s{1,8}&?)(?:\\\\?(?:\\w+\\\\)*)(${names.join('|')})\\s*\\(`, 'g');
      for (const file of ctx.getAllFiles()) {
        if ((++scanned & 15) === 0) await onYield();
        if (!PHP_FILE.test(file) || isTestPath(file)) continue;
        const content = ctx.readFile(file);
        calls.lastIndex = 0;
        if (!content || !calls.test(content)) continue;
        const { src } = textOf(file);
        calls.lastIndex = 0; // matchAll goes on from where test() stopped
        for (const m of src.matchAll(calls)) {
          const inside = bracketBody(src, m.index! + m[0].length);
          if (inside !== null) globalCalls.get(m[1]!)!.push({ file, at: m.index!, args: splitTop(inside, ',') });
        }
      }
    }
    const again = later;
    later = [];
    for (const site of again) {
      if ((++scanned & 15) === 0) await onYield();
      if (!readSite(site, turn === 3)) later.push(site);
    }
  }
  // `current_filter() . '_done'`: once for each hook that runs the function it is in.
  for (const { hook, firing, inTest } of firings) {
    let names = [hook];
    const current = /\x01([^\x01]*)\x01/.exec(hook);
    if (current) names = [...(hooksOf.get(current[1]!) ?? [ANY])].map((n) => hook.replaceAll(current[0], n).replace(/\0+/g, ANY));
    for (const name of names) {
      if (name === ANY || name.includes(CURRENT)) continue;
      if (!name.includes(ANY) && !inTest) firedByName.add(name);
      let of = fired.get(name);
      if (!of) fired.set(name, (of = new Map()));
      if (!of.has(firing.source.id)) of.set(firing.source.id, firing);
    }
  }
  await onYield();

  const edges: Edge[] = [];
  const linked = new Set<string>();
  const link = (source: Node, target: Node, line: number, metadata: Record<string, unknown>): void => {
    const key = `${source.id}>${target.id}`;
    if (source.id === target.id || linked.has(key)) return;
    linked.add(key);
    edges.push({
      source: source.id, target: target.id, kind: 'calls', line, provenance: 'heuristic',
      metadata: { synthesizedBy: 'wordpress-hook', ...metadata },
    });
  };
  const join = (name: string, firings: Map<string, Firing>, callbacks: Map<string, Registration>, dynamic: boolean): void => {
    if (firings.size * callbacks.size > MAX_PAIRS_PER_HOOK) return;
    for (const { source, line } of firings.values()) {
      for (const { target, closure, file: at, line: atLine } of callbacks.values()) {
        link(source, target, line, {
          event: name.replaceAll(ANY, '*'), registeredAt: `${at}:${atLine}`,
          ...(closure ? { closure } : {}), ...(dynamic ? { dynamic } : {}),
        });
      }
    }
  };
  for (const [hook, firings] of fired) {
    const callbacks = registered.get(hook);
    if (callbacks) join(hook, firings, callbacks, hook.includes(ANY));
  }
  // A hook nobody fires by its whole name is fired by a partly known one: the
  // most specific that fits. (A hook somebody does fire by name is not claimed
  // by a pattern: on WooCommerce that was wrong about as often as right.)
  const patterns = [...fired.keys()].filter((n) => n.includes(ANY)).map((name) => ({ name, fits: patternOf(name), known: name.replaceAll(ANY, '').length }));
  for (const [hook, callbacks] of registered) {
    if (firedByName.has(hook) || (hook.includes(ANY) && fired.has(hook))) continue;
    if ((++scanned & 15) === 0) await onYield();
    // A name partly known here too fits a wider one: `settings_email_*` is fired by `settings_*`.
    const some = hook.replaceAll(ANY, 'x');
    const fitting = patterns.filter((p) => p.fits.test(some));
    const most = Math.max(0, ...fitting.map((p) => p.known));
    for (const p of fitting) if (p.known === most) join(hook, fired.get(p.name)!, callbacks, true);
  }

  // Who put a callback on its hook. The hook may be one of WordPress's own, and
  // then no code here fires it: without this the callback looks unused.
  for (const [hook, callbacks] of registered) {
    if ((++scanned & 15) === 0) await onYield();
    for (const { target, closure, file, line } of callbacks.values()) {
      if (closure) continue;
      const nodes = ctx.getNodesInFile(file);
      const by = enclosingFn(nodes, line) ?? nodes.find((n) => n.kind === 'file');
      if (!by || by.id === target.id || linked.has(`${by.id}>${target.id}`)) continue;
      linked.add(`${by.id}>${target.id}`);
      edges.push({
        source: by.id, target: target.id, kind: 'references', line, provenance: 'heuristic',
        metadata: { synthesizedBy: 'wordpress-registration', event: hook.replaceAll(ANY, '*'), registeredAt: `${file}:${line}` },
      });
    }
  }

  // What a running site did.
  const nodeAt = (at: RecordedEnd): { node: Node; line: number } | null => {
    const nodes = ctx.getNodesInFile(at.file);
    if (nodes.length === 0) return null;
    if (at.fn) {
      const name = at.fn.slice(Math.max(at.fn.lastIndexOf('\\'), at.fn.lastIndexOf(':')) + 1).toLowerCase();
      const kind = at.fn.includes('::') ? 'method' : 'function';
      const found = nodes.filter((n) => n.kind === kind && n.name.toLowerCase() === name);
      // By name, so an edit above it doesn't lose it; by line between two of one name.
      found.sort((a, b) => Math.abs(a.startLine - at.line) - Math.abs(b.startLine - at.line));
      return found[0] ? { node: found[0], line: at.line } : null;
    }
    // A closure, or code outside any function: the line, if it still reads as it did.
    const lines = (ctx.readFile(at.file) ?? '').split('\n').map((l) => l.trim());
    let line = at.line;
    if (at.text && lines[line - 1] !== at.text) {
      const first = lines.indexOf(at.text);
      if (first < 0 || lines.indexOf(at.text, first + 1) >= 0) return null;
      line = first + 1;
    }
    const node = enclosingFn(nodes, line) ?? nodes.find((n) => n.kind === 'file');
    return node ? { node, line } : null;
  };
  for (const row of (ctx.readFile(WORDPRESS_HOOK_RECORDING) ?? '').split('\n')) {
    if ((++scanned & 63) === 0) await onYield();
    let seen: { hook?: unknown; from?: unknown; to?: unknown };
    try { seen = JSON.parse(row) as typeof seen; } catch { continue; }
    if (!seen || typeof seen.hook !== 'string' || !isRecordedEnd(seen.from) || !isRecordedEnd(seen.to)) continue;
    const source = nodeAt(seen.from);
    const target = nodeAt(seen.to);
    if (!source || !target) continue;
    link(source.node, target.node, source.line, { event: seen.hook, observed: true, ...(seen.to.fn ? {} : { closure: true }) });
  }
  return edges;
}

/** One end of a recorded call: where it is, the function it is (`Ns\\Cls::method`), or the text of its line when it has none. */
interface RecordedEnd { file: string; line: number; fn?: string; text?: string }
function isRecordedEnd(v: unknown): v is RecordedEnd {
  const e = v as RecordedEnd | null;
  return !!e && typeof e.file === 'string' && typeof e.line === 'number'
    && (e.fn === undefined || typeof e.fn === 'string') && (e.text === undefined || typeof e.text === 'string');
}
