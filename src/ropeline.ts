import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import type { GuardrailsConfig } from './config.js';
import type { TestCase } from './inventory.js';
import { filesAt, fingerprint, isAlwaysSkipped } from './util.js';

/**
 * Tests in Rust, Python and Go are read by the ropeline binary (the Rust engine), which never runs
 * them. Guardrails finds the binary itself, so there is nothing to configure: the npm platform
 * package installed alongside it, then `ropeline` on PATH. ROPELINE_BINARY overrides both, as it
 * does for the ropeline launcher. Without a binary these languages stay unread and CHECK-1 says so.
 */
export const BRIDGED = { rust: 'Rust', python: 'Python', go: 'Go' } as const;
export type Bridged = keyof typeof BRIDGED;

/** Where each language's runner names a test: pytest node IDs and Rust paths use ::, go test uses /. */
const SEPARATOR: Record<Bridged, string> = { rust: '::', python: '::', go: '/' };
const FORMAT = 'ropeline.tests/1';
const TIMEOUT_MS = 120_000;
/** ropeline leaves out files over this size, as its indexer does. */
const MAX_FILE_BYTES = 1_000_000;

/** Folders ropeline's walk never enters (capture.rs TEST_SKIP), so a test file under one is silently unread. */
const SKIPPED_FOLDERS = new Set(['node_modules', '.venv', 'venv', 'vendor', '__pycache__']);

/** The test files ropeline reads, by each runner's own convention (mirrors ropeline's test_language). */
export function bridgedLanguage(path: string): Bridged | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (name.endsWith('.rs')) return 'rust';
  if (/^test_.*\.py$|.*_test\.py$/.test(name)) return 'python';
  if (/^[^_.].*_test\.go$/.test(name) && !path.split('/').includes('testdata')) return 'go';
  return null;
}

const executable = (dir: string, name: string): string | null => {
  for (const candidate of process.platform === 'win32' ? [`${name}.exe`] : [name]) {
    const file = join(dir, candidate);
    if (existsSync(file) && statSync(file).isFile()) return file;
  }
  return null;
};

/** The ropeline binary to use, or null when none is installed. Nothing is downloaded. */
export function ropelineBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.ROPELINE_BINARY) return existsSync(env.ROPELINE_BINARY) ? env.ROPELINE_BINARY : null;
  try {
    const pkg = createRequire(import.meta.url).resolve(`@ws42ca/ropeline-${process.platform}-${process.arch}/package.json`);
    const bin = executable(join(dirname(pkg), 'bin'), 'ropeline');
    if (bin) return bin;
  } catch {
    // The platform package is optional; fall through to PATH.
  }
  // Only absolute entries: a relative one (".", "bin") would resolve inside the repo being checked.
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter).filter((d) => d && isAbsolute(d))) {
    const bin = executable(dir, 'ropeline');
    if (bin) return bin;
  }
  return null;
}

export interface RopelineTest {
  title: string;
  suites: string[];
  line: number;
  spec: string | null;
  spec_source: 'title' | 'doc' | 'name' | 'suite' | null;
  assertions: number;
  matchers: string[];
  each: boolean;
  /** Disabled (#[ignore], t.Skip, pytest skip, cfg'd out) or focused: the binary prints both. */
  skipped?: boolean;
  focused?: boolean;
  /** Rows of a literal parametrize list or Go table, when the binary counts them. */
  cases?: number | null;
  hash: string;
}
export interface RopelineFile { path: string; language: string; syntax_error: boolean; truncated: boolean; tests: RopelineTest[] }

export interface BridgeRead {
  byFile: Record<string, TestCase[]>;
  language: Record<string, Bridged>;
  /** Files whose counts may be short, with why. */
  partial: Record<string, string>;
  /** Candidates ropeline does not read at all (over its size cap, or in a dot-folder). */
  unread: string[];
}

/**
 * A spec ID ropeline decoded from a function name is a guess (`test_utf8_16_bytes` reads as UTF8-16),
 * so one that is not a known spec counts as untagged rather than malformed or unknown.
 */
function toCase(t: RopelineTest, language: Bridged, cfg: GuardrailsConfig): TestCase {
  const pattern = new RegExp(cfg.specs.idPattern);
  let specId: string | null = null;
  let malformedId: string | null = null;
  if (t.spec && t.spec_source === 'name') specId = pattern.test(t.spec) && cfg.specs.items[t.spec] ? t.spec : null;
  else if (t.spec) (pattern.test(t.spec) ? (specId = t.spec) : (malformedId = t.spec));
  return { title: [...t.suites, t.title].join(SEPARATOR[language]), specId, malformedId, line: t.line, expects: t.assertions, matchers: t.matchers, each: t.each, ...(typeof t.cases === 'number' ? { cases: t.cases } : {}), skipped: t.skipped === true, focused: t.focused === true, hash: t.hash };
}

/** One raw `ropeline tests` read, with every field the binary prints (spec_source included). */
export function runRopeline(bin: string, folder: string): RopelineFile[] {
  const node = /\.[cm]?js$/.test(bin);
  const out = execFileSync(node ? process.execPath : bin, [...(node ? [bin] : []), 'tests', folder], {
    encoding: 'utf8', maxBuffer: 256 << 20, timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const json = JSON.parse(out) as { format?: string; truncated?: boolean; files?: RopelineFile[] };
  if (json.format !== FORMAT) throw new Error(`ropeline printed format ${String(json.format)}, expected ${FORMAT}`);
  // Output the binary cut short lists only some of the tests, so counts built from it would look like deletions.
  // The key is additive: older binaries leave it out.
  if (json.truncated === true) throw new Error('ropeline output was truncated (too large), so the tests it listed are incomplete');
  return json.files ?? [];
}

/**
 * ropeline only lists files that hold tests, so a missing file usually just has none. The two
 * cases where it never looked are knowable from here: too large, or under a dot-folder.
 */
function unreadBy(cwd: string, wanted: Set<string>): string[] {
  return [...wanted].filter((f) =>
    f.split('/').slice(0, -1).some((part) => part.startsWith('.') || SKIPPED_FOLDERS.has(part)) || (statSync(join(cwd, f), { throwIfNoEntry: false })?.size ?? 0) > MAX_FILE_BYTES);
}

function collect(files: RopelineFile[], wanted: Set<string>, cfg: GuardrailsConfig, unread: string[]): BridgeRead {
  const read: BridgeRead = { byFile: {}, language: {}, partial: {}, unread };
  for (const f of unread) {
    const language = bridgedLanguage(f);
    if (language) read.language[f] = language;
    read.partial[f] = f.split('/').slice(0, -1).some((part) => SKIPPED_FOLDERS.has(part) && !part.startsWith('.'))
      ? 'not read by ropeline (inside a vendor, venv, node_modules or __pycache__ folder)'
      : 'not read by ropeline (over 1 MB, or in a dot-folder)';
  }
  for (const f of files) {
    const language = bridgedLanguage(f.path);
    if (!language || !wanted.has(f.path)) continue;
    read.language[f.path] = language;
    if (f.tests.length) read.byFile[f.path] = f.tests.map((t) => toCase(t, language, cfg));
    if (f.truncated) read.partial[f.path] = 'part of the file nests too deeply to read';
    else if (f.syntax_error) read.partial[f.path] = 'part of the file did not parse';
  }
  return read;
}

// The binary's output is cached; turning it into test cases uses the current config every time,
// so a spec added in a long-running MCP server is credited without touching the tests.
const memo = new Map<string, RopelineFile[] | { error: string }>();
const stamp = (cwd: string, files: string[]): string =>
  fingerprint(...files.map((f) => {
    const s = statSync(join(cwd, f), { throwIfNoEntry: false });
    return `${f}:${s?.size ?? -1}:${s?.mtimeMs ?? -1}`;
  }));

/**
 * The Rust, Python and Go tests among `files`, read by ropeline. Null when there are none or no
 * binary is installed; `{ error }` when the binary failed, which CHECK-1 reports.
 */
export function readBridged(cwd: string, cfg: GuardrailsConfig, files: string[]): BridgeRead | { error: string } | null {
  const candidates = files.filter((f) => bridgedLanguage(f));
  const bin = candidates.length ? ropelineBinary() : null;
  if (!bin) return null;
  const key = `${bin}\0${cwd}\0${stamp(cwd, candidates)}`;
  let raw = memo.get(key);
  if (!raw) {
    try {
      raw = runRopeline(bin, cwd);
    } catch (e) {
      raw = { error: (e as Error).message.split('\n')[0] };
    }
    // Only the latest read per binary and folder is worth keeping: an edit changes the stamp, so older entries are dead weight.
    const scope = key.slice(0, key.lastIndexOf('\0') + 1);
    for (const k of memo.keys()) if (k.startsWith(scope)) memo.delete(k);
    memo.set(key, raw);
  }
  if ('error' in raw) return raw;
  const wanted = new Set(candidates);
  return collect(raw, wanted, cfg, unreadBy(cwd, wanted));
}

/**
 * The same, for the files as they were at `ref`: their bytes are copied out of git into a temp
 * folder (one `git cat-file --batch`, no checkout) and ropeline reads that folder.
 */
export function readBridgedAt(cwd: string, cfg: GuardrailsConfig, ref: string): BridgeRead | { error: string } | null {
  // The same files listFiles offers at head, so base and head compare like with like.
  const candidates = filesAt(cwd, ref).filter((f) => bridgedLanguage(f) && !f.includes('\n') && !isAlwaysSkipped(f));
  const bin = candidates.length ? ropelineBinary() : null;
  if (!bin) return null;
  const tmp = mkdtempSync(join(tmpdir(), 'guardrails-ropeline-'));
  try {
    const out = execFileSync('git', ['cat-file', '--batch'], { cwd, input: candidates.map((f) => `${ref}:${f}\n`).join(''), maxBuffer: 1 << 30 });
    let at = 0;
    const made = new Set<string>();
    let copied = 0;
    for (const f of candidates) {
      const end = out.indexOf(0x0a, at);
      const header = out.subarray(at, end).toString('utf8').split(' ');
      at = end + 1;
      if (header[1] !== 'blob') continue;
      const size = Number(header[2]);
      const bytes = out.subarray(at, at + size);
      at += size + 1;
      // A Rust file with no attribute and no "test" anywhere cannot hold a test, so it is not worth a copy and a parse.
      if (f.endsWith('.rs') && !bytes.includes('#[') && !bytes.includes('test')) continue;
      const folder = dirname(join(tmp, f));
      if (!made.has(folder)) { mkdirSync(folder, { recursive: true }); made.add(folder); }
      writeFileSync(join(tmp, f), bytes);
      copied++;
    }
    const wanted = new Set(candidates);
    // Nothing worth reading at base: skip the binary.
    if (!copied) return collect([], wanted, cfg, unreadBy(tmp, wanted));
    return collect(runRopeline(bin, tmp), wanted, cfg, unreadBy(tmp, wanted));
  } catch (e) {
    return { error: (e as Error).message.split('\n')[0] };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** How to tag a test with its spec in each bridged language (the TEST-1 hint). */
export const TAG_HINT: Record<Bridged, string> = {
  rust: 'Add a "/// CORE-01 ..." doc comment above it, or name it like core_01_adds',
  python: 'Start its docstring with the ID ("""CORE-01 ..."""), or name it like test_core_01_adds',
  go: 'Add a "// CORE-01 ..." comment above it, title the subtest t.Run("CORE-01 ...", ...), or name it like TestCORE_01_adds',
};
