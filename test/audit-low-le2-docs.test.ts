import { describe, expect, it } from 'vitest';
import { checkDocs } from '../src/checks/docs.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const lines = (n: number) => Array.from({ length: n }, (_, i) => `rule ${i}`).join(String.fromCharCode(10));
const by = (r: ReturnType<typeof repo>, rule: string) => checkDocs(r.ctx()).violations.filter((v) => v.rule === rule).map((v) => v.file).sort();

describe('DOC-01 renaming a doc does not dodge the allowlist', () => {
  it('DOC-01 flags other prose extensions and disguised plans next to an ignored basename', () => {
    const r = repo({ 'docs/design.markdown': 'x', 'docs/ideas.adoc': 'x', 'docs/PLAN_for_task.org': 'x', 'docs/LICENSE-plan.md': 'x', 'LICENSE': 'MIT', 'public/robots.txt': 'x' });
    expect(by(r, 'DOC-1')).toEqual(['docs/LICENSE-plan.md', 'docs/PLAN_for_task.org', 'docs/design.markdown', 'docs/ideas.adoc']);
  });
});

describe('DOC-02 the agent file stays real and pointers stay short', () => {
  it('DOC-02 flags an empty AGENTS.md and a long one-line pointer', () => {
    const r = repo({ 'AGENTS.md': '  ', 'CLAUDE.md': `See AGENTS.md. ${'always do this. '.repeat(40)}` });
    expect(by(r, 'DOC-2')).toEqual(['AGENTS.md', 'CLAUDE.md']);
  });

  it('DOC-02 warns in diff mode when AGENTS.md shrinks sharply', () => {
    const r = repo({ 'AGENTS.md': lines(60) }, BASE_CONFIG).commit('base');
    r.write({ 'AGENTS.md': lines(5) });
    const out = checkDocs(r.ctx('HEAD')).violations.filter((v) => v.rule === 'DOC-2');
    expect(out.map((v) => v.message)).toEqual([expect.stringContaining('shrank from 60 to 5 lines')]);
  });
});
