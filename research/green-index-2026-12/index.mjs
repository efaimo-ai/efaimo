#!/usr/bin/env node
// Green Index pilot, measured 2026-12-07.
// Question: when an agent's merged PR adds or changes test files, do those paths appear in the CI logs of the PR's
// head commit? Read-only: every GitHub call is `gh api -X GET`; nothing from a sampled repository is cloned or run.
//
//   node index.mjs --cache-dir <dir> [--minutes 90]   sample, measure, write data.jsonl + candidates.jsonl, print tables
//   node index.mjs --cached                           rebuild the tables from data.jsonl + candidates.jsonl only
//   node index.mjs --self-test                        offline checks of the naming, matching and class rules
//
// Needs Node 22+ and an authenticated `gh` CLI: GitHub serves Actions job logs only to an authenticated caller.
//
// Every API response and job log is cached under --cache-dir, so a second run with the same cache, seed and window
// makes no network calls and reproduces the sample and the numbers. Without the cache, search results can drift
// (deleted repos, edited PR bodies, expired logs).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SEED = 20261207;
const WINDOW = ['2026-11-07T00:00:00Z', '2026-12-06T23:59:59Z']; // 30 full UTC days, merged date
const PER_AGENT = Number(process.argv[process.argv.indexOf('--per-agent') + 1]) || 25; // kept PRs per agent (6 agents, about 150)
const MAX_EXAMINE = 220; // candidates examined per agent at most
const POOL = 400;        // candidate PRs drawn per agent before shuffling
const MAX_SLOTS = 30;    // search slots per query at most (30 day slots cover a small agent's whole month)
const MAX_LOGS = 40;     // job logs read per PR at most
const AGENTS = [
  { id: 'copilot', queries: ['author:app/copilot-swe-agent'], is: (it) => it.user?.login === 'Copilot' },
  { id: 'devin', queries: ['author:app/devin-ai-integration'], is: (it) => it.user?.login === 'devin-ai-integration[bot]' },
  { id: 'jules', queries: ['author:app/google-labs-jules'], is: (it) => it.user?.login === 'google-labs-jules[bot]' },
  { id: 'cursor', queries: ['author:app/cursor', '"cursor.com/background-agent" in:body'],
    is: (it) => it.user?.login === 'cursor[bot]' || /cursor\.com\/background-agent/.test(it.body || '') },
  { id: 'codex', queries: ['label:codex', '"https://chatgpt.com/codex/tasks" in:body'],
    is: (it) => it.app === 'chatgpt-codex-connector' || /chatgpt\.com\/codex\/tasks\//.test(it.body || '') },
  { id: 'claude-code', queries: ['"Generated with Claude Code" in:body'], is: (it) => (it.body || '').includes('Generated with [Claude Code]') },
];
// Who made a PR is decided from its author or the app that opened it first. A body marker counts only for an agent
// with no bot identity (Claude Code the CLI opens PRs as the person), so a PR that merely mentions an agent's link
// is not that agent's (an earlier rule counted three PRs that only described Codex task links).
const BOT = { Copilot: 'copilot', 'devin-ai-integration[bot]': 'devin', 'google-labs-jules[bot]': 'jules', 'cursor[bot]': 'cursor', 'claude[bot]': 'claude-code' };
const APP = { 'copilot-swe-agent': 'copilot', 'devin-ai-integration': 'devin', 'google-labs-jules': 'jules', cursor: 'cursor', 'chatgpt-codex-connector': 'codex', claude: 'claude-code' };
// The CLI's footer is a line of its own with the link; a phrase quoted in prose is not. Not "the last line": review
// bots (CodeRabbit, cubic, Cursor) append summaries after it (3 of 132 candidates), and 1 of 132 had no emoji.
const CLAUDE_FOOTER = (body) => /^\s*(🤖\s*)?Generated with \[Claude Code\]\(https:\/\/claude\.(ai|com)\/[\w-]*code\)\s*$/m.test(body || '');
const identify = ({ login, app, body }) => BOT[login] || APP[app] || (CLAUDE_FOOTER(body) ? 'claude-code' : null);
const CLASSES = ['all ran', 'some ran', 'none ran', 'ran, rest unknown', 'quiet log', 'no test job found', 'logs unavailable'];
// Outside checks count as CI only from apps that run builds and tests; a secret scanner or preview bot is not CI.
const outsideChecks = (checks) => ({
  external: checks.filter((k) => TEST_CI_APP.test(k.app || '')),
  otherChecks: [...new Set(checks.filter((k) => k.app !== 'github-actions' && !TEST_CI_APP.test(k.app || '')).map((k) => k.app))],
});
const TEST_CI_APP = /^(circleci|circleci-checks|travis-ci|buildkite|jenkins|azure-pipelines|appveyor|semaphoreci|drone|cirrus-ci|gitlab|teamcity|bitrise|codemagic|codefresh|google-cloud-build|aws-codebuild|bitbucket-pipelines)$/;

const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };

// ---------- default naming rules of each runner ----------
const VITEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;                       // vitest include default
const JEST_FILE = /(\.(test|spec)\.[jt]sx?$)|((^|\/)__tests__\/.+\.[jt]sx?$)/; // jest testMatch default
const PYTEST_FILE = /(^|\/)(test_[^/]*|[^/]*_test)\.py$/;                  // pytest python_files default
const INVOKED = {
  vitest: [/(^|\s)RUN\s+v\d+\.\d+\.\d+/m, /Test Files\s+\d+\s+(passed|failed)/],
  jest: [/^\s*Test Suites:\s+\d+/m, /^\s*(PASS|FAIL)\s+\S+\.(test|spec)\.[jt]sx?/m],
  // `pytest -q` drops the session header but keeps the summary line ("532 passed in 23.55s")
  pytest: [/=+ test session starts =+/, /^[=\s]*\d+ (passed|failed|errors?)\b[^\n]* in [\d.]+s\b/m, /^[=\s]*no tests ran in [\d.]+s/m],
  // a changed file that ran under Playwright or unittest in another job did run
  playwright: [/Running \d+ tests? using \d+ workers?/],
  unittest: [/^Ran \d+ tests? in [\d.]+s/m],
};
const PY_RUNNERS = ['pytest', 'unittest'];
const UNITTEST_LINE = / \.\.\. (ok|FAIL|ERROR|skipped|expected failure|unexpected success)\b|^(FAIL|ERROR): /;
const RESULT_LINE = /(✓|✘|✗|×|❯|↓|√|›|\bPASS\b|\bFAIL\b|::|PASSED|FAILED|ERROR|SKIPPED|\[\s*\d+%\]|\(\d+ tests?\)| \.\.\. (ok|skipped|expected failure))/;

// ---------- seeded random ----------
function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const strSeed = (s) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) | 0, SEED);
function shuffle(arr, rnd) { for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; } return arr; }

// ---------- gh api with cache, throttle and back-off ----------
const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let CACHE = null; let calls = 0; let lastSearch = 0; let searchLock = Promise.resolve();
const key = (s) => crypto.createHash('sha1').update(s).digest('hex');

async function ghRaw(url, extra = []) {
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await run('gh', ['api', '-X', 'GET', ...extra, url], { encoding: 'buffer', maxBuffer: 512 * 1024 * 1024, windowsHide: true });
      calls++;
      if (calls % 150 === 0) await watchRate();
      return { status: 200, body: stdout };
    } catch (e) {
      calls++;
      const err = String(e.stderr || e.message);
      const m = err.match(/HTTP (\d{3})/); const status = m ? +m[1] : 0;
      if ((status === 403 && /rate limit/i.test(err)) || status === 429) { await sleep(60_000 * (attempt + 1)); if (attempt < 6) continue; }
      if ((status >= 500 || status === 0) && attempt < 3) { await sleep(5_000); continue; }
      return { status: status || -1, body: null };
    }
  }
}
async function watchRate() {
  const r = await run('gh', ['api', '-X', 'GET', 'rate_limit'], { windowsHide: true }).catch(() => null);
  if (!r) return;
  const core = JSON.parse(r.stdout).resources.core;
  if (core.remaining < 400) { const wait = core.reset * 1000 - Date.now() + 5000; log(`rate: ${core.remaining} left, waiting ${Math.round(wait / 1000)}s`); await sleep(Math.max(wait, 0)); }
}
// JSON GET; `keep` trims what is cached (large trees).
async function api(url, keep = (x) => x) {
  const f = path.join(CACHE, 'api', key(url) + '.json');
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  if (url.startsWith('search/')) {
    const mine = searchLock.then(async () => { const w = lastSearch + 2200 - Date.now(); if (w > 0) await sleep(w); lastSearch = Date.now(); });
    searchLock = mine; await mine;
  }
  const r = await ghRaw(url);
  const out = { status: r.status, body: r.body ? keep(JSON.parse(r.body.toString('utf8'))) : null };
  fs.writeFileSync(f, JSON.stringify(out));
  return out;
}
// Job log as text; cached gzipped. Returns { status, text }.
async function jobLog(o, r, id) {
  const base = path.join(CACHE, 'logs', `${o}__${r}__${id}`);
  if (fs.existsSync(base + '.gz')) return { status: 200, text: zlib.gunzipSync(fs.readFileSync(base + '.gz')).toString('utf8') };
  if (fs.existsSync(base + '.status')) return { status: +fs.readFileSync(base + '.status', 'utf8'), text: null };
  // logs carry ANSI colour codes; gh refuses to print them without this flag (they only go to a buffer here)
  const res = await ghRaw(`repos/${o}/${r}/actions/jobs/${id}/logs`, ['--allow-escape-sequences']);
  if (res.status !== 200) { if (res.status > 0) fs.writeFileSync(base + '.status', String(res.status)); return { status: res.status, text: null }; }
  fs.writeFileSync(base + '.gz', zlib.gzipSync(res.body));
  return { status: 200, text: res.body.toString('utf8') };
}
const log = (...m) => console.error(new Date().toISOString().slice(11, 19), ...m);

// ---------- sampling frame ----------
const base = `is:pr is:merged is:public merged:${WINDOW[0]}..${WINDOW[1]}`;
const searchUrl = (q, page, per = 100) => `search/issues?q=${encodeURIComponent(q)}&sort=created&order=desc&per_page=${per}&page=${page}`;
const slim = (j) => ({ total_count: j.total_count, items: (j.items || []).map((it) => ({ number: it.number, repository_url: it.repository_url, user: { login: it.user?.login }, app: it.performed_via_github_app?.slug, body: it.body || '', merged_at: it.pull_request?.merged_at, html_url: it.html_url })) });

async function drawPool(agent) {
  const rnd = mulberry32(strSeed(agent.id));
  const byRepo = new Map(); const frame = [];
  for (const q of agent.queries) {
    const total = (await api(searchUrl(`${base} ${q}`, 1, 1), slim)).body?.total_count || 0;
    const slotHours = Math.min(24, Math.max(1, Math.floor((720 * 800) / Math.max(total, 1))));
    const nSlots = Math.floor(720 / slotHours);
    const order = shuffle([...Array(nSlots).keys()], rnd);
    let used = 0;
    for (const s of order) {
      if (byRepo.size >= POOL * ((agent.queries.indexOf(q) + 1) / agent.queries.length) || used >= MAX_SLOTS) break;
      used++;
      const from = new Date(Date.parse(WINDOW[0]) + s * slotHours * 3600e3);
      const to = new Date(from.getTime() + slotHours * 3600e3 - 1000);
      const sq = `is:pr is:merged is:public merged:${from.toISOString().slice(0, 19)}Z..${to.toISOString().slice(0, 19)}Z ${q}`;
      const p1 = (await api(searchUrl(sq, 1), slim)).body;
      if (!p1) continue;
      const pages = Math.min(10, Math.ceil(p1.total_count / 100));
      const pick = pages > 1 ? 1 + Math.floor(rnd() * pages) : 1;
      const pg = pick === 1 ? p1 : (await api(searchUrl(sq, pick), slim)).body;
      frame.push({ query: q, slot: `${from.toISOString()}/${slotHours}h`, total: p1.total_count, page: pick, items: pg?.items.length || 0 });
      for (const it of pg?.items || []) {
        if (!agent.is(it)) continue;
        if (!(it.merged_at >= WINDOW[0] && it.merged_at <= WINDOW[1])) continue;
        const repo = it.repository_url.split('/').slice(-2).join('/');
        if (!byRepo.has(repo)) byRepo.set(repo, { repo, number: it.number, login: it.user?.login });
      }
    }
  }
  const pool = [...byRepo.values()].sort((a, b) => (a.repo + a.number).localeCompare(b.repo + b.number));
  return { pool: shuffle(pool, rnd), frame };
}

// ---------- runner at the PR base ----------
const CFG = /(^|\/)(package\.json|pyproject\.toml|setup\.cfg|pytest\.ini|tox\.ini|(vitest|jest)\.(config|workspace)\.[cm]?[jt]s|vitest\.workspace\.json)$/;
async function fileText(o, r, p, ref) {
  const res = await api(`repos/${o}/${r}/contents/${p.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`, (j) => ({ content: j.content || '', size: j.size }));
  return res.status === 200 ? Buffer.from(res.body.content, 'base64').toString('utf8') : null;
}
function ancestors(p) { const parts = p.split('/'); const out = []; for (let i = parts.length - 1; i >= 0; i--) out.push(parts.slice(0, i).join('/')); return out; } // deepest first, '' = root
const inDir = (d, name) => (d ? `${d}/${name}` : name);

async function jsRunner(o, r, ref, cfgs, file) {
  for (const d of ancestors(file)) {
    const names = cfgs.filter((c) => path.posix.dirname(c) === (d || '.'));
    const has = (re) => names.some((n) => re.test(path.posix.basename(n)));
    let v = has(/^vitest\./), j = has(/^jest\./), testScript = '';
    if (names.includes(inDir(d, 'package.json'))) {
      const t = await fileText(o, r, inDir(d, 'package.json'), ref);
      try {
        const pj = JSON.parse(t); const deps = { ...pj.dependencies, ...pj.devDependencies };
        const scripts = Object.values(pj.scripts || {}).join(' ');
        testScript = String(pj.scripts?.test || '');
        v ||= 'vitest' in deps || /\bvitest\b/.test(scripts);
        j ||= 'jest' in deps || /\bjest\b/.test(scripts) || 'jest' in pj;
      } catch { /* unreadable package.json: keep looking upward */ }
    }
    if (v && j) return /\bjest\b/.test(testScript) && !/\bvitest\b/.test(testScript) ? { runner: 'jest', at: d || '.' } : { runner: 'vitest', at: d || '.' };
    if (v) return { runner: 'vitest', at: d || '.' };
    if (j) return { runner: 'jest', at: d || '.' };
  }
  return null;
}
async function pyRunner(o, r, ref, cfgs, file) {
  let read = 0;
  for (const d of ancestors(file)) {
    for (const [name, re] of [['pytest.ini', null], ['pyproject.toml', /pytest/], ['setup.cfg', /\[tool:pytest\]/], ['tox.ini', /\[pytest\]/]]) {
      if (!cfgs.includes(inDir(d, name))) continue;
      if (!re) return { runner: 'pytest', at: d || '.' };
      if (read++ >= 4) return null;
      const t = await fileText(o, r, inDir(d, name), ref);
      if (t && re.test(t)) return { runner: 'pytest', at: d || '.' };
    }
  }
  return null;
}

// ---------- log matching ----------
function cleanLog(t) {
  return t.replace(/^﻿/, '').replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/gm, '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\\/g, '/');
}
function variants(p) {
  const parts = p.split('/'); const v = [];
  for (let i = 0; i < parts.length - 1; i++) v.push({ s: parts.slice(i).join('/'), tier: i === 0 ? 'full' : 'suffix' });
  v.push({ s: parts.at(-1), tier: parts.length === 1 ? 'full' : 'base' }); // a file at the repo root: its name is its full path
  // unittest -v names a test by its dotted module (`test_y (tests.test_x.T.test_y) ... ok`); same tiers, unittest lines only
  if (p.endsWith('.py')) for (const x of [...v]) v.push({ s: x.s.slice(0, -3).replace(/\//g, '.'), tier: x.tier, dotted: true });
  return v;
}
// A result line that reports the file's tests as skipped only. Skipped tests did not run.
const PROGRESS_ROW = /^\s*[.sFExX]+\s*(\[\s*\d+%\])?\s*$/;
function skipOnly(line, s, lines = [], i = -1) {
  const rest = line.slice(line.indexOf(s) + s.length);
  if (/↓/.test(line) || /\((\d+) tests? \| \1 skipped\)/.test(line)) return true;           // vitest
  // pytest progress, all `s`, unless the file's row wraps onto following rows that hold another outcome
  if (/^\s+s+\s*(\[\s*\d+%\])?\s*$/.test(rest)) {
    for (let k = i + 1; k > 0 && k < lines.length && PROGRESS_ROW.test(lines[k]); k++) if (/[.FExX]/.test(lines[k].replace(/\[\s*\d+%\]/, ''))) return false;
    return true;
  }
  if (/\bSKIPPED\b/.test(line) && !/\b(PASSED|FAILED|ERROR|XFAIL|XPASS)\b/.test(line)) return true; // pytest -v
  if (/ \.\.\. skipped\b/.test(line)) return true;                                             // unittest -v
  return /^\s*-\s+\d+\s/.test(line);                                                           // playwright list
}
function hit(line, s) {
  for (let i = line.indexOf(s); i >= 0; i = line.indexOf(s, i + 1)) {
    const before = i ? line[i - 1] : ' '; const after = line[i + s.length] || ' ';
    if (!/[A-Za-z0-9_.-]/.test(before) && !/[A-Za-z0-9_]/.test(after)) return true;
  }
  return false;
}
// A line that shows the file executed without being a runner result line: a coverage row for the test file,
// a stack frame inside it, a task runner saying it is executing it. Anything else (a build copying the file,
// a changed-files list) is kind `other` and does not count.
const EXEC_LINE = /\b\d+(\.\d+)?%\s*$|\bat .*:\d+:\d+\)?\s*$|File ".*", line \d+|\bexecuting\b/;
// pytest --durations rows (`1.95s call  tests/x.py::t`) time a phase, a test skipped inside its body included: not a result.
const DURATION_LINE = /^\s*[\d.]+s (call|setup|teardown)\s/;
const DASHES = new RegExp(`[${String.fromCodePoint(0x2013, 0x2014)}]`, 'g');
// A bare pytest node id on its own line heads a warnings-summary entry; a skipped test can raise a warning too.
const NODEID_ONLY = /^\s*\S+\.py::\S+\s*$/;
// Every variant is tried, so a dotted unittest result is not hidden by a build line that named the file first.
// A counted result returns at once; otherwise the strongest find wins: skipped, then execution, then other, then name only.
function findPath(lines, p) {
  let best = null, bestScore = 0;
  const keep = (m, score) => { if (score > bestScore) { best = m; bestScore = score; } };
  for (const { s, tier, dotted } of variants(p)) {
    const base = tier === 'base';
    for (const [i, line] of lines.entries()) {
      if (line.length > 2000 || !line.includes(s) || !hit(line, s)) continue;
      if (dotted && !UNITTEST_LINE.test(line)) continue;
      const l = line.trim().slice(0, 160).replace(DASHES, '-'); // house style: no en or em dash in stored text, test names included
      if (RESULT_LINE.test(line) && !DURATION_LINE.test(line) && !NODEID_ONLY.test(line)) {
        if (skipOnly(line, s, lines, i)) keep({ tier, kind: 'result', skipped: true, line: l }, base ? 1 : 4);
        else if (base) keep({ tier, kind: 'result', line: l }, 1);
        else return { tier, kind: 'result', line: l };
      } else if (EXEC_LINE.test(line)) keep({ tier, kind: 'exec', line: l }, base ? 1 : 3);
      else keep({ tier, kind: 'other', line: l }, base ? 1 : 2);
    }
  }
  return best;
}
const counts = (m) => m && m.tier !== 'base' && m.kind !== 'other' && !m.skipped;
// Does this log print passing test files by name? Failure summaries alone (`pytest -q` prints only FAILED lines) do not count.
// For pytest we keep the directories it printed: `-q` steps and `-v` steps can share one job.
const PY_LISTED = /[\w./-]*(test_\w*|\w+_test)\.py\b.*(\[\s*\d+%\]|\bPASSED\b)|\bPASSED\b.*(test_\w*|\w+_test)\.py\b/;
const PY_PATH = /([\w./-]*(?:test_\w*|\w+_test)\.py)\b/;
const JS_LISTED = /(✓|❯|↓|√)\s.*\.(test|spec)\.[cm]?[jt]sx?\b|^\s*PASS\s+\S*(\.(test|spec)\.|__tests__\/)/;
const UNITTEST_OK = /\(([\w.]+)\) \.\.\. ok\b/;
function listsFiles(lines) {
  const pyDirs = new Set();
  for (const l of lines) {
    if (l.length >= 2000) continue;
    if (PY_LISTED.test(l)) pyDirs.add(path.posix.dirname(l.match(PY_PATH)[1]).replace(/^\.\/?|^\.$/, ''));
    const u = l.match(UNITTEST_OK); // module is the dotted part before the first CamelCase class name
    if (u) { const mod = u[1].split('.'); const k = mod.findIndex((x) => /^[A-Z]/.test(x)); pyDirs.add(mod.slice(0, Math.max(k, 1) - 1).join('/')); }
  }
  return { js: lines.some((l) => l.length < 2000 && JS_LISTED.test(l)), py: pyDirs.size > 0, pyDirs: [...pyDirs] };
}
const sameDir = (a, b) => a === b || (b && a.endsWith('/' + b)) || (a && b.endsWith('/' + a));
const rank = (m) => (counts(m) ? 3 : m?.skipped && m.tier !== 'base' ? 2 : m ? 1 : 0);

// Per file: ran (path on a result or execution line) | skipped (only skip results: collected, all skipped; not ran) |
// unreadable (a log failed to download, it may have run there) | not run (no job of its language's runners, or every
// such job printed passing files, for Python from the same directory, and not this one) | quiet (otherwise: a job
// ran a runner of its language without printing file names, e.g. `pytest -q`, xdist, a dot reporter).
// PR class: all ran | some ran (one ran, one confirmed not run or skipped) | ran, rest unknown (one ran, the rest quiet
// or unreadable) | none ran | quiet log | logs unavailable | no test job found.
function classify({ tests, match, testJobs, logsFailed, eligible, external }) {
  const status = Object.fromEntries(tests.map((t) => {
    const m = match[t.path];
    if (counts(m)) return [t.path, 'ran'];
    if (logsFailed) return [t.path, 'unreadable'];
    if (rank(m) === 2) return [t.path, 'skipped'];
    const py = t.runner === 'pytest'; const dir = path.posix.dirname(t.path).replace(/^\.$/, ''); // root, as listsFiles writes it
    const own = testJobs.filter((j) => j.runners.some((x) => PY_RUNNERS.includes(x) === py));
    const listed = (j) => (py ? j.lists.pyDirs.some((d) => sameDir(dir, d)) : j.lists.js);
    return [t.path, !own.length || own.every(listed) ? 'not run' : 'quiet'];
  }));
  const n = (s) => tests.filter((t) => status[t.path] === s).length;
  let cls;
  if (testJobs.length) {
    if (n('ran') === tests.length) cls = 'all ran';
    else if (n('ran')) cls = n('not run') + n('skipped') ? 'some ran' : 'ran, rest unknown';
    else cls = n('unreadable') ? 'logs unavailable' : n('quiet') ? 'quiet log' : 'none ran';
  } else if (logsFailed) cls = 'logs unavailable'; // a log we could not read may have been the test job
  else if (!eligible.length && external.length) cls = 'logs unavailable';
  else cls = 'no test job found';
  return { status, cls };
}

// ---------- one candidate ----------
async function examine(agent, c) {
  const [o, r] = c.repo.split('/');
  const out = { agent: agent.id, repo: c.repo, pr: c.number };
  let who = BOT[c.login];
  out.identified_by = 'author';
  if (!who) { // a person's login: read the issue for the app that opened it and the body
    const iss = await api(`repos/${o}/${r}/issues/${c.number}`, (j) => ({ login: j.user?.login, app: j.performed_via_github_app?.slug || null, body: j.body || '' }));
    if (iss.status !== 200) return { ...out, reason: `issue http ${iss.status}` };
    who = identify(iss.body);
    out.identified_by = BOT[iss.body.login] ? 'author' : APP[iss.body.app] ? `app ${iss.body.app}` : 'footer';
  }
  if (who !== agent.id) return { ...out, reason: `not this agent (${who || 'none'})` };
  const files = [];
  for (let page = 1; page <= 3; page++) {
    const res = await api(`repos/${o}/${r}/pulls/${c.number}/files?per_page=100&page=${page}`, (j) => j.map((f) => ({ filename: f.filename, status: f.status, changes: f.changes })));
    if (res.status !== 200) return { ...out, reason: `files http ${res.status}` };
    files.push(...res.body);
    if (res.body.length < 100) break;
  }
  const changed = files.filter((f) => ['added', 'modified', 'changed'].includes(f.status) || (f.status === 'renamed' && f.changes > 0))
    .map((f) => f.filename).filter((f) => !/(^|\/)node_modules\//.test(f));
  const jsC = changed.filter((f) => VITEST_FILE.test(f) || JEST_FILE.test(f));
  const pyC = changed.filter((f) => PYTEST_FILE.test(f));
  if (!jsC.length && !pyC.length) return { ...out, reason: 'no test file in diff' };

  const pr = await api(`repos/${o}/${r}/pulls/${c.number}`, (j) => ({ base: j.base?.sha, head: j.head?.sha, merged_at: j.merged_at }));
  if (pr.status !== 200) return { ...out, reason: `pull http ${pr.status}` };
  const { base: ref, head, merged_at } = pr.body;
  const tree = await api(`repos/${o}/${r}/git/trees/${ref}?recursive=1`, (j) => ({ truncated: j.truncated, cfgs: (j.tree || []).filter((t) => t.type === 'blob' && CFG.test(t.path)).map((t) => t.path) }));
  if (tree.status !== 200) return { ...out, reason: `tree http ${tree.status}` };
  const cfgs = tree.body.cfgs;

  const tests = [];
  for (const f of jsC) {
    const run = await jsRunner(o, r, ref, cfgs, f);
    if (run && (run.runner === 'vitest' ? VITEST_FILE : JEST_FILE).test(f)) tests.push({ path: f, ...run });
  }
  for (const f of pyC) { const run = await pyRunner(o, r, ref, cfgs, f); if (run) tests.push({ path: f, ...run }); }
  if (!tests.length) return { ...out, reason: 'no vitest/jest/pytest for the changed test files' };
  const runners = [...new Set(tests.map((t) => t.runner))];

  // CI at the head commit
  const runsRes = await api(`repos/${o}/${r}/actions/runs?head_sha=${head}&per_page=100`, (j) => ({ total: j.total_count, runs: (j.workflow_runs || []).map((w) => ({ id: w.id, name: w.name, event: w.event, status: w.status, conclusion: w.conclusion })) }));
  const checksRes = await api(`repos/${o}/${r}/commits/${head}/check-runs?per_page=100`, (j) => ({ checks: (j.check_runs || []).map((k) => ({ app: k.app?.slug, name: k.name, conclusion: k.conclusion })) }));
  const all = runsRes.body?.runs || [];
  const runs = all.filter((w) => w.event !== 'dynamic'); // `dynamic` is the agent's own session (Copilot), not CI
  const { external, otherChecks } = outsideChecks(checksRes.body?.checks || []);
  const jobs = [];
  for (const w of runs.filter((w) => !['action_required', 'skipped'].includes(w.conclusion))) {
    const jr = await api(`repos/${o}/${r}/actions/runs/${w.id}/jobs?per_page=100`, (j) => (j.jobs || []).map((x) => ({ id: x.id, name: x.name, conclusion: x.conclusion, steps: (x.steps || []).length, run: w.name })));
    jobs.push(...(jr.body || []));
  }
  const prio = (n) => (/test|pytest|jest|vitest|unit|spec/i.test(n) ? 0 : /\bci\b|check|build|verify|python|node/i.test(n) ? 1 : 2);
  const eligible = jobs.filter((x) => ['success', 'failure', 'cancelled', 'timed_out'].includes(x.conclusion)) // steps is often [] in the API even when the job ran
    .sort((a, b) => prio(`${a.run} ${a.name}`) - prio(`${b.run} ${b.name}`) || a.id - b.id);

  const match = {}; const testJobs = []; let logsTried = 0, logsFailed = 0;
  for (const j of eligible) {
    if (logsTried >= MAX_LOGS || tests.every((t) => counts(match[t.path]))) break;
    logsTried++;
    const lg = await jobLog(o, r, j.id);
    if (lg.status !== 200) { logsFailed++; continue; }
    const text = cleanLog(lg.text);
    // any runner counts: a repo whose config says jest can run vitest in CI, and the path is what we look for
    const seen = Object.keys(INVOKED).filter((k) => INVOKED[k].some((re) => re.test(text)));
    if (!seen.length) continue;
    const lines = text.split('\n');
    testJobs.push({ id: j.id, run: j.run, name: j.name, conclusion: j.conclusion, runners: seen, lists: listsFiles(lines) });
    for (const t of tests) {
      if (counts(match[t.path])) continue;
      const m = findPath(lines, t.path);
      if (rank(m) > rank(match[t.path])) match[t.path] = { job: j.id, ...m };
    }
  }
  const { status, cls } = classify({ tests, match, testJobs, logsFailed, eligible, external });
  for (const j of testJobs) j.lists = { js: j.lists.js, py: j.lists.py, py_dirs: j.lists.pyDirs.length };
  let why = null;
  if (cls === 'no test job found') {
    if (eligible.length) why = 'jobs ran, no runner output';
    else if (runs.length) why = 'runs, but no job ran';
    else {
      const wf = await api(`repos/${o}/${r}/actions/workflows?per_page=1`, (j) => ({ total: j.total_count })); // today's count, not the base's
      why = wf.body?.total ? 'workflows exist, none ran at the head' : 'no workflow in the repo';
    }
  }
  return {
    ...out, reason: 'kept', merged_at, head, runners,
    test_files: tests.map((t) => ({ path: t.path, runner: t.runner, config_at: t.at })),
    class: cls, no_test_job_why: why,
    ci: {
      agent_session_runs: all.length - runs.length, runs: runs.length, runs_by_conclusion: runs.reduce((a, w) => ((a[w.conclusion || w.status] = (a[w.conclusion || w.status] || 0) + 1), a), {}),
      external_checks: [...new Set(external.map((k) => k.app))], other_checks: otherChecks, jobs: jobs.length, jobs_eligible: eligible.length,
      logs_tried: logsTried, logs_failed: logsFailed, capped: eligible.length > logsTried && !tests.every((t) => counts(match[t.path])),
      test_jobs: testJobs,
    },
    file_status: status,
    evidence: Object.fromEntries(tests.map((t) => [t.path, match[t.path] || null])),
    base_only: tests.filter((t) => match[t.path]?.tier === 'base').length,
    merged_red: testJobs.some((j) => j.conclusion === 'failure'),
    merged_missing_test_job: cls === 'no test job found',
  };
}

// ---------- tables ----------
function tables(kept, cands) {
  const L = [];
  const agents = AGENTS.map((a) => a.id);
  L.push('## funnel (candidates drawn per agent)', '', '| agent | drawn | not this agent | examined | no test file | no runner | api error | kept |', '|---|---|---|---|---|---|---|---|');
  for (const a of [...agents, 'all']) {
    const cs = cands.filter((c) => a === 'all' || c.agent === a);
    const n = (f) => cs.filter(f).length;
    const other = n((c) => c.reason.startsWith('not this agent'));
    L.push(`| ${a} | ${cs.length} | ${other} | ${cs.length - other} | ${n((c) => c.reason === 'no test file in diff')} | ${n((c) => c.reason.startsWith('no vitest'))} | ${n((c) => /http/.test(c.reason))} | ${n((c) => c.reason === 'kept')} |`);
  }
  L.push('', '## class per agent', '', `| agent | kept | ${CLASSES.join(' | ')} | none ran / readable (all+some+none) | never ran in CI (none + no test job) |`, `|---|---|${CLASSES.map(() => '---').join('|')}|---|---|`);
  for (const a of [...agents, 'all']) {
    const ks = kept.filter((k) => a === 'all' || k.agent === a);
    const c = Object.fromEntries(CLASSES.map((x) => [x, ks.filter((k) => k.class === x).length]));
    const readable = c['all ran'] + c['some ran'] + c['none ran'];
    L.push(`| ${a} | ${ks.length} | ${CLASSES.map((x) => c[x]).join(' | ')} | ${c['none ran']}/${readable} | ${c['none ran'] + c['no test job found']}/${ks.length} |`);
  }
  L.push('', '## runner (a PR with two runners counts in both rows)', '', `| runner | kept | ${CLASSES.join(' | ')} |`, `|---|---|${CLASSES.map(() => '---').join('|')}|`);
  for (const rn of ['vitest', 'jest', 'pytest']) {
    const ks = kept.filter((k) => k.runners.includes(rn));
    L.push(`| ${rn} | ${ks.length} | ${CLASSES.map((x) => ks.filter((k) => k.class === x).length).join(' | ')} |`);
  }
  const files = kept.flatMap((k) => k.test_files.map((t) => ({ k, t, m: k.evidence[t.path] })));
  const inJob = files.filter(({ k }) => k.ci.test_jobs.length);
  const st = (s) => inJob.filter((f) => f.k.file_status[f.t.path] === s).length;
  const ranBy = (re) => inJob.filter((f) => f.k.file_status[f.t.path] === 'ran' && re.test(f.k.ci.test_jobs.find((j) => j.id === f.m.job)?.runners.join(' ') || '')).length;
  L.push('', '## files and evidence', '',
    `- changed test files in kept PRs: ${files.length}; in PRs with a test job: ${inJob.length} (ran ${st('ran')}, collected but all skipped ${st('skipped')}, quiet ${st('quiet')}, unreadable ${st('unreadable')}, not run ${st('not run')})`,
    `- ran files whose evidence job ran only playwright or unittest (no vitest/jest/pytest): ${ranBy(/^(playwright|unittest)( (playwright|unittest))?$/)}`,
    `- PRs with a file collected but all skipped: ${kept.filter((k) => Object.values(k.file_status).includes('skipped')).length}/${kept.length}`,
    `- of those, path found: full ${inJob.filter((f) => f.m?.tier === 'full').length}, suffix ${inJob.filter((f) => f.m?.tier === 'suffix').length}, file name only (not counted) ${inJob.filter((f) => f.m?.tier === 'base').length}, not found ${inJob.filter((f) => !f.m).length}`,
    `- counted matches: on a runner result line ${inJob.filter((f) => counts(f.m) && f.m.kind === 'result').length}, on an execution line (coverage row, stack frame) ${inJob.filter((f) => counts(f.m) && f.m.kind === 'exec').length}; path seen only on other lines, not counted: ${inJob.filter((f) => f.m && f.m.tier !== 'base' && f.m.kind === 'other').length}`,
    `- PRs merged with a failed test job: ${kept.filter((k) => k.merged_red).length}/${kept.length}; merged with no test job found: ${kept.filter((k) => k.merged_missing_test_job).length}/${kept.length}`,
    `- PRs with a workflow run waiting for approval (action_required): ${kept.filter((k) => k.ci.runs_by_conclusion.action_required).length}/${kept.length}; with no workflow run at the head: ${kept.filter((k) => !k.ci.runs).length}/${kept.length}`,
    `- PRs where the log cap stopped the search before every file matched: ${kept.filter((k) => k.ci.capped).length}/${kept.length}`,
    `- PRs with the agent's own session as a workflow run (event dynamic, not counted as CI): ${kept.filter((k) => k.ci.agent_session_runs).length}/${kept.length}`,
    `- PRs with an outside check from a CI app: ${kept.filter((k) => k.ci.external_checks.length).length}/${kept.length}; with other outside checks only (not CI): ${kept.filter((k) => !k.ci.external_checks.length && k.ci.other_checks?.length).length}/${kept.length}`,
    `- kept PRs identified by: ${Object.entries(kept.reduce((a, k) => ((a[`${k.agent} ${k.identified_by}`] = (a[`${k.agent} ${k.identified_by}`] || 0) + 1), a), {})).map(([k, v]) => `${k} ${v}`).join(', ')}`,
    '', '## why no test job was found', '', '| agent | no workflow in the repo | workflows exist, none ran at the head | runs, but no job ran | jobs ran, no runner output |', '|---|---|---|---|---|',
    ...[...AGENTS.map((a) => a.id), 'all'].map((a) => {
      const ks = kept.filter((k) => (a === 'all' || k.agent === a) && k.class === 'no test job found');
      return `| ${a} | ${['no workflow in the repo', 'workflows exist, none ran at the head', 'runs, but no job ran', 'jobs ran, no runner output'].map((w) => ks.filter((k) => k.no_test_job_why === w).length).join(' | ')} |`;
    }));
  return L.join('\n');
}
const readJsonl = (f) => fs.readFileSync(path.join(HERE, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// ---------- self-test of the offline parts: each case must be able to fail ----------
function selfTest() {
  const ok = (c, m) => { if (!c) { console.error('self-test FAIL:', m); process.exitCode = 1; } };
  ok(VITEST_FILE.test('src/a.test.ts') && !VITEST_FILE.test('src/__tests__/a.ts'), 'vitest naming');
  ok(JEST_FILE.test('src/__tests__/a.ts') && !JEST_FILE.test('src/a.test.mjs'), 'jest naming');
  ok(PYTEST_FILE.test('tests/test_a.py') && PYTEST_FILE.test('a_test.py') && !PYTEST_FILE.test('tests/conftest.py'), 'pytest naming');
  const log1 = cleanLog('﻿2026-11-20T10:11:12.1234567Z \x1b[32mPASS\x1b[39m \x1b[2msrc/\x1b[22m\x1b[1ma.test.ts\x1b[22m\n2026-11-20T10:11:12.2Z tests\\unit\\test_b.py::test_x PASSED\n x mytests/test_c.py');
  const lines = log1.split('\n');
  ok(findPath(lines, 'src/a.test.ts')?.tier === 'full', 'jest PASS line with colours');
  ok(findPath(lines, 'pkg/tests/unit/test_b.py')?.tier === 'suffix', 'windows path, monorepo prefix');
  ok(findPath(lines, 'tests/test_c.py')?.tier === 'base', 'no match inside another directory name');
  ok(findPath(lines, 'src/zzz.test.ts') === null, 'absent file');
  ok(INVOKED.pytest[0].test('==== test session starts ====') && !INVOKED.vitest.some((re) => re.test('added vitest@3.2.4')), 'invocation signatures');
  const py = (t) => INVOKED.pytest.some((re) => re.test(t));
  ok(py('532 passed in 23.55s') && py('==== 3 failed, 10 passed in 1.20s ====') && !py('  43 passed (3.8m)') && !py('Ran 12 tests in 0.5s'), 'pytest -q summary, not playwright or unittest');
  const li = (l) => listsFiles([l]);
  ok(li('tests/test_a.py ....F.   [ 40%]').py && li('[gw1] [ 10%] PASSED tests/test_a.py::test_x').py && !li('FAILED tests/test_a.py::test_x - AssertionError').py && !li('.......... [ 40%]').py, 'pytest lists passing files');
  ok(li(' ✓ src/a.test.ts (3 tests) 5ms').js && li('PASS src/__tests__/a.ts').js && !li(' Test Files  7 passed (7)').js, 'vitest and jest list passing files');
  ok(li('[gw1] [ 10%] PASSED tests/unit/test_a.py::test_x').pyDirs[0] === 'tests/unit' && sameDir('backend/tests/unit', 'tests/unit') && !sameDir('tests', 'tests_e2e') && !sameDir('tests', ''), 'pytest listed directories');
  const cp = ['copying tests/test_a.py -> pkg-0.1/tests', 'tests/test_b.py      104      8    92%', '    at fn (/w/src/c.test.ts:49:19)'];
  ok(findPath(cp, 'tests/test_a.py').kind === 'other' && !counts(findPath(cp, 'tests/test_a.py')) && counts(findPath(cp, 'tests/test_b.py')) && counts(findPath(cp, 'src/c.test.ts')), 'build copy lines do not count, coverage rows and stack frames do');
  // skipped tests did not run; Playwright and unittest -v lines do count
  const sk = ['tests/test_s.py sssss [ 75%]', 'tests/test_m.py ss.s [ 80%]', ' ↓ src/s.test.ts (1 test | 1 skipped)', 'tests/test_v.py::test_x SKIPPED (no db) [ 10%]'];
  ok(findPath(['tests/test_d.py sssss [ 27%]', '1.95s call     tests/test_d.py::test_x[a]'], 'tests/test_d.py').skipped && counts(findPath(['tests/test_e.py sss [ 27%]', 'tests/test_e.py ... [ 90%]'], 'tests/test_e.py')), 'a durations row is not a result; a later run is');
  ok(findPath(['tests/test_w.py sssss [ 27%]', 'tests/test_w.py::test_x[gpu]', '  /w/a.py:3: UserWarning: no gpu'], 'tests/test_w.py').skipped && counts(findPath(['tests/test_r.py ssssssss [ 30%]', 'ssssssss [ 31%]', '......s. [ 32%]'], 'tests/test_r.py')) && findPath(['tests/test_q.py ssssssss [ 30%]', 'tests/test_z.py .. [ 31%]'], 'tests/test_q.py').skipped, 'a warnings node id is not a result; a wrapped progress row is read on');
  ok(counts(findPath(['##[group]Run flake8 cl_ai test_cmd_ai.py --show-source', 'test_clear (test_cmd_ai.TestCLAI.test_clear) ... ok'], 'test_cmd_ai.py')), 'a unittest result behind a lint line that named the file first');
  ok(findPath(sk, 'tests/test_s.py').skipped && !counts(findPath(sk, 'tests/test_s.py')) && counts(findPath(sk, 'tests/test_m.py')) && findPath(sk, 'src/s.test.ts').skipped && findPath(sk, 'tests/test_v.py').skipped, 'all-skipped files are not ran');
  const pw = ['  ✓  1 [chromium] › e2e-tests/ai-chat.spec.ts:4:1 › chat opens (1.2s)', 'test_clear (test_cmd_ai.TestCLAI.test_clear) ... ok', 'test_db (pkg.tests.test_b.TestB.test_db) ... skipped \'no db\''];
  ok(INVOKED.playwright[0].test('Running 12 tests using 2 workers') && INVOKED.unittest[0].test('Ran 75 tests in 2.516s') && counts(findPath(pw, 'e2e-tests/ai-chat.spec.ts')) && counts(findPath(pw, 'test_cmd_ai.py')) && findPath(pw, 'pkg/tests/test_b.py').skipped && !findPath(['import tests.test_x failed'], 'tests/test_x.py'), 'playwright and unittest lines');
  // PR classes from fake jobs: each rule must be able to fail
  const T = (p, runner = 'pytest') => ({ path: p, runner });
  const J = (runners, lists) => ({ runners, lists: { js: false, pyDirs: [], ...lists } });
  const R = { tier: 'full', kind: 'result' };
  const cl = (x) => classify({ match: {}, testJobs: [], logsFailed: 0, eligible: [], external: [], ...x }).cls;
  ok(cl({ tests: [T('test_root.py')], testJobs: [J(['unittest'], { pyDirs: [''] })] }) === 'none ran', 'a root file against a root listing');
  ok(cl({ tests: [T('tests/test_a.py')], testJobs: [J(['pytest'])] }) === 'quiet log', 'quiet: pytest ran without printing file names');
  ok(cl({ tests: [T('tests/test_a.py')], testJobs: [J(['pytest'], { pyDirs: ['tests'] })] }) === 'none ran', 'none ran: pytest printed that directory, not this file');
  ok(cl({ tests: [T('src/a.test.ts', 'vitest')], testJobs: [J(['pytest'])] }) === 'none ran', 'none ran: the file\'s runner never ran');
  ok(cl({ tests: [T('tests/test_a.py'), T('tests/test_b.py')], match: { 'tests/test_a.py': R }, testJobs: [J(['pytest'], { pyDirs: ['tests'] })] }) === 'some ran', 'some ran: one ran, one confirmed not run');
  ok(cl({ tests: [T('tests/test_a.py'), T('tests/test_b.py')], match: { 'tests/test_a.py': R }, testJobs: [J(['pytest'])] }) === 'ran, rest unknown', 'one ran, the other quiet');
  ok(cl({ tests: [T('tests/test_a.py')], match: { 'tests/test_a.py': { ...R, skipped: true } }, testJobs: [J(['pytest'])] }) === 'none ran', 'all skipped counts as not ran');
  ok(cl({ tests: [T('tests/test_a.py')], testJobs: [J(['pytest'])], logsFailed: 1 }) === 'logs unavailable', 'an unreadable log blocks none ran');
  ok(cl({ tests: [T('a.test.ts', 'vitest')] }) === 'no test job found' && cl({ tests: [T('a.test.ts', 'vitest')], external: [{ app: 'circleci' }] }) === 'logs unavailable', 'no test job, or CI outside Actions');
  const oc = outsideChecks([{ app: 'circleci-checks', name: 'build' }, { app: 'gitguardian', name: 'GitGuardian Security Checks' }, { app: 'vercel', name: 'Vercel Preview Comments' }, { app: 'github-actions', name: 'test' }]);
  ok(oc.external.length === 1 && oc.otherChecks.join() === 'gitguardian,vercel', 'a secret scanner is not CI');
  ok(identify({ login: 'someone', app: 'claude', body: 'see https://chatgpt.com/codex/tasks/task_e_1' }) === 'claude-code' && identify({ login: 'someone', app: null, body: 'Applied from Codex Cloud task https://chatgpt.com/codex/tasks/task_e_1' }) === null && identify({ login: 'someone', app: 'chatgpt-codex-connector', body: '' }) === 'codex', 'author or app first, a Codex link alone is no one');
  ok(identify({ login: 'x', app: null, body: 'Summary\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n<!-- coderabbit -->\n## Summary by CodeRabbit\n' + 'x'.repeat(400) }) === 'claude-code' && identify({ login: 'x', app: null, body: 'Fix.\n\nGenerated with [Claude Code](https://claude.ai/code)' }) === 'claude-code' && identify({ login: 'x', app: null, body: 'Detects footers such as "Generated with [Claude Code](https://claude.com/claude-code)".' }) === null, 'the Claude Code footer is a line of its own, a review bot may append after it');
  console.log(process.exitCode ? 'self-test: failed' : 'self-test: 30 cases passed');
}

// ---------- main ----------
if (args.includes('--self-test')) selfTest();
else if (args.includes('--cached')) {
  console.log(tables(readJsonl('data.jsonl'), readJsonl('candidates.jsonl')));
} else {
  CACHE = arg('--cache-dir');
  if (!CACHE) { console.error('need --cache-dir <dir> (or --cached)'); process.exit(2); }
  for (const d of ['api', 'logs']) fs.mkdirSync(path.join(CACHE, d), { recursive: true });
  const deadline = Date.now() + Number(arg('--minutes', 90)) * 60e3;
  const pools = {};
  for (const a of AGENTS) { pools[a.id] = await drawPool(a); log(`${a.id}: pool ${pools[a.id].pool.length}`); }
  fs.writeFileSync(path.join(HERE, 'frame.json'), JSON.stringify(Object.fromEntries(AGENTS.map((a) => [a.id, pools[a.id].frame])), null, 1));
  const results = await Promise.all(AGENTS.map(async (a) => {
    const kept = [], cands = [];
    for (const [draw, c] of pools[a.id].pool.entries()) {
      // a candidate that turns out to be another agent's (or nobody's) PR does not use up the cap
      if (kept.length >= PER_AGENT || cands.filter((x) => !x.reason.startsWith('not this agent')).length >= MAX_EXAMINE || Date.now() > deadline) break;
      let res;
      try { res = await examine(a, c); } catch (e) { res = { agent: a.id, repo: c.repo, pr: c.number, reason: `error http ${String(e.message).slice(0, 60)}` }; }
      cands.push({ agent: a.id, draw, repo: c.repo, pr: c.number, reason: res.reason });
      if (res.reason === 'kept') { kept.push({ draw, ...res }); log(`${a.id}: kept ${kept.length} (${res.class})`); }
    }
    return { kept, cands };
  }));
  const kept = results.flatMap((x) => x.kept); const cands = results.flatMap((x) => x.cands);
  fs.writeFileSync(path.join(HERE, 'data.jsonl'), kept.map((k) => JSON.stringify(k)).join('\n') + '\n');
  fs.writeFileSync(path.join(HERE, 'candidates.jsonl'), cands.map((k) => JSON.stringify(k)).join('\n') + '\n');
  log(`api calls this run: ${calls}`);
  console.log(tables(kept, cands));
  if (!kept.length) { console.error('nothing kept: treat as a failure'); process.exit(1); }
}
