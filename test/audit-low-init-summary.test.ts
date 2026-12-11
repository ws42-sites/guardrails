import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detect } from '../src/detect.js';
import { init, type InitNotes } from '../src/init.js';
import { describeDetection } from '../src/summary.js';
import { fresh } from './helpers/fresh-repo.js';
import { finishInstalled } from './helpers/installed.js';

const LF = String.fromCharCode(10);
const PKG = `{"name":"demo","version":"1.0.0"}${LF}`;

beforeEach(() => { vi.stubEnv('GUARDRAILS_AGENT', ''); });
afterEach(() => { vi.unstubAllEnvs(); });

async function summary(files: Record<string, string>) {
  const dir = fresh(files);
  // A path that does not exist means no reader is installed, whatever this machine has on PATH.
  vi.stubEnv('ROPELINE_BINARY', join(dir, 'no-such-ropeline'));
  const notes: InitNotes = { remedies: [] };
  init({ cwd: dir, owner: '@o', notes });
  return { dir, done: await finishInstalled({ cwd: dir, knip: false, detection: notes.detection }) };
}

describe('INIT-02 the summary says when Python, Go or Rust tests are not read', () => {
  it('INIT-02 names the unread test files under What is NOT protected, and stays quiet when there are none', async () => {
    const py = await summary({ 'pyproject.toml': `[project]${LF}name = "demo"${LF}`, 'src/m.py': `def f(): return 1${LF}`, 'tests/test_m.py': `def test_f(): assert 1${LF}` });
    const go = await summary({ 'go.mod': `module example.com/demo${LF}`, 'a.go': `package a${LF}`, 'a_test.go': `package a${LF}` });
    const js = await summary({ 'package.json': PKG, 'src/a.ts': `export const a = 1;${LF}` });
    const pick = (lines: string[]) => lines.filter((l) => /not read/.test(l));
    expect({ py: pick(py.done.lines), go: pick(go.done.lines), js: pick(js.done.lines) }).toEqual({
      py: [expect.stringMatching(/^- 1 Python test file not read.*ropeline/)],
      go: [expect.stringMatching(/^- 1 Go test file not read.*ropeline/)],
      js: [],
    });
  }, 90_000);
});

describe('INIT-02 detection says when it had to guess the source folder', () => {
  it('INIT-02 a flat layout is reported as no source folder found, in detection and in the summary', async () => {
    const flat = await summary({ 'go.mod': `module example.com/demo${LF}`, 'a.go': `package a${LF}` });
    const sourceLine = (dir: string) => describeDetection(detect(dir)).find((l) => l.startsWith('Source folders')) ?? '';
    const withSrc = fresh({ 'package.json': PKG, 'src/a.ts': `export const a = 1;${LF}` });
    expect({
      flatLine: sourceLine(flat.dir).includes('no source folder found'),
      flatGap: flat.done.lines.some((l) => l.includes('No source folder was found')),
      srcLine: sourceLine(withSrc),
    }).toEqual({ flatLine: true, flatGap: true, srcLine: 'Source folders: src (conventional folders)' });
  }, 60_000);
});
