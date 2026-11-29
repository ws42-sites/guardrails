import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { init, type InitNotes } from '../src/init.js';
import { describeDetection } from '../src/summary.js';
import { finishInstalled } from './helpers/installed.js';
import { fresh } from './helpers/fresh-repo.js';

beforeEach(() => {
  vi.stubEnv('GUARDRAILS_AGENT', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const repo = () => fresh({
  'package.json': JSON.stringify({ name: 'demo', version: '1.0.0', devDependencies: { vitest: '^2.0.0' } }, null, 2),
  'src/a.ts': 'export const a = 1;\n',
  'src/a.test.ts': "import { expect, it } from 'vitest';\nit('adds', () => { expect(1 + 1).toBe(2); });\n",
});
const cfg2 = (done: Awaited<ReturnType<typeof finishInstalled>>) => done.report.findings.some((f) => f.rule === 'CFG-2' && f.mode === 'block' && !f.known);

it('INIT-03 the owner step: it fires on a first init with no owner, and init --owner then clears it', async () => {
  const dir = repo();
  const first: InitNotes = { remedies: [] };
  init({ cwd: dir, notes: first });
  const stuck = await finishInstalled({ cwd: dir, knip: false, detection: first.detection });

  const rerun = init({ cwd: dir, owner: '@x' });
  const fixed = await finishInstalled({ cwd: dir, knip: false });
  expect({
    firstBlocksOnOwner: cfg2(stuck),
    rerunMerged: rerun.merged?.includes('.github/CODEOWNERS'),
    placeholderLeft: readFileSync(join(dir, '.github/CODEOWNERS'), 'utf8').includes('@OWNER'),
    afterOk: fixed.ok,
    afterOwnerBlocks: cfg2(fixed),
  }).toEqual({ firstBlocksOnOwner: true, rerunMerged: true, placeholderLeft: false, afterOk: true, afterOwnerBlocks: false });
}, 60_000);

it('INIT-03 a git remote is only suggested as the owner: CFG-2 stays red until the owner is confirmed', async () => {
  const dir = repo();
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/someoneelse/repo.git'], { cwd: dir, stdio: 'pipe' });
  const notes: InitNotes = { remedies: [] };
  init({ cwd: dir, notes });
  const done = await finishInstalled({ cwd: dir, knip: false, detection: notes.detection });
  expect({
    owners: readFileSync(join(dir, '.github/CODEOWNERS'), 'utf8').includes('@someoneelse'),
    blocked: cfg2(done),
    suggestion: describeDetection(notes.detection as NonNullable<typeof notes.detection>).filter((l) => l.startsWith('Owner')),
    last: done.lines.at(-1),
  }).toEqual({
    owners: false,
    blocked: true,
    suggestion: ['Owner not set; suggested @someoneelse (from git remote). Run guardrails init --owner @someoneelse to confirm.'],
    last: 'To finish: Put your GitHub handle in .github/CODEOWNERS (or run guardrails init --owner @someoneelse).',
  });
}, 60_000);
