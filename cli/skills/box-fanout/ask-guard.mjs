#!/usr/bin/env node
// ask-guard: a Claude Code PreToolUse hook for the box-fanout skill. It blocks a Bash command that
// would send a `termag ask` prompt the person can't read in the confirm: a prompt of `-` (stdin), a
// redirect or pipe into the command, command substitution or a variable in its words, a disguised
// command name, or a run through another shell, wrapper or interpreter. The skill already says to send
// every prompt inline, as pr-watch.mjs --quote prints it; this makes that a rule the lead can't skip,
// however it was steered. Install it in ~/.claude/settings.json (README.md, "The ask guard").
//
// It reads the hook's JSON on stdin and exits 2 with the reason on stderr to block, 0 to allow.
// It splits the line into simple commands and words the way the shell does (quotes, backslashes,
// $( ), backticks, operators). Then, for any line that mentions termag, it allows only an allowlist
// of forms (below check()) and refuses everything else, rather than chasing every way to disguise a
// command: an argument that only names a repository (`box/termag`, `--repo example-org/termag`) is
// fine, a wrapper, shell, interpreter, keyword, assignment or substitution near termag is not.
// It's a backstop: a command name built at run time from text that never says termag can't be seen
// by any parse, but such a line isn't pre-approved, so the person's confirm shows it.

import { readFileSync } from 'node:fs';
import { HIDDEN } from './hidden.mjs';

// Split `src` into simple commands, each { words: [{ text, plain, expands, subs }], stdinFed }.
// `text` is the word after quote removal; `plain` is true when no part of it was quoted or escaped;
// `expands` when it holds $( ), backticks or a variable outside single quotes; `subs` the source of
// each $( ) or backtick inside it, for a nested check. `stdinFed` is true when the command reads a
// redirect (<, <<, <<<, <( )) or is fed by a pipe. An unbalanced line is reported as `broken`.
function lex(src) {
  const commands = [];
  let cmd = { words: [], redirects: [], stdinFed: false };
  // The word after a redirect operator is its file, not an argument of the command.
  let redirTarget = false;
  let word = null;
  let broken = false;
  let grouped = false;
  const startWord = () => { word ??= { text: '', plain: true, expands: false, subs: [] }; };
  const endWord = () => {
    if (word && (word.text || !word.plain || word.expands)) { (redirTarget ? cmd.redirects : cmd.words).push(word); redirTarget = false; }
    word = null;
  };
  const endCmd = (pipedNext) => {
    endWord();
    // A command with only redirects (`> "$(…)"`) is still a command: its substitutions run.
    if (cmd.words.length || cmd.redirects.length || cmd.stdinFed) commands.push(cmd);
    cmd = { words: [], redirects: [], stdinFed: pipedNext };
    redirTarget = false;
  };
  // Read a $( … ) or ( … ) body from i (just past the open paren); returns [body, index past close].
  const readParen = (i) => {
    let depth = 1, j = i, q = null;
    for (; j < src.length; j++) {
      const c = src[j];
      if (q) { if (c === q) q = null; else if (c === '\\' && q === '"') j++; continue; }
      if (c === "'" || c === '"') { q = c; continue; }
      if (c === '\\') { j++; continue; }
      if (c === '(') depth++;
      if (c === ')' && --depth === 0) return [src.slice(i, j), j + 1];
    }
    broken = true;
    return [src.slice(i), src.length];
  };
  const readBacktick = (i) => {
    const j = src.indexOf('`', i);
    if (j === -1) { broken = true; return [src.slice(i), src.length]; }
    return [src.slice(i, j), j + 1];
  };
  // Read a $'…' body from i (just past the quote): returns [decoded text, index past the closing quote].
  const readAnsi = (i) => {
    let out = '';
    for (let j = i; j < src.length; j++) {
      const c = src[j];
      if (c === "'") return [out, j + 1];
      if (c !== '\\') { out += c; continue; }
      const n = src[++j] ?? '';
      const simple = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
      if (n in simple) { out += simple[n]; continue; }
      let m;
      if ((m = /^[0-7]{1,3}/.exec(src.slice(j)))) { out += String.fromCharCode(parseInt(m[0], 8)); j += m[0].length - 1; continue; }
      if (n === 'x' && (m = /^[0-9a-fA-F]{1,2}/.exec(src.slice(j + 1)))) { out += String.fromCharCode(parseInt(m[0], 16)); j += m[0].length; continue; }
      // As bash: \u takes 1 to 4 hex digits, \U 1 to 8.
      if ((n === 'u' || n === 'U') && (m = (n === 'u' ? /^[0-9a-fA-F]{1,4}/ : /^[0-9a-fA-F]{1,8}/).exec(src.slice(j + 1)))) { out += String.fromCodePoint(Math.min(parseInt(m[0], 16), 0x10ffff)); j += m[0].length; continue; }
      if (n === 'c' && src[j + 1]) { out += String.fromCharCode(src[j + 1].charCodeAt(0) & 31); j++; continue; }
      out += '\\' + n;
    }
    broken = true;
    return [out, src.length];
  };
  // After `>&` or `<&`: a whole word that is a descriptor number, a number moved (`3-`) or `-` copies or
  // closes a descriptor and is consumed. Any other word (`--`, `1-2`, a path) is a file, as bash runs it,
  // and is left for the word lexer as the redirect's target.
  let i = 0;
  const dupDescriptor = () => {
    const tok = /^[^\s;&|<>()'"\\$`]*/.exec(src.slice(i))[0];
    const next = src[i + tok.length];
    if (/^(\d+-?|-)$/.test(tok) && (next === undefined || /[\s;&|<>()]/.test(next))) { i += tok.length; return true; }
    return false;
  };
  const subWord = (body) => ({ text: body, plain: false, expands: true, subs: [body] });
  for (i = 0; i < src.length;) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t') { endWord(); i++; continue; }
    if (ch === '\n' || ch === ';') { endCmd(false); i++; continue; }
    // `&>` and `&>>` redirect stdout and stderr; they don't end the command.
    if (ch === '&' && src[i + 1] === '>') { endWord(); i += src[i + 2] === '>' ? 3 : 2; redirTarget = true; continue; }
    if (ch === '&') { endCmd(false); i += src[i + 1] === '&' ? 2 : 1; continue; }
    // `|&` pipes stdout and stderr into the next command, like `|`.
    if (ch === '|') { const or = src[i + 1] === '|'; endCmd(!or); i += or || src[i + 1] === '&' ? 2 : 1; continue; }
    // A subshell or group can carry a pipe or redirect past the command it encloses: note it, and
    // check() refuses it near termag.
    if (ch === '(' || ch === ')') { grouped = true; endCmd(false); i++; continue; }
    // A file descriptor number written right before a redirect (`2>&1`, `0<f`) belongs to the redirect.
    if ((ch === '<' || ch === '>') && word?.plain && /^\d+$/.test(word.text)) word = null;
    if (ch === '<') {
      endWord();
      if (src[i + 1] === '(') {
        // A process substitution is its own word; whatever follows its `)`, a `&` included, is lexed fresh.
        const [body, k] = readParen(i + 2); cmd.words.push(subWord(body)); i = k;
      } else {
        i += src.startsWith('<<<', i) ? 3 : src[i + 1] === '<' ? 2 : 1;
        if (src[i] === '&') { i++; if (!dupDescriptor()) redirTarget = true; } else redirTarget = true;
      }
      cmd.stdinFed = true;
      continue;
    }
    if (ch === '>') {
      endWord();
      i += src[i + 1] === '>' ? 2 : 1;
      // `>&2`, `>&-`: duplicating or closing a descriptor, not a separator. Any other word after `>&`
      // (`>&/tmp/out`, `>& /dev/tcp/…`) is a file, as with `&>`.
      if (src[i] === '&') {
        i++;
        if (!dupDescriptor()) redirTarget = true;
        continue;
      }
      redirTarget = true;
      if (src[i] === '(') { const [body, k] = readParen(i + 1); cmd.words.push(subWord(body)); i = k; }
      continue;
    }
    startWord();
    if (ch === "'") {
      const j = src.indexOf("'", i + 1);
      if (j === -1) { broken = true; word.text += src.slice(i + 1); i = src.length; }
      else { word.text += src.slice(i + 1, j); i = j + 1; }
      word.plain = false;
      continue;
    }
    if (ch === '\\') {
      // A backslash-newline is a line continuation: the shell drops both, and the word goes on.
      if (src[i + 1] === '\n') { i += 2; continue; }
      word.text += src[i + 1] ?? ''; word.plain = false; i += 2; continue;
    }
    if (ch === '`') { const [body, k] = readBacktick(i + 1); word.text += body; word.expands = true; word.subs.push(body); i = k; continue; }
    if (ch === '$') {
      if (src[i + 1] === '(') { const [body, k] = readParen(i + 2); word.text += body; word.expands = true; word.subs.push(body); i = k; continue; }
      if (src[i + 1] === "'") {
        // $'…' decodes escapes; decode them here, so the word's text is what bash will pass on.
        const [text, k] = readAnsi(i + 2);
        word.text += text; word.expands = true; word.plain = false; word.ansi = true; i = k;
        continue;
      }
      if (/[A-Za-z0-9_{@*#?$!-]/.test(src[i + 1] ?? '')) { word.expands = true; word.text += '$'; i++; continue; }
      // $"…" is a locale string: bash drops the $ (and, with no translation, keeps the text), so
      // $"termag" runs termag. Drop it here too, and mark the word as one built by quoting.
      if (src[i + 1] === '"') { word.plain = false; word.ansi = true; i++; continue; }
    }
    if (ch === '"') {
      word.plain = false;
      let j = i + 1;
      for (; j < src.length && src[j] !== '"'; j++) {
        const c = src[j];
        if (c === '\\') { word.text += src[j + 1] ?? ''; j++; continue; }
        if (c === '`') { const [body, k] = readBacktick(j + 1); word.text += body; word.expands = true; word.subs.push(body); j = k - 1; continue; }
        if (c === '$' && src[j + 1] === '(') { const [body, k] = readParen(j + 2); word.text += body; word.expands = true; word.subs.push(body); j = k - 1; continue; }
        if (c === '$' && /[A-Za-z0-9_{@*#?$!-]/.test(src[j + 1] ?? '')) word.expands = true;
        word.text += c;
      }
      if (j >= src.length) broken = true;
      i = j + 1;
      continue;
    }
    word.text += ch;
    i++;
  }
  endCmd(false);
  return { commands, broken, grouped };
}

const mentionsTermag = t => /termag/i.test(t);
const hidden = t => new RegExp(HIDDEN.source, 'u').test(t);

// An allowlist, not a denylist: once a line mentions termag, every simple command in it must take one
// of the forms below, or the line is refused. What can't be read off the line plainly, as the person
// will see it in the confirm, isn't allowed near termag.
//   termag ask [options] [--] <target> <prompt>   options from ASK_FLAGS, a plain target, one prompt
//   termag ask --reply|--cancel|--find|--inbox|--targets …   and other termag subcommands: no prompt
//   <reader> … termag …                           a command from READERS that only reads or prints
// and the line holds just that one command: nothing joined to it by ; | & && || or a newline.
//   node …/box-fanout/pr-watch.mjs …              the skill's own watcher
// termag ask's own options (cli/src/ask.ts) and the CLI's global ones (cli/src/args.ts).
const ASK_BOOLEAN = new Set(['--no-wait', '--no-notify', '--json', '--yes', '--new-box', '--inbox', '--targets', '--help', '-h', '--version']);
const ASK_VALUE = new Set(['--title', '--thread', '--model', '--update-pr', '--reply', '--cancel', '--find', '--timeout',
  '--size', '--disk', '--from', '--environment', '--host']);
// Commands that only read or print. Not git: its -c, --config, aliases and hooks can all run a command.
const READERS = new Set(['gh', 'grep', 'egrep', 'fgrep', 'rg', 'jq', 'cat', 'ls', 'echo', 'head', 'tail', 'wc', 'diff', 'sort', 'uniq', 'cut', 'tr']);
const READER_RUNS = { gh: new Set(['alias', 'extension', 'ext']) };
// <box>/<project>[@<workstream>][:<repo>], in the CLI's order (REF_RE in cli/src/ask.ts), plain characters only.
// The termag subcommands the skill runs, as the first word after termag.
const TERMAG_SUBCOMMANDS = new Set(['ask', 'whoami', 'box', 'project', 'doctor', 'login', 'help', 'update']);
const TARGET = /^[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?(:[A-Za-z0-9][A-Za-z0-9_-]*)?$/;

function checkAsk(words) {
  const problems = [];
  let i = 2;
  for (; i < words.length; i++) {
    const w = words[i];
    if (w.text === '--' && w.plain) { i++; break; }
    if (!w.text.startsWith('--') && w.text !== '-h') break;
    if (!w.plain) return ['a flag is quoted or escaped, so the line is not what it looks like'];
    const [flag, inline] = w.text.split(/=(.*)/s);
    if (ASK_BOOLEAN.has(flag) && inline === undefined) continue;
    if (!ASK_VALUE.has(flag)) return [`${w.text} is not a termag ask option this guard knows`];
    if (inline === undefined) {
      const v = words[++i];
      if (!v) return [`${flag} has no value`];
      if (v.expands || hidden(v.text)) return [`${flag}'s value expands or holds a hidden character, which the confirm doesn't show`];
    } else if (hidden(inline)) return [`${flag}'s value holds a hidden character`];
  }
  const rest = words.slice(i);
  if (!rest.length) return problems;                       // --reply, --inbox and the like: no prompt
  const [target, prompt, ...extra] = rest;
  if (!target.plain || !TARGET.test(target.text)) problems.push('the target is not a plain <box>/<project>');
  if (!prompt) problems.push('it has a target and no prompt');
  else {
    if (prompt.text === '-') problems.push('a prompt of `-` reads stdin, which the confirm doesn\'t show');
    if (prompt.expands) problems.push('command substitution or a variable puts text in the prompt the confirm doesn\'t show');
    if (hidden(prompt.text)) problems.push('the prompt holds a hidden or direction-changing character the confirm would draw differently; send it through --quote');
  }
  if (extra.length) problems.push('it has words after the prompt; put every flag before `--`');
  return problems;
}

// Whether a line could run termag, judged on its words rather than its text, so a path or a message
// that only names termag (`git -C ~/prj/termag status`, `-m "termag: fix x"`) is left alone. It could
// when a word is termag itself; when a word whose last path part is termag is the command word or is
// followed by `ask`; when a word's text runs termag into ask (`termag ask`, `["termag", "ask"]`, code
// for a shell or interpreter); or when a substitution mentions termag.
function involvesTermag(commands) {
  for (const { words, redirects } of commands) {
    const all = [...words, ...redirects];
    // The command name is the first word after any `NAME=value` assignments (`IFS=$'\n' read …`).
    let headAt = 0;
    while (headAt < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[headAt].text)) headAt++;
    for (let k = 0; k < all.length; k++) {
      const w = all[k];
      // A word that expands to text naming termag (`${TERMAG_BIN:-termag}`) could run it, where a command
      // name goes (after `env` and the like too) or before an ask. In an argument (`cd $HOME/prj/termag`),
      // it's a path.
      const askAfter = all.slice(k + 1).some(x => /(^|[^\w])ask(?![\w-])/.test(x.text));
      if (w.expands && mentionsTermag(w.text) && (k === headAt || askAfter)) return true;
      const last = w.text.split('/').pop().toLowerCase();
      if (w.text.toLowerCase() === 'termag') return true;
      // A termag path anywhere with an `ask` word later in the same command: after an assignment, a
      // wrapper or global flags (`A=1 /usr/bin/termag --json ask …`).
      if (last === 'termag' && (k === headAt || all.slice(k + 1).some(x => x.text === 'ask'))) return true;
      // Brace expansion and $'…' escapes build a command name the parse can't read (`{termag,} ask`,
      // `ter{m,}ag`, `$'\x74ermag'`). They count where a command name goes, or before an `ask`; a brace
      // in an argument (`HEAD@{1}`, `dir/{a,b}`) doesn't.
      const commandSpot = k === headAt || askAfter;
      if (commandSpot && ((w.plain && /[{}]/.test(w.text)) || w.ansi)) return true;
      // termag as its own token (not part of a path or name), with an `ask` token anywhere after it in the
      // same word: `termag ask`, `termag --json ask`, `["termag", "ask"]`, code for a shell or interpreter.
      if (/(^|[^\w\/.-])termag(?![\w\/.-])[\s\S]*?(^|[^\w-])ask(?![\w-])/i.test(w.text)) return true;
      if (w.subs.some(sub => mentionsTermag(sub.replace(/\\\n/g, '').replace(/['"\\{},$]/g, '')) || involvesTermag(lex(sub).commands))) return true;
    }
  }
  return false;
}

function check(src) {
  const { commands, broken, grouped } = lex(src);
  if (!broken && !involvesTermag(commands)) return [];
  if (broken) return ['it has an unclosed quote or bracket'];
  if (grouped) return ['it uses a subshell or ( ) group, which can feed termag a pipe or redirect the confirm doesn\'t show'];
  // One command per line: a sibling joined by ; | & && || or a newline would run on the same yes
  // without being checked, and a reader could print a termag ask into a shell. Run each on its own.
  if (commands.length > 1) return ['a line that mentions termag must be a single command, with no ; | & && || or newline joining others; run each on its own'];
  // A hidden or direction-changing character anywhere on a line that mentions termag, in or out of
  // quotes, can make the confirm draw something other than what runs. --quote spells them out.
  if (hidden(src)) return ['it holds a hidden or direction-changing character the confirm would draw differently; send the prompt through --quote'];
  const problems = [];
  for (const { words, redirects, stdinFed } of commands) {
    const all = [...words, ...redirects];
    // A command that only names termag is left alone, judged as involvesTermag judges the line, plus
    // braces removed as brace expansion would join them (`ter{m,}ag`).
    if (!involvesTermag([{ words, redirects }]) && !all.some(w => mentionsTermag(w.text.replace(/[{},]/g, '')))) continue;
    if (all.some(w => w.subs.some(mentionsTermag))) { problems.push('termag runs inside a command substitution, which the confirm doesn\'t show'); continue; }
    const head = words[0];
    if (!head) { problems.push('a command with only redirects runs their substitutions, which the confirm doesn\'t show'); continue; }
    if (!head.plain || head.expands) { problems.push('the command word is quoted, escaped or expanded, so the line is not what it looks like'); continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head.text)) { problems.push('a variable assignment comes before the command'); continue; }
    if (head.text === 'termag') {
      if ([...words.slice(1), ...redirects].some(w => w.expands)) { problems.push('a word in it expands, which the confirm doesn\'t show'); continue; }
      if (stdinFed) { problems.push('a redirect or pipe feeds it text the confirm doesn\'t show'); continue; }
      // Several termag forms are pre-approved, and an allow rule matches the whole command text, so a
      // `> file` on one would write that file with no confirm. Only descriptor copies (`2>&1`) are allowed.
      if (redirects.length) { problems.push('a termag command can\'t redirect to a file here, since some are pre-approved and would write it with no confirm; `2>&1` is fine'); continue; }
      // The subcommand comes first, as a plain word: the CLI also takes global options and `--` before
      // it (`termag --json ask …`), which this guard doesn't parse, so those are refused.
      const sub = words[1];
      if (!sub || !sub.plain || !TERMAG_SUBCOMMANDS.has(sub.text)) { problems.push('termag\'s first word must be a plain subcommand (put global options like --json after it)'); continue; }
      if (sub.text === 'ask') problems.push(...checkAsk(words));
      continue;
    }
    if (head.text === 'node' && words[1]?.plain && /(^|\/)box-fanout\/pr-watch\.mjs$/.test(words[1].text)) continue;
    if (READERS.has(head.text) && !words.slice(1).some(w => READER_RUNS[head.text]?.has(w.text))) continue;
    problems.push(`${head.text} isn't one of the commands this guard lets near termag (termag itself, a reader such as gh or grep, or pr-watch.mjs)`);
  }
  return problems;
}

let input;
try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { process.exit(0); }
if (input?.tool_name !== 'Bash') process.exit(0);
const command = String(input?.tool_input?.command ?? '');

// The skill pre-approves pr-watch.mjs, and an allow rule matches the whole command text, so a
// substitution or a second command inside a pr-watch line would run with no confirm at all. Such a
// line must be one literal command: no $( ), backticks, variables, redirects, pipes or groups.
const prWatchProblems = () => {
  if (!/pr-watch\.mjs/.test(command.replace(/\\\n/g, '').replace(/['"\\]/g, ''))) return [];
  const { commands, broken, grouped } = lex(command);
  const bad = broken || grouped || commands.length !== 1
    || commands.some(c => c.stdinFed || c.redirects.length || c.words.some(w => w.expands || w.subs.length));
  return bad ? ['a pr-watch.mjs line is pre-approved, so it must be one literal command, with no substitution, variable, redirect, pipe or second command'] : [];
};
const early = prWatchProblems();
if (early.length) {
  process.stderr.write(`box-fanout ask guard: blocked this command: ${early[0]}.\n`);
  process.exit(2);
}
// Cheap first pass: a line that can't name termag, even disguised by quotes, backslashes or brace
// expansion, is none of this guard's business.
// A line with $'…' or $"…" can spell termag in escapes or splices (`$'\164ermag'`, `ter$"m"ag`), so it
// always gets the full check.
if (!/\$['"]/.test(command) && !mentionsTermag(command.replace(/\\\n/g, '').replace(/['"\\{},]/g, ''))) process.exit(0);
const problems = [...new Set(check(command))];
if (!problems.length) process.exit(0);
process.stderr.write(`box-fanout ask guard: blocked this command: ${problems.join('; ')}. `
  + 'Send a termag ask prompt inline: write it as a draft, run `node ~/.claude/skills/box-fanout/pr-watch.mjs --quote <draft>`, '
  + 'and pass that output, exactly as printed, after `--`.\n');
process.exit(2);
