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
 *  - The text. A hook's name is read from strings, class constants, properties
 *    with a string default and what is joined of them; a part only known when
 *    the code runs (`"save_{$type}"`) links to a name with the
 *    same known parts only, and the edge is marked `dynamic`. A callback counts when its function or class can be told
 *    from the registration. A closure has no node of its own: the edge goes to
 *    the function it is written in, marked `closure`.
 *  - A recording (`.codegraph-wp-hooks.jsonl` in the project root), written by
 *    the mu-plugin in scripts/wordpress/ on a development site: which code
 *    fired a hook and what WordPress then ran. Those edges are `observed`.
 *
 * What can't be told links nothing. A core hook (`init`) links only when
 * WordPress itself is indexed: there is no firing code otherwise.
 */
import type { Edge, Node } from '../types';
import type { ResolutionContext } from './types';
import type { MaybeYield } from './cooperative-yield';
import { stripCommentsForRegex } from './strip-comments';
import { nodesAroundLineIn } from './nodes-around';
import { enclosingFn, lineAt } from './synth-utils';

const PHP_FILE = /\.(?:php|inc|phtml)$/i;
/** Not a method, a static call, a variable or a declaration of the same name. */
const CALL_RE =
  /(?:(->)|(?<![\w$>:])(?<!\bfunction\s{1,8}&?)\\?)(add_action|add_filter|do_action|apply_filters|do_action_ref_array|apply_filters_ref_array|do_action_deprecated|apply_filters_deprecated|wp_schedule_event|wp_schedule_single_event)\s*\(/g;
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
const CLOSURE_RE = /^(?:static\s+)?(?:function\b|fn\b)/;
/** The recording of a running site's hooks, one JSON object per line. */
export const WORDPRESS_HOOK_RECORDING = '.codegraph-wp-hooks.jsonl';
/** Arguments are read no further than this from their call. */
const MAX_ARGS_LENGTH = 4000;

/** Whether an edit to this file can change what the pass finds (for sync). */
export function hasWordPressHookPattern(filePath: string, content: string): boolean {
  return PHP_FILE.test(filePath) && /\b(?:add_action|add_filter|do_action|apply_filters|wp_schedule_)\w*\s*\(/.test(content);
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
  const m = /^(?:'((?:[^'\\]|\\\\)*)'|"((?:[^"\\$]|\\\\)*)")$/.exec(expr);
  return m ? (m[1] ?? m[2] ?? '').replace(/\\\\/g, '\\') : null;
}

const simpleName = (s: string): string => s.slice(s.lastIndexOf('\\') + 1);

/** The parts of `a . b . c`, split outside strings and brackets. */
function joinedParts(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i]!;
    if (c === "'" || c === '"') {
      for (i++; i < expr.length && expr[i] !== c; i++) if (expr[i] === '\\') i++;
    } else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === '.' && depth === 0) { parts.push(expr.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(expr.slice(start).trim());
  return parts;
}

/** Whether a partly known name spells enough to link by. */
const saysEnough = (name: string): boolean => name.replace(/[^A-Za-z]/g, '').length >= MIN_PATTERN_LETTERS;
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

  /** The one class of this name; with several, the one in `file`, else the one whose namespace is written. */
  const classNamed = (written: string, file: string): Node | null => {
    const found = ctx.getNodesByName(simpleName(written)).filter((n) => n.language === 'php' && CLASS_KINDS.has(n.kind));
    if (found.length <= 1) return found[0] ?? null;
    const here = found.filter((n) => n.filePath === file);
    if (here.length === 1) return here[0]!;
    const full = written.replace(/^\\/, '').replace(/\\/g, '::');
    const exact = found.filter((n) => n.qualifiedName.replace(/\\/g, '::') === full);
    return exact.length === 1 ? exact[0]! : null;
  };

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
        for (const name of ctx.getSupertypes?.(c.name, 'php') ?? []) {
          const up = classNamed(name, c.filePath);
          if (up && !seen.has(up.id)) { seen.add(up.id); above.push(up); }
        }
      }
      level = above;
    }
    return null;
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

  const classText = (cls: Node | null, src: string): string =>
    cls ? src.split('\n').slice(cls.startLine - 1, cls.endLine ?? cls.startLine).join('\n') : '';

  /** The last `$name = value;` above `at` in the same function (or both outside one). */
  const lastAssigned = (name: string, src: string, at: number, nodes: readonly Node[]): { value: string; at: number } | null => {
    const from = Math.max(0, at - 20000);
    const made = [...src.slice(from, at).matchAll(new RegExp(`\\$${name}\\s*=(?![=>])\\s*([^;]*)`, 'g'))].pop();
    if (!made) return null;
    const madeAt = from + made.index!;
    const scope = (i: number): string | undefined => enclosingFn(nodes, lineAt(src, i))?.id;
    return scope(madeAt) === scope(at) ? { value: made[1]!.trim(), at: madeAt } : null;
  };

  /** The class an expression in class position is of: `$this`, `self::class`, `Foo::class`, `'Foo'`, `new Foo()`, `$obj`. */
  const classOf = (expr: string, src: string, at: number, file: string, nodes: readonly Node[]): Node | null => {
    if (/^(?:&\s*)?\$this$|^(?:self|static)::class$|^__CLASS__$|^(?:get_class\(\s*\$this\s*\)|get_called_class\(\s*\))$/.test(expr)) {
      return enclosingClass(nodes, lineAt(src, at));
    }
    const named = /^(\\?[A-Za-z_][\w\\]*)::class$/.exec(expr) ?? /^\(?\s*new\s+(\\?[A-Za-z_][\w\\]*)/.exec(expr);
    if (named) return classNamed(named[1]!, file);
    // `Foo::instance()`, `container()->get( Foo::class )`
    const made1 = /^(\\?[A-Za-z_][\w\\]*)::(?:get_?)?instance\(\s*\)$/i.exec(expr) ?? /->get\(\s*(\\?[A-Za-z_][\w\\]*)::class\s*\)$/.exec(expr);
    if (made1) return /^(?:self|static)$/.test(made1[1]!) ? enclosingClass(nodes, lineAt(src, at)) : classNamed(made1[1]!, file);
    const property = /^\$this->([A-Za-z_]\w*)$/.exec(expr);
    if (property) {
      const body = classText(enclosingClass(nodes, lineAt(src, at)), src);
      const type = new RegExp(`\\b(?:public|protected|private|readonly)\\s+\\??(\\\\?[A-Z][\\w\\\\]*)\\s+\\$${property[1]}\\b`).exec(body)
        ?? new RegExp(`\\$this->${property[1]}\\s*=\\s*new\\s+(\\\\?[A-Za-z_][\\w\\\\]*)`).exec(body);
      return type ? classNamed(type[1]!, file) : null;
    }
    const text = plainString(expr);
    if (text !== null) return /^\\?[A-Za-z_][\w\\]*$/.test(text) ? classNamed(text, file) : null;
    const variable = /^(?:&\s*)?\$([A-Za-z_]\w*)$/.exec(expr);
    if (!variable) return null;
    const made = lastAssigned(variable[1]!, src, at, nodes);
    const cls = made && /^new\s+(\\?[A-Za-z_][\w\\]*)/.exec(made.value);
    return cls ? classNamed(cls[1]!, file) : null;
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
    const method = pair?.length === 2 ? plainString(pair[1]!) : null;
    if (!method || !/^\w+$/.test(method)) return null;
    const cls = classOf(pair![0]!, src, at, file, nodes);
    return cls && methodOf(cls, method);
  };

  /** The string a class constant holds, read from the class's own text. */
  const constants = new Map<string, string | null>();
  const constantOf = (cls: Node, name: string): string | null => {
    const key = `${cls.id}#${name}`;
    let value = constants.get(key);
    if (value === undefined) {
      const body = (ctx.readFile(cls.filePath) ?? '').split('\n').slice(cls.startLine - 1, cls.endLine ?? cls.startLine).join('\n');
      const m = new RegExp(`\\bconst\\s+(?:string\\s+)?${name}\\s*=\\s*('[^']*'|"[^"]*")\\s*;`).exec(stripCommentsForRegex(body, 'php'));
      value = m ? plainString(m[1]!) : null;
      constants.set(key, value);
    }
    return value;
  };
  /** A hook's name, with ANY for each part only known when the code runs; null when nothing of it is known. */
  const hookNameOf = (expr: string, src: string, at: number, file: string, nodes: readonly Node[], depth = 0): string | null => {
    let name = '';
    for (const part of joinedParts(expr)) {
      const text = plainString(part);
      if (text !== null) { name += text; continue; }
      if (/^"[\s\S]*"$/.test(part)) {
        name += part.slice(1, -1).replace(/\{\$[^}]*\}|\$\{[^}]*\}|\$\w+(?:->\w+|\[[^\]]*\])?/g, ANY);
        continue;
      }
      let known: string | null = part === '__FUNCTION__' ? enclosingFn(nodes, lineAt(src, at))?.name ?? null : null;
      const constant = /^(self|static|\\?[A-Za-z_][\w\\]*)::([A-Za-z_]\w*)$/.exec(part);
      const property = /^(?:\$this->|(?:self|static)::\$)([A-Za-z_]\w*)$/.exec(part);
      const variable = /^\$([A-Za-z_]\w*)$/.exec(part);
      if (constant && constant[2] !== 'class') {
        const cls = classOf(`${constant[1]}::class`, src, at, file, nodes);
        known = cls && constantOf(cls, constant[2]!);
      } else if (property) {
        // Its default, when nothing in the class sets it again.
        const body = classText(enclosingClass(nodes, lineAt(src, at)), src);
        const set = new RegExp(`(?:->|::\\$)${property[1]}\\s*=(?!=)`).test(body);
        const m = set ? null : new RegExp(`\\b(?:public|protected|private|static|var|string)\\s+\\$${property[1]}\\s*=\\s*('[^']*'|"[^"]*")\\s*;`).exec(body);
        known = m ? plainString(m[1]!) : null;
      } else if (variable && depth < 2) {
        const made = lastAssigned(variable[1]!, src, at, nodes);
        known = made && hookNameOf(made.value, src, made.at, file, nodes, depth + 1);
      }
      name += known ?? ANY;
    }
    name = name.replace(/\0+/g, ANY);
    return name === '' || name === ANY || (name.includes(ANY) && !saysEnough(name)) ? null : name;
  };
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
      const made = lastAssigned(variable[1]!, src, from, nodes);
      if (!made) return null;
      written = made.value;
      from = made.at;
    }
    const node = namedCallbackOf(written, src, from, file, nodes);
    return node && { node };
  };

  let scanned = 0;
  for (const file of ctx.getAllFiles()) {
    if ((++scanned & 15) === 0) await onYield();
    if (!PHP_FILE.test(file)) continue;
    const content = ctx.readFile(file);
    if (!content || !hasWordPressHookPattern(file, content)) continue;
    const src = stripCommentsForRegex(content, 'php');
    const nodes = ctx.getNodesInFile(file);
    const fileNode = nodes.find((n) => n.kind === 'file');
    for (const m of src.matchAll(CALL_RE)) {
      const at = m.index!;
      const args = readArgs(src, at + m[0].length);
      if (!args) continue;
      const fn = m[2]!;
      const line = lineAt(src, at);
      if (fn === 'add_action' || fn === 'add_filter') {
        if (args.length < 2) continue;
        // `$loader->add_action( 'x', $object, 'method' )`: the plugin boilerplate's own list of hooks.
        if (m[1] && (args.length < 3 || plainString(args[2]!) === null)) continue;
        const hook = hookNameOf(args[0]!, src, at, file, nodes);
        const callback = hook ? callbackOf(m[1] ? `[${args[1]}, ${args[2]}]` : args[1]!, src, at, file, nodes) : null;
        if (!hook || !callback) continue;
        const target = callback.node;
        let of = registered.get(hook);
        if (!of) registered.set(hook, (of = new Map()));
        if (!of.has(target.id)) of.set(target.id, { target, file, line, closure: callback.closure });
      } else if (!m[1]) {
        const written = args[FIRE_HOOK_ARG[fn]!];
        const hook = written ? hookNameOf(written, src, at, file, nodes) : null;
        // A template fires its hooks outside any function.
        const source = enclosingFn(nodes, line) ?? fileNode;
        if (!hook || !source) continue;
        let of = fired.get(hook);
        if (!of) fired.set(hook, (of = new Map()));
        if (!of.has(source.id)) of.set(source.id, { source, file, line });
      }
    }
  }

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
  // Only names both sides spell the same, unknown parts included: a name that
  // merely fits a pattern was wrong about as often as right on WooCommerce.
  for (const [hook, firings] of fired) {
    const callbacks = registered.get(hook);
    if (callbacks) join(hook, firings, callbacks, hook.includes(ANY));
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
