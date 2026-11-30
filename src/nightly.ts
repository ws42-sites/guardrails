import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

export const NIGHTLY_SCHEMA = 'guardrails.nightly/1';
export type FileStatus = 'passed' | 'failed' | 'skipped';

/** What the last full run did, kept so a merge-depth selection can tell whether the safety net still holds. */
export interface Nightly {
  schema: typeof NIGHTLY_SCHEMA; version: string; sha: string; recordedAt: string;
  green: boolean; partial: boolean;
  files: Record<string, FileStatus>; failing: string[];
  counts: { files: number; cases: number; passed: number; failed: number; skipped: number };
  inputsSha256: string;
}

// Reports come from CI artifacts, so they are untrusted: bounded in size and in number of cases.
export const MAX_INPUT_BYTES = 50 * 1024 * 1024;
export const MAX_CASES = 200_000;
const MAX_NAME = 1024;
const MAX_NIGHTLY_BYTES = 50 * 1024 * 1024;

export class NightlyError extends Error {}

const rank: Record<FileStatus, number> = { skipped: 0, passed: 1, failed: 2 };
const sha256 = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');
const sorted = <T>(xs: T[]): T[] => [...xs].sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));

/** A running tally of test files, shared by every parser. Worst status wins when a file shows up twice. */
class Tally {
  files = new Map<string, FileStatus>();
  cases = 0; passed = 0; failed = 0; skipped = 0;
  partial = false;

  /** One test file's result with its per-case counts. False once the case cap is hit: the caller stops reading. */
  add(file: string, status: FileStatus, n: { passed: number; failed: number; skipped: number }): boolean {
    const total = n.passed + n.failed + n.skipped;
    if (this.cases + total > MAX_CASES) { this.partial = true; return false; }
    this.cases += total; this.passed += n.passed; this.failed += n.failed; this.skipped += n.skipped;
    const old = this.files.get(file);
    if (old === undefined || rank[status] > rank[old]) this.files.set(file, status);
    return true;
  }
}

/** True when a relative path leaves its folder. A file called "..x" is inside; only ".." and "../..." are outside. */
export const isOutside = (rel: string): boolean => rel === '..' || rel.startsWith('../') || isAbsolute(rel);

/** Repo-relative, forward-slashed. A path outside the repo is kept as given, so it can never match a repo test by accident. */
export function normalizeTestPath(cwd: string, name: string): string {
  if (name.length > MAX_NAME || name.includes('\0')) throw new NightlyError(`a test file name is too long or contains a NUL byte`);
  let n = name.replace(/\\/g, '/');
  if (isAbsolute(name) || /^[A-Za-z]:\//.test(n)) {
    const rel = relative(cwd, name).replace(/\\/g, '/');
    if (rel && !isOutside(rel)) n = rel;
  }
  return n.replace(/^(\.\/)+/, '');
}

const ASSERT_BAD = new Set(['failed']);
const ASSERT_SKIP = new Set(['pending', 'skipped', 'todo', 'disabled']);

/** Vitest and Jest JSON reporters: testResults[].name, .status and .assertionResults[].status. */
function readJsonReport(cwd: string, text: string, t: Tally): void {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { throw new NightlyError('not valid JSON'); }
  const results = (doc as { testResults?: unknown } | null)?.testResults;
  if (!Array.isArray(results)) throw new NightlyError('no testResults array: this is not a Vitest or Jest JSON report');
  if (!results.length) throw new NightlyError('testResults is empty: a run that tested nothing cannot be a green nightly');
  for (const r of results) {
    if (!r || typeof r !== 'object' || typeof (r as { name?: unknown }).name !== 'string') throw new NightlyError('a testResults entry has no name');
    const entry = r as { name: string; status?: unknown; assertionResults?: unknown };
    const file = normalizeTestPath(cwd, entry.name);
    const asserts = Array.isArray(entry.assertionResults) ? entry.assertionResults : [];
    let anyFailed = entry.status === 'failed', anyPassed = false, anySkipped = false;
    const n = { passed: 0, failed: 0, skipped: 0 };
    for (const a of asserts) {
      const s = (a as { status?: unknown } | null)?.status;
      if (typeof s !== 'string') throw new NightlyError(`${file}: an assertionResults entry has no status`);
      if (ASSERT_BAD.has(s)) { anyFailed = true; n.failed++; } else if (ASSERT_SKIP.has(s)) { anySkipped = true; n.skipped++; } else { anyPassed = true; n.passed++; }
    }
    // A suite that crashed before running any test has status failed and no assertions: still a failure.
    const status: FileStatus = anyFailed ? 'failed' : anyPassed || !anySkipped ? 'passed' : 'skipped';
    // A file with no assertion rows (a suite that crashed) still counts as one case.
    if (!asserts.length) n[status === 'failed' ? 'failed' : 'passed']++;
    if (!t.add(file, status, n)) return;
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string): string => s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,4});/gi, (m, e: string) => {
  if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? m;
  const cp = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m;
});

interface Tag { name: string; attrs: Record<string, string>; closing: boolean; selfClosing: boolean; end: number }

/** One tag starting at the "<" in `s[at]`. Linear scan, no regex backtracking; throws on an unterminated tag or quote. */
function readTag(s: string, at: number): Tag {
  let i = at + 1;
  const closing = s[i] === '/';
  if (closing) i++;
  const start = i;
  while (i < s.length && !/[\s/>]/.test(s[i])) i++;
  const name = s.slice(start, i);
  const attrs: Record<string, string> = {};
  for (;;) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) throw new NightlyError('an XML tag is never closed');
    if (s[i] === '>') return { name, attrs, closing, selfClosing: false, end: i + 1 };
    if (s[i] === '/') {
      if (s[i + 1] !== '>') throw new NightlyError('malformed XML tag');
      return { name, attrs, closing, selfClosing: true, end: i + 2 };
    }
    const k = i;
    while (i < s.length && !/[\s=/>]/.test(s[i])) i++;
    const key = s.slice(k, i);
    while (i < s.length && /\s/.test(s[i])) i++;
    if (!key || s[i] !== '=') throw new NightlyError('malformed XML attribute');
    i++;
    while (i < s.length && /\s/.test(s[i])) i++;
    const q = s[i];
    if (q !== '"' && q !== "'") throw new NightlyError('an XML attribute value is not quoted');
    const close = s.indexOf(q, i + 1);
    if (close < 0) throw new NightlyError('an XML attribute value is never closed');
    attrs[key] = decode(s.slice(i + 1, close));
    i = close + 1;
  }
}

/** Python modules in a dotted classname (pytest's xunit2 has no file attribute): "tests.test_a.TestA" -> tests/test_a.py when it exists. */
function pythonModule(cwd: string, dotted: string): string | null {
  const parts = dotted.split('.');
  for (let n = parts.length; n > 0; n--) {
    const f = `${parts.slice(0, n).join('/')}.py`;
    if (existsSync(resolve(cwd, f))) return f;
  }
  return null;
}

/** JUnit XML (pytest, go-junit-report, cargo-nextest, jest-junit): a testcase fails on a failure or error child, skips on skipped. */
function readJUnit(cwd: string, text: string, t: Tally): void {
  const suiteFiles: (string | undefined)[] = [];
  interface Case { file: string; status: FileStatus }
  let current = null as Case | null;
  let sawCase = false;
  const finish = (): boolean => {
    if (!current) return true;
    const c = current;
    current = null;
    return t.add(c.file, c.status, { passed: +(c.status === 'passed'), failed: +(c.status === 'failed'), skipped: +(c.status === 'skipped') });
  };
  const begin = (attrs: Record<string, string>): void => {
    const raw = attrs.file ?? suiteFiles[suiteFiles.length - 1] ?? attrs.classname;
    if (!raw) throw new NightlyError('a testcase has no file, classname or enclosing testsuite file');
    const py = !attrs.file && !raw.includes('/') && !raw.includes('\\') && raw.includes('.') ? pythonModule(cwd, raw) : null;
    current = { file: normalizeTestPath(cwd, py ?? raw), status: 'passed' };
    sawCase = true;
  };
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt < 0) break;
    if (text.startsWith('<!--', lt)) { const e = text.indexOf('-->', lt + 4); if (e < 0) throw new NightlyError('an XML comment is never closed'); i = e + 3; continue; }
    if (text.startsWith('<![CDATA[', lt)) { const e = text.indexOf(']]>', lt + 9); if (e < 0) throw new NightlyError('a CDATA section is never closed'); i = e + 3; continue; }
    if (text[lt + 1] === '?' || text[lt + 1] === '!') { const e = text.indexOf('>', lt); if (e < 0) throw new NightlyError('an XML declaration is never closed'); i = e + 1; continue; }
    const tag = readTag(text, lt);
    i = tag.end;
    if (tag.name === 'testsuite') {
      if (tag.closing) suiteFiles.pop(); else if (!tag.selfClosing) suiteFiles.push(tag.attrs.file);
    } else if (tag.name === 'testcase') {
      if (tag.closing) { if (!finish()) return; } else {
        begin(tag.attrs);
        if (tag.selfClosing && !finish()) return;
      }
    } else if (current && !tag.closing && (tag.name === 'failure' || tag.name === 'error')) {
      current.status = 'failed';
    } else if (current && !tag.closing && tag.name === 'skipped' && current.status === 'passed') {
      current.status = 'skipped';
    }
  }
  if (current) throw new NightlyError('a testcase is never closed');
  if (!sawCase) throw new NightlyError('no testcase elements: a run that tested nothing cannot be a green nightly');
}

function readOne(cwd: string, text: string, t: Tally): void {
  const body = text.replace(/^\uFEFF/, '').trimStart();
  if (body.startsWith('{')) readJsonReport(cwd, body, t);
  else if (body.startsWith('<')) readJUnit(cwd, body, t);
  else throw new NightlyError('neither JSON nor XML');
}

export interface RecordOptions { cwd: string; inputs: string[]; sha: string; now: Date }

/** Builds the nightly status from report files, or throws NightlyError and builds nothing. */
export function buildNightly(opts: RecordOptions, version = ''): Nightly {
  if (!opts.inputs.length) throw new NightlyError('no results file was given (--results <file>...)');
  if (Number.isNaN(opts.now.getTime())) throw new NightlyError('the clock gave no valid time');
  const t = new Tally();
  const hashes: string[] = [];
  let bytes = 0;
  for (const input of opts.inputs) {
    if (t.partial) break;
    const path = resolve(opts.cwd, input);
    let size: number;
    try { size = statSync(path).size; } catch { throw new NightlyError(`${input}: cannot be read`); }
    bytes += size;
    if (size > MAX_INPUT_BYTES || bytes > MAX_INPUT_BYTES) { t.partial = true; break; }
    const buf = readFileSync(path);
    hashes.push(sha256(buf));
    try { readOne(opts.cwd, buf.toString('utf8'), t); }
    catch (e) { throw new NightlyError(`${input}: ${e instanceof NightlyError ? e.message : 'cannot be read'}`); }
  }
  const files = Object.fromEntries(sorted([...t.files.keys()]).map((f) => [f, t.files.get(f) as FileStatus]));
  const failing = Object.keys(files).filter((f) => files[f] === 'failed');
  return {
    schema: NIGHTLY_SCHEMA, version, sha: opts.sha, recordedAt: opts.now.toISOString(),
    // A cut-short read proves nothing about the tests it never saw, and a run where nothing passed (all skipped) proves nothing either.
    green: !t.partial && failing.length === 0 && t.passed > 0, partial: t.partial,
    files, failing,
    counts: { files: t.files.size, cases: t.cases, passed: t.passed, failed: t.failed, skipped: t.skipped },
    inputsSha256: sha256(sorted(hashes).join('\n')),
  };
}

/** The commit to record: --sha (expanded when git knows it) or HEAD. Only full hex ids are accepted. */
export function resolveSha(cwd: string, given?: string): string {
  const run = (ref: string): string | null => {
    try { return execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
  };
  const full = (s: string | null): s is string => !!s && /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(s);
  if (given === undefined) {
    const head = run('HEAD');
    if (!full(head)) throw new NightlyError('cannot read HEAD; pass --sha <full commit id>');
    return head.toLowerCase();
  }
  if (!/^[0-9a-f]{7,64}$/i.test(given)) throw new NightlyError('--sha must be a hexadecimal commit id');
  const resolved = run(given);
  if (full(resolved)) return resolved.toLowerCase();
  if (full(given)) return given.toLowerCase();
  throw new NightlyError('--sha is not a commit this repository knows, and is not a full id');
}

const isIso = (s: unknown): s is string => typeof s === 'string' && s.length <= 40 && !Number.isNaN(Date.parse(s));
const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;

/**
 * Reads a guardrails.nightly/1 file's text. Null means unusable (missing, too big, not this format, or shaped wrong):
 * the caller must then treat the nightly as not checked. Never throws.
 */
export function readNightly(raw: string | null | undefined): Nightly | null {
  if (typeof raw !== 'string' || raw.length > MAX_NIGHTLY_BYTES) return null;
  let d: unknown;
  try { d = JSON.parse(raw); } catch { return null; }
  if (!d || typeof d !== 'object') return null;
  const n = d as Record<string, unknown>;
  const c = n.counts as Record<string, unknown> | null;
  if (n.schema !== NIGHTLY_SCHEMA || typeof n.sha !== 'string' || !/^[0-9a-f]{40,64}$/i.test(n.sha) || !isIso(n.recordedAt)) return null;
  if (typeof n.green !== 'boolean' || typeof n.partial !== 'boolean' || typeof n.version !== 'string' || typeof n.inputsSha256 !== 'string') return null;
  if (!c || typeof c !== 'object' || !(['files', 'cases', 'passed', 'failed', 'skipped'] as const).every((k) => isCount(c[k]))) return null;
  if (!n.files || typeof n.files !== 'object' || Array.isArray(n.files) || !Array.isArray(n.failing)) return null;
  const files = n.files as Record<string, unknown>;
  for (const [f, s] of Object.entries(files)) if (f.length > MAX_NAME || (s !== 'passed' && s !== 'failed' && s !== 'skipped')) return null;
  if (!n.failing.every((f) => typeof f === 'string' && files[f] === 'failed')) return null;
  // A file claiming green while any test is failed or a read was partial is inconsistent: do not trust it.
  const failedInFiles = Object.values(files).some((s) => s === 'failed');
  if (n.green && (failedInFiles || n.partial || n.failing.length || c.passed === 0)) return null;
  return n as unknown as Nightly;
}
