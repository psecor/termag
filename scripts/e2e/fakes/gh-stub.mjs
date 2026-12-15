// The part of the e2e stand-in gh (fakes/gh) that talks to the api.github.com stub (fakes/github-stub.mjs, at
// E2E_GITHUB_URL): `gh issue list|create`, `gh pr view|create|list` and `gh api`, printing what the real gh prints
// when it isn't on a terminal and failing as it does. It only ever reaches the stub. Invoked as
// `node gh-stub.mjs <stub url> <gh args…>`.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const [stub, ...argv] = process.argv.slice(2);
const die = (msg, code = 1) => { process.stderr.write(`${msg}\n`); process.exit(code); };
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(stub ?? '')) die(`gh: the e2e stand-in has no GitHub stub URL (got ${JSON.stringify(stub)}); it never reaches real GitHub`);

// Flags as gh's own parser (pflag) takes them, per command: a value flag as --name value, --name=value, -x value or
// -xvalue; a bool as --name or -x, short bools clustered (-di); `--` ends the flags. Only the command's own flags take a
// value, so a word after a bool or a positional is never eaten; any other flag fails as gh fails. -h/--help is help,
// except that gh api's -h is --hostname. `unmodelled`: gh's flags this client takes but doesn't act on; one given fails
// with a message saying so, as a silent success would pass for having done it.
const FLAGS = {
  'issue list': { values: { repo: 'R', search: 'S', state: 's', limit: 'L', jq: 'q', json: '', label: 'l', assignee: 'a', author: 'A' }, bools: { web: 'w' }, unmodelled: ['label', 'assignee', 'author', 'web'] },
  'issue create': { values: { repo: 'R', title: 't', body: 'b', 'body-file': 'F', label: 'l', assignee: 'a', milestone: 'm', project: 'p' }, bools: { web: 'w' }, unmodelled: ['label', 'assignee', 'milestone', 'project', 'web'] },
  'pr view': { values: { repo: 'R', jq: 'q', json: '', template: 't' }, bools: { web: 'w', comments: 'c' }, unmodelled: ['template', 'web', 'comments'] },
  'pr list': { values: { repo: 'R', state: 's', head: 'H', base: 'B', limit: 'L', jq: 'q', json: '', label: 'l', search: 'S', author: 'A' }, bools: { web: 'w', draft: 'd' }, unmodelled: ['base', 'label', 'search', 'author', 'web', 'draft'] },
  'pr create': {
    values: { repo: 'R', title: 't', body: 'b', 'body-file': 'F', base: 'B', head: 'H', label: 'l', assignee: 'a', reviewer: 'r', milestone: 'm', project: 'p' },
    bools: { draft: 'd', fill: 'f', web: 'w', 'fill-first': '', 'fill-verbose': '', 'dry-run': '' },
    unmodelled: ['label', 'assignee', 'reviewer', 'milestone', 'project', 'web', 'fill-first', 'fill-verbose'],
  },
  api: {
    values: { hostname: 'h', method: 'X', 'raw-field': 'f', field: 'F', header: 'H', jq: 'q', template: 't', input: '', preview: 'p', cache: '' },
    bools: { include: 'i', silent: '', paginate: '', verbose: '', slurp: '' },
    many: ['raw-field', 'field', 'header', 'preview'],
    unmodelled: ['template', 'input', 'preview', 'cache', 'paginate', 'slurp', 'verbose'],
  },
};
function parse(key, args) {
  const spec = FLAGS[key];
  // gh api's -h is --hostname; its --help is still help.
  const shortHelp = key !== 'api';
  const long = (n) => (n in spec.values ? 'value' : n in spec.bools ? 'bool' : null);
  const byShort = {};
  for (const kind of ['values', 'bools']) for (const [n, c] of Object.entries(spec[kind])) if (c) byShort[c] = n;
  const o = { _: [], fields: [] };
  // Every flag given, whatever its value: --draft=false is a filter too.
  const given = new Set();
  const set = (n, v) => {
    if (n === 'field' || n === 'raw-field') o.fields.push([n, v]);
    else if (spec.many?.includes(n)) (o[n] ??= []).push(v);
    else o[n] = v;
  };
  const usage = () => { process.stdout.write(`Usage: gh ${key} [flags] (the e2e stand-in, scripts/e2e/fakes/gh)\n`); process.exit(0); };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { o._.push(...args.slice(i + 1)); break; }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      const n = eq < 0 ? a.slice(2) : a.slice(2, eq);
      if (n === 'help') usage();
      const kind = long(n);
      if (!kind) die(`unknown flag: --${n}`);
      given.add(n);
      if (kind === 'bool') { o[n] = eq < 0 ? true : a.slice(eq + 1) !== 'false'; continue; }
      if (eq >= 0) { set(n, a.slice(eq + 1)); continue; }
      if (i + 1 >= args.length) die(`flag needs an argument: --${n}`);
      set(n, args[++i]);
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const c = a[j];
        if (shortHelp && c === 'h') usage();
        const n = byShort[c];
        if (!n) die(`unknown shorthand flag: '${c}' in ${a}`);
        given.add(n);
        if (long(n) === 'bool') { o[n] = true; continue; }
        if (j + 1 < a.length) set(n, a.slice(j + 1));
        else if (i + 1 < args.length) set(n, args[++i]);
        else die(`flag needs an argument: '${c}' in -${c}`);
        break;
      }
      continue;
    }
    o._.push(a);
  }
  for (const n of spec.unmodelled ?? []) {
    if (given.has(n)) die(`gh ${key}: the e2e stand-in doesn't model --${n} (scripts/e2e/fakes/gh-stub.mjs)`);
  }
  // Only github.com reaches this client (fakes/gh hands --hostname HOST and -h HOST elsewhere or refuses them); a host
  // named any other way here, such as gh api's joined -hHOST, is refused.
  if (o.hostname !== undefined) {
    const h = o.hostname.toLowerCase().replace(/\.$/, '');
    if (h !== 'github.com') {
      const given = args.find((x) => x === `-h${o.hostname}` || x === `--hostname=${o.hostname}`) ?? `--hostname ${o.hostname}`;
      die(`gh ${key}: ${given} names the host ${o.hostname}; the e2e stand-in answers only github.com, from the stub (for another host, name it as --hostname HOST)`);
    }
  }
  return o;
}

function token() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  try { return readFileSync(join(homedir(), '.config/gh/token'), 'utf8').trim(); } catch { return ''; }
}

// `extra`: gh api's -H/--header lines ("Name: value"), sent as given and over the stand-in's own (as gh sends them).
async function call(method, path, body, extra = []) {
  const headers = { accept: 'application/vnd.github+json' };
  const t = token();
  if (t) headers.authorization = `token ${t}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  for (const line of extra) {
    const i = line.indexOf(':');
    if (i <= 0) die(`gh api: --header "${line}": expected "Name: value"`);
    headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  let r;
  try {
    r = await fetch(`${stub}/${path.replace(/^\//, '')}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (err) {
    die(`gh: could not reach the e2e GitHub stub at ${stub}: ${err.cause?.code ?? err.message}`);
  }
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, ok: r.ok, text, json };
}
const fail = (r) => die(`gh: ${r.json?.message ?? r.text} (HTTP ${r.status})`);

const git = (...a) => { try { return execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
// owner/name from what gh takes as a repository: owner/name, or a github.com URL in any form (https, http,
// git@github.com:, with or without .git or a trailing slash).
const slugOf = (s) => /^(?:(?:https?:\/\/|ssh:\/\/git@|git@)?(?:www\.)?github\.com[/:])?([^/:@\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(s.trim())?.[1] ?? null;
function repoOf(o) {
  const named = o.repo ?? process.env.GH_REPO;
  if (named) return slugOf(named) ?? die(`gh: expected the "[HOST/]OWNER/REPO" format, got "${named}"`);
  const m = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(git('config', '--get', 'remote.origin.url'));
  if (!m) die('gh: no -R/--repo, and the checkout\'s origin is not a github.com repository');
  return m[1];
}
function jq(json, expr) {
  const r = spawnSync('jq', ['-r', expr], { input: JSON.stringify(json), encoding: 'utf8' });
  if (r.status !== 0) die(`gh: --jq ${expr}: ${(r.stderr || 'jq failed').trim()}`);
  process.stdout.write(r.stdout);
}
// `--json a,b` as gh names a PR's or an issue's fields.
function fields(view, kind) {
  const all = {
    number: view.number, url: view.html_url, title: view.title, body: view.body ?? '', state: view.state === 'open' ? 'OPEN' : (view.merged_at ? 'MERGED' : 'CLOSED'),
    author: { login: view.user?.login ?? '' }, createdAt: view.created_at, updatedAt: view.updated_at,
    ...(kind === 'pr' ? { headRefName: view.head?.ref, baseRefName: view.base?.ref, isDraft: !!view.draft } : { labels: view.labels ?? [] }),
  };
  return all;
}
function print(o, value) {
  if (o.jq) return jq(value, o.jq);
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
const pick = (o, view, kind) => {
  const f = fields(view, kind);
  const want = String(o.json).split(',').filter(Boolean);
  const bad = want.filter(k => !(k in f));
  if (bad.length) die(`Unknown JSON field: ${JSON.stringify(bad[0])} (the e2e stand-in models ${Object.keys(f).join(', ')})`);
  return Object.fromEntries(want.map(k => [k, f[k]]));
};

const [group, cmd, ...rest] = argv;
const key = `${group} ${cmd}`;

if (key === 'issue list') {
  const o = parse(key, rest);
  const repo = repoOf(o);
  const state = o.state ?? 'open';
  const r = await call('GET', `repos/${repo}/issues?state=${encodeURIComponent(state)}`);
  if (!r.ok) fail(r);
  const needle = (o.search ?? '').toLowerCase();
  const hits = r.json.filter(i => !needle || `${i.title}\n${i.body ?? ''}`.toLowerCase().includes(needle)).slice(0, Number(o.limit ?? 30));
  if (o.json) print(o, hits.map(i => pick(o, i, 'issue')));
  else for (const i of hits) process.stdout.write(`${i.number}\t${i.state.toUpperCase()}\t${i.title}\t${(i.labels ?? []).map(l => l.name).join(', ')}\t${i.updated_at}\n`);
} else if (key === 'issue create') {
  const o = parse(key, rest);
  const repo = repoOf(o);
  if (!o.title) die('gh issue create: --title is required when not running interactively');
  const body = o['body-file'] ? readFileSync(o['body-file'] === '-' ? 0 : o['body-file'], 'utf8') : (o.body ?? '');
  const r = await call('POST', `repos/${repo}/issues`, { title: o.title, body });
  if (!r.ok) fail(r);
  process.stdout.write(`${r.json.html_url}\n`);
} else if (key === 'pr view') {
  const o = parse(key, rest);
  const arg = o._[0];
  // A PR's URL names its own repository, as gh reads it; a number is the -R or checkout's.
  const byUrl = arg && /^https?:\/\/(?:www\.)?github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/pull\/(\d+)\/?$/i.exec(arg);
  const repo = byUrl ? byUrl[1] : repoOf(o);
  let view;
  if (byUrl || /^\d+$/.test(arg ?? '')) {
    const n = byUrl ? byUrl[2] : arg;
    const r = await call('GET', `repos/${repo}/pulls/${n}`);
    if (!r.ok) die(`GraphQL: Could not resolve to a PullRequest with the number of ${n}. (repository.pullRequest)`);
    view = r.json;
  } else {
    const branch = arg ?? git('symbolic-ref', '--short', 'HEAD');
    const r = await call('GET', `repos/${repo}/pulls?head=${encodeURIComponent(`${repo.split('/')[0]}:${branch}`)}&state=all`);
    if (!r.ok) fail(r);
    view = r.json[0];
    if (!view) die(`no pull requests found for branch "${branch}"`);
  }
  if (!o.json) die('gh pr view: the e2e stand-in models only --json (and --jq)');
  print(o, pick(o, view, 'pr'));
} else if (key === 'pr list') {
  const o = parse(key, rest);
  const repo = repoOf(o);
  const head = o.head ? `&head=${encodeURIComponent(`${repo.split('/')[0]}:${o.head}`)}` : '';
  const r = await call('GET', `repos/${repo}/pulls?state=${encodeURIComponent(o.state ?? 'open')}${head}`);
  if (!r.ok) fail(r);
  const hits = r.json.slice(0, Number(o.limit ?? 30));
  if (o.json) print(o, hits.map(p => pick(o, p, 'pr')));
  else for (const p of hits) process.stdout.write(`${p.number}\t${p.title}\t${p.head.ref}\t${p.state.toUpperCase()}\t${p.created_at ?? ''}\n`);
} else if (key === 'pr create') {
  const o = parse(key, rest);
  const repo = repoOf(o);
  const head = o.head ?? git('symbolic-ref', '--short', 'HEAD');
  const base = o.base ?? 'main';
  const title = o.title ?? (o.fill ? git('log', '-1', '--format=%s') : '');
  if (!title) die('gh pr create: must provide `--title` and `--body` (or `--fill`) when not running interactively');
  const body = o['body-file'] ? readFileSync(o['body-file'] === '-' ? 0 : o['body-file'], 'utf8') : (o.body ?? (o.fill ? git('log', '-1', '--format=%b') : ''));
  if (o['dry-run']) {
    // As gh prints it: what it would open, and nothing opened.
    process.stdout.write(`Would have created a Pull Request with:\ntitle:\t${title}\ndraft:\t${!!o.draft}\nbase:\t${base}\nhead:\t${head}\nrepo:\t${repo}\nbody:\n${body}\n`);
    process.exit(0);
  }
  const open = await call('GET', `repos/${repo}/pulls?head=${encodeURIComponent(`${repo.split('/')[0]}:${head}`)}&state=open`);
  if (open.ok && open.json[0]) die(`a pull request for branch "${head}" into branch "${base}" already exists:\n${open.json[0].html_url}`);
  const r = await call('POST', `repos/${repo}/pulls`, { title, body, head, base, draft: !!o.draft });
  if (!r.ok) fail(r);
  process.stdout.write(`${r.json.html_url}\n`);
} else if (group === 'api') {
  const o = parse('api', [cmd, ...rest].filter(a => a !== undefined));
  let path = o._[0];
  if (!path) die('gh api: a path is required');
  // As gh fills them in from the checkout's repository (or -R / GH_REPO).
  if (/\{(owner|repo|branch)\}/.test(path)) {
    const [owner, name] = repoOf(o).split('/');
    path = path.replaceAll('{owner}', owner).replaceAll('{repo}', name).replaceAll('{branch}', git('symbolic-ref', '--short', 'HEAD'));
  }
  if (/^(https?:)?\/\//.test(path) || path === 'graphql') die(`gh api ${path}: the e2e stand-in models REST paths on the stub only`);
  const method = (o.method ?? (o.fields.length ? 'POST' : 'GET')).toUpperCase();
  const kv = Object.fromEntries(o.fields.map(([k, v]) => {
    const i = v.indexOf('=');
    const raw = v.slice(i + 1);
    return [v.slice(0, i), k === 'field' && /^(true|false|null|-?\d+)$/.test(raw) ? JSON.parse(raw) : raw];
  }));
  let p = path;
  let body;
  if (method === 'GET' && o.fields.length) p += (p.includes('?') ? '&' : '?') + new URLSearchParams(kv);
  else if (o.fields.length) body = kv;
  const r = await call(method, p, body, o.header ?? []);
  if (o.include) process.stdout.write(`HTTP/2.0 ${r.status}\n\n`);
  if (!r.ok) {
    if (!o.silent && o.include) process.stdout.write(`${r.text}\n`);
    fail(r);
  }
  if (!o.silent) {
    if (o.jq) jq(r.json, o.jq);
    else process.stdout.write(`${r.text}\n`);
  }
} else {
  die(`gh ${argv.join(' ')}: the e2e stand-in doesn't model this command (scripts/e2e/fakes/gh)`);
}
