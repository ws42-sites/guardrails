import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { checkDuplication } from '../src/checks/dup.js';
import { listFiles } from '../src/util.js';
import { repo } from './helpers/repo.js';

const fn = (name: string) => `export function ${name}(items: { price: number; qty: number }[], rate: number) {
  let total = 0;
  for (const item of items) {
    const line = item.price * item.qty;
    total += line - line * rate;
  }
  const rounded = Math.round(total * 100) / 100;
  return rounded > 0 ? rounded : 0;
}
`;

// The PR controls every file in the repo, jscpd's own config files included; none of them may switch the check off.
const blocked = (extra: Record<string, string>): string[] => {
  const r = repo({ 'src/lib/a.ts': fn('total'), ...extra }).commit();
  execFileSync('git', ['checkout', '-q', '-b', 'feat'], { cwd: r.dir });
  r.write({ 'src/lib/b.ts': fn('sum') });
  return checkDuplication(r.ctx('main'), listFiles(r.dir)).violations.map((v) => v.file);
};

describe('DUP-01 a repository jscpd config cannot disable the duplication check', () => {
  it('DUP-01 still reports a pasted copy when the PR adds a .jscpd.json that ignores every file', () => {
    expect(blocked({ '.jscpd.json': JSON.stringify({ ignore: ['**/*.ts'] }) })).toEqual(['src/lib/b.ts']);
  }, 60_000);

  it('DUP-01 still reports a pasted copy when package.json carries a jscpd section that ignores every file', () => {
    expect(blocked({ 'package.json': JSON.stringify({ name: 'p', jscpd: { ignore: ['**/*.ts'] } }) })).toEqual(['src/lib/b.ts']);
    expect(blocked({})).toEqual(['src/lib/b.ts']);
  }, 60_000);
});
