// The expression whitelist. Operaton evaluates JUEL in conditions, input/output mappings, timers,
// candidate groups and more, and JUEL can call methods and walk getters (`x.class.classLoader`), so a
// model-written expression is code. This accepts a small, side-effect-free subset and rejects the rest:
//
//   literals        'x'  "x"  12  1.5  true  false  null
//   variables       outcome  intake.lane            (no `[...]`, no `class` segment, no engine objects)
//   operators       == != < <= > >= eq ne lt le gt ge  && || and or  ! not empty  + -  ?:  ( )
//   one call        execution.getVariable('name')   (reading a variable that may be unset)
//
// Nothing else: no other method or function calls (`ns:fn()`), no `#{}` beyond the same subset, no
// assignment, no lambdas.

export type ExpressionResult = { ok: true } | { ok: false; reason: string };

// Engine objects JUEL resolves before variables. Reading them hands out the engine's services.
const RESERVED_ROOTS = new Set([
  'execution', 'task', 'externalTask', 'variableScope', 'processEngine', 'processEngineServices',
  'connectors', 'S', 'XML', 'JSON', 'authenticatedUserId', 'dateTime', 'currentUser', 'currentUserGroups',
]);
const KEYWORDS = new Set([
  'true', 'false', 'null', 'empty', 'not', 'and', 'or', 'eq', 'ne', 'lt', 'le', 'gt', 'ge', 'div', 'mod', 'instanceof',
]);
const FORBIDDEN_SEGMENTS = new Set(['class', 'getClass', 'classLoader', 'declaringClass', 'module', 'runtime']);

type Tok = { k: 'num' | 'str' | 'id' | 'op'; v: string };

function tokenize(src: string): Tok[] | string {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9]/.test(c)) {
      const m = /^[0-9]+(\.[0-9]+)?/.exec(src.slice(i))!;
      out.push({ k: 'num', v: m[0] });
      i += m[0].length;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1, s = '';
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\\') { s += src[j + 1] ?? ''; j += 2; continue; }
        s += src[j++];
      }
      if (j >= src.length) return 'unterminated string';
      out.push({ k: 'str', v: s });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!;
      out.push({ k: 'id', v: m[0] });
      i += m[0].length;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||'].includes(two)) { out.push({ k: 'op', v: two }); i += 2; continue; }
    if ('<>!+-?:().'.includes(c)) { out.push({ k: 'op', v: c }); i++; continue; }
    return `character '${c}' is not allowed`;
  }
  return out;
}

class Parser {
  private i = 0;
  constructor(private readonly t: Tok[]) {}
  private peek(): Tok | undefined { return this.t[this.i]; }
  private isOp(v: string): boolean { const p = this.peek(); return !!p && p.k === 'op' && p.v === v; }
  private isWord(...vs: string[]): boolean { const p = this.peek(); return !!p && p.k === 'id' && vs.includes(p.v); }
  private expect(v: string): void {
    if (!this.isOp(v)) throw new Error(`expected '${v}'`);
    this.i++;
  }
  parse(): void {
    this.ternary();
    if (this.i !== this.t.length) throw new Error(`unexpected '${this.t[this.i].v}'`);
  }
  private ternary(): void {
    this.binary(0);
    if (this.isOp('?')) { this.i++; this.ternary(); this.expect(':'); this.ternary(); }
  }
  // Precedence levels, loosest first.
  private static readonly LEVELS: { ops: string[]; words: string[] }[] = [
    { ops: ['||'], words: ['or'] },
    { ops: ['&&'], words: ['and'] },
    { ops: ['==', '!='], words: ['eq', 'ne'] },
    { ops: ['<', '>', '<=', '>='], words: ['lt', 'gt', 'le', 'ge'] },
    { ops: ['+', '-'], words: [] },
  ];
  private binary(level: number): void {
    if (level === Parser.LEVELS.length) { this.unary(); return; }
    const { ops, words } = Parser.LEVELS[level];
    this.binary(level + 1);
    while (ops.some((o) => this.isOp(o)) || (words.length > 0 && this.isWord(...words))) {
      this.i++;
      this.binary(level + 1);
    }
  }
  private unary(): void {
    if (this.isOp('!') || this.isOp('-') || this.isWord('not', 'empty')) { this.i++; this.unary(); return; }
    this.primary();
  }
  private primary(): void {
    const p = this.peek();
    if (!p) throw new Error('unexpected end');
    if (p.k === 'num' || p.k === 'str') { this.i++; return; }
    if (p.k === 'op' && p.v === '(') { this.i++; this.ternary(); this.expect(')'); return; }
    if (p.k !== 'id') throw new Error(`unexpected '${p.v}'`);
    if (['true', 'false', 'null'].includes(p.v)) { this.i++; return; }
    if (KEYWORDS.has(p.v)) throw new Error(`'${p.v}' is not allowed here`);
    // The one call: execution.getVariable('<literal>').
    if (p.v === 'execution') {
      const [dot, name, open, arg, close] = this.t.slice(this.i + 1, this.i + 6);
      if (dot?.v === '.' && name?.k === 'id' && name.v === 'getVariable' && open?.v === '(' && arg?.k === 'str' && close?.v === ')') {
        this.i += 6;
        if (this.isOp('.') || this.isOp('(')) throw new Error('nothing may follow execution.getVariable(...)');
        return;
      }
      throw new Error("'execution' is only allowed as execution.getVariable('name')");
    }
    if (RESERVED_ROOTS.has(p.v)) throw new Error(`'${p.v}' is an engine object`);
    this.i++;
    while (this.isOp('.')) {
      this.i++;
      const seg = this.peek();
      if (!seg || seg.k !== 'id') throw new Error("expected a name after '.'");
      if (FORBIDDEN_SEGMENTS.has(seg.v)) throw new Error(`'.${seg.v}' is not allowed`);
      this.i++;
    }
    if (this.isOp('(')) throw new Error('method and function calls are not allowed');
  }
}

/** Checks the inside of one `${...}` (without the delimiters). */
export function checkExpressionBody(body: string): ExpressionResult {
  const toks = tokenize(body);
  if (typeof toks === 'string') return { ok: false, reason: toks };
  if (toks.length === 0) return { ok: false, reason: 'empty expression' };
  try {
    new Parser(toks).parse();
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

/**
 * Finds every `${...}` and `#{...}` in a string and checks each. Text outside them is literal (JUEL's
 * composite expressions, e.g. `sha:${headSha}`). Returns the first failure, or ok.
 */
export function checkExpressionsIn(text: string): ExpressionResult & { found: number; literal: boolean } {
  let found = 0, literal = false;
  for (let i = 0; i < text.length; i++) {
    if ((text[i] !== '$' && text[i] !== '#') || text[i + 1] !== '{') {
      if (!/\s/.test(text[i])) literal = true;
      continue;
    }
    // The body ends at the first '}' outside a string literal.
    let j = i + 2, quote = '';
    for (; j < text.length; j++) {
      const c = text[j];
      if (quote) { if (c === '\\') j++; else if (c === quote) quote = ''; continue; }
      if (c === "'" || c === '"') quote = c;
      else if (c === '}') break;
    }
    if (j >= text.length) return { ok: false, reason: `unclosed ${text[i]}{`, found: found + 1, literal };
    found++;
    const r = checkExpressionBody(text.slice(i + 2, j));
    if (!r.ok) return { ...r, found, literal };
    i = j;
  }
  return { ok: true, found, literal };
}

/** True when the whole string is one expression, e.g. `${batchStartsAt}`. */
export function isSingleExpression(text: string): boolean {
  const r = checkExpressionsIn(text);
  return r.found === 1 && !r.literal;
}

/** `${outcome == 'x'}` → 'x', for the agent outcome gateway rule. */
export function outcomeTest(text: string | undefined): string | undefined {
  return /^\$\{\s*outcome\s*==\s*'([a-z][a-z0-9_]*)'\s*\}$/.exec(text?.trim() ?? '')?.[1];
}
