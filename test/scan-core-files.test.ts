import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { digestOf, readScan, scanRepo, writeScan } from '../src/scan/index.js';
import { MAX_FILE_BYTES } from '../src/scan/evidence.js';
import { PROPOSALS_FILE, PROPOSALS_FORMAT, sha256, type ScanFile } from '../src/scan/schema.js';
import { listFiles } from '../src/util.js';
import { repo } from './helpers/repo.js';
import { fake, linkDir, lockDraft, specDraft } from './helpers/scan-core.js';

const produce = (dir: string) => scanRepo(dir, { producers: [fake('fake', [specDraft('A-1'), lockDraft('docs/**')])] });
const read = (dir: string, rel: string) => readFileSync(join(dir, rel), 'utf8');

describe('SCAN-01 scan writes a stable proposals file with evidence and never reads outside the project', () => {
  it('SCAN-01 writeScan returns a digest equal to the sha256 of the written bytes', () => {
    const r = repo().commit();
    const { path, digest } = writeScan(r.dir, produce(r.dir));
    expect(path).toBe(PROPOSALS_FILE);
    expect(digest).toBe(sha256(readFileSync(join(r.dir, PROPOSALS_FILE), 'utf8')));
    expect(read(r.dir, PROPOSALS_FILE).endsWith('\n')).toBe(true);
    expect(readScan(r.dir)?.digest).toBe(digest);
  });

  it('SCAN-01 two scans of an unchanged repo write byte-identical files with the same digest', () => {
    const r = repo().commit();
    const first = writeScan(r.dir, produce(r.dir));
    const bytes = read(r.dir, PROPOSALS_FILE);
    const second = writeScan(r.dir, produce(r.dir));
    expect(second.digest).toBe(first.digest);
    expect(read(r.dir, PROPOSALS_FILE)).toBe(bytes);
    expect(digestOf(bytes)).toBe(first.digest);
  });

  it('SCAN-01 writeScan creates a .gitignore listing proposals.json and never duplicates the line', () => {
    const r = repo().commit();
    writeScan(r.dir, produce(r.dir));
    writeScan(r.dir, produce(r.dir));
    expect(read(r.dir, '.guardrails/.gitignore')).toBe('proposals.json\n');
  });

  it('SCAN-01 writeScan appends to an existing .gitignore without a trailing newline and respects CRLF', () => {
    const r = repo({ '.guardrails/.gitignore': 'cache.tmp' }).commit();
    writeScan(r.dir, produce(r.dir));
    expect(read(r.dir, '.guardrails/.gitignore')).toBe('cache.tmp\nproposals.json\n');
    const crlf = repo({ '.guardrails/.gitignore': 'proposals.json\r\nother\r\n' }).commit();
    writeScan(crlf.dir, produce(crlf.dir));
    expect(read(crlf.dir, '.guardrails/.gitignore')).toBe('proposals.json\r\nother\r\n');
  });

  it('SCAN-01 listFiles no longer lists proposals.json once the scan is written', () => {
    const r = repo().commit();
    writeScan(r.dir, produce(r.dir));
    const files = listFiles(r.dir);
    expect(files).not.toContain(PROPOSALS_FILE);
    expect(files).toContain('.guardrails/.gitignore');
    expect(readdirSync(join(r.dir, '.guardrails'))).toContain('proposals.json');
  });

  it('SCAN-01 readScan returns null when nothing was scanned and round-trips a written scan', () => {
    const r = repo().commit();
    expect(readScan(r.dir)).toBeNull();
    const file = produce(r.dir);
    writeScan(r.dir, file);
    expect(readScan(r.dir)?.file).toEqual(file);
  });

  it('SCAN-01 readScan throws a plain error for invalid JSON', () => {
    const r = repo({ [PROPOSALS_FILE]: '{ not json' });
    expect(() => readScan(r.dir)).toThrow(/is not valid JSON.*guardrails scan/);
  });

  it('SCAN-01 readScan throws a plain error for a wrong format', () => {
    const empty: ScanFile = { format: PROPOSALS_FORMAT, revision: 'r', partial: false, notes: [], proposals: [], skipped: [] };
    const r = repo({ [PROPOSALS_FILE]: JSON.stringify({ ...empty, format: 'guardrails.proposals/9' }) });
    expect(() => readScan(r.dir)).toThrow(/not a valid guardrails.proposals\/1 file/);
    r.write({ [PROPOSALS_FILE]: JSON.stringify([]) });
    expect(() => readScan(r.dir)).toThrow(/not a valid/);
  });

  it('SCAN-01 readScan throws a plain error for a tampered proposal id', () => {
    const r = repo().commit();
    writeScan(r.dir, produce(r.dir));
    const raw = JSON.parse(read(r.dir, PROPOSALS_FILE)) as ScanFile;
    expect(raw.proposals.length).toBeGreaterThan(0);
    const [first] = raw.proposals;
    if (first) first.id = 'p-000000000000';
    writeFileSync(join(r.dir, PROPOSALS_FILE), JSON.stringify(raw));
    expect(() => readScan(r.dir)).toThrow(/not a valid/);
  });

  it('SCAN-01 readScan throws when the proposals file is over 1 MB', () => {
    const r = repo({ [PROPOSALS_FILE]: ' '.repeat(MAX_FILE_BYTES + 1) });
    expect(() => readScan(r.dir)).toThrow(/not a plain file under 1 MB/);
  });

  it('SCAN-01 writeScan refuses when .guardrails is a symlink or junction pointing outside the repo', () => {
    const r = repo().commit();
    const out = join(tmpdir(), `guardrails-scan-out-${process.pid}`);
    mkdirSync(out, { recursive: true });
    linkDir(out, join(r.dir, '.guardrails'));
    expect(() => writeScan(r.dir, produce(r.dir))).toThrow(/refusing to write/);
    expect(readdirSync(out)).toEqual([]);
  });

  it('SCAN-01 writeScan refuses when .guardrails/proposals.json is a folder', () => {
    const r = repo({ '.guardrails/proposals.json/keep.txt': 'x' }).commit();
    expect(() => writeScan(r.dir, produce(r.dir))).toThrow(/not a plain file/);
    expect(read(r.dir, '.guardrails/proposals.json/keep.txt')).toBe('x');
  });
});
