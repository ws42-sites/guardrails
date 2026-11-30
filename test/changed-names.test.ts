import { describe, expect, it, vi } from 'vitest';

// CI-02: the change list is read with NUL separators, so a name git would quote (a double quote, a backslash or a tab)
// still reaches the extension and glob checks. A Windows checkout cannot create such files, so git is stubbed.
vi.mock('../src/util.js', async (orig) => {
  const real = await orig<typeof import('../src/util.js')>();
  return {
    ...real,
    mergeBase: () => 'abc',
    git: (_cwd: string, args: string[]) => {
      if (args[0] === 'diff') return args.includes('-z') ? 'we"ird.md\0tab\there.md\0src/a.ts\0' : '"we\\"ird.md"\n"tab\there.md"\nsrc/a.ts\n';
      if (args[0] === 'ls-files') return args.includes('-z') ? 'back\slash.md\0' : '"back\\slash.md"\n';
      return '';
    },
  };
});

describe('CI-02 changedFiles reads names with NUL separators', () => {
  it('CI-02 names git would quote come back as written', async () => {
    const { changedFiles } = await import('../src/affected.js');
    expect(changedFiles('/x', 'main')).toEqual(['we"ird.md', 'tab\there.md', 'src/a.ts', 'back\slash.md']);
  });
});
