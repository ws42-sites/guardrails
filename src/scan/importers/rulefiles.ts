import { globToRegex, matchesAny } from '../../util.js';
import { cite, readRepoText, sanitise } from '../evidence.js';
import { findProperties } from '../literal.js';
import type { Draft, Producer, Skipped } from '../schema.js';

// One row per tool: add a tool by adding a row.
const RULE_FILES: { tool: string; names: string[] }[] = [
  { tool: 'eslint', names: ['.eslintrc*', 'eslint.config.*'] },
  { tool: 'dependency-cruiser', names: ['.dependency-cruiser.*'] },
  { tool: 'import-linter', names: ['.importlinter'] },
  { tool: 'golangci', names: ['.golangci.{yml,yaml,toml,json}'] },
  { tool: 'cargo-deny', names: ['deny.toml'] },
  { tool: 'clippy', names: ['clippy.toml', '.clippy.toml'] },
  { tool: 'ruff', names: ['ruff.toml', '.ruff.toml'] },
  { tool: 'biome', names: ['biome.json', 'biome.jsonc'] },
  { tool: 'stylelint', names: ['.stylelintrc*', 'stylelint.config.*'] },
  { tool: 'semgrep', names: ['.semgrep.yml', '.semgrep.yaml'] },
];
const MATCHERS = RULE_FILES.map((r) => ({ tool: r.tool, res: r.names.map(globToRegex) }));

// Manifests that carry rule settings next to unrelated ones: locking the whole file would be too blunt, so a human is told instead.
const SECTIONS: { file: string; tool: string; section: RegExp }[] = [
  { file: 'pyproject.toml', tool: 'import-linter', section: /^\s*\[tool\.importlinter(?:\.[^\]]*)?\]/ },
  { file: 'pyproject.toml', tool: 'ruff', section: /^\s*\[tool\.ruff(?:\.[^\]]*)?\]/ },
  { file: 'setup.cfg', tool: 'import-linter', section: /^\s*\[importlinter(?::[^\]]*)?\]/ },
  { file: 'Cargo.toml', tool: 'Cargo lints', section: /^\s*\[(?:workspace\.)?lints(?:\.[^\]]*)?\]/ },
];

// A lock path is a glob in the config, so a name holding glob, control or bidi characters could mean more than the file.
const PLAIN_PATH = /^[A-Za-z0-9._/@+-]+$/;

export const ruleFileLocks: Producer = {
  name: 'rule files',
  run(ctx) {
    const proposals: Draft[] = [];
    const skipped: Skipped[] = [];
    const cfg = ctx.config;
    const excluded = (f: string) =>
      f.split('/').some((s) => s === 'node_modules' || s === 'vendor') || matchesAny(f, cfg.fixtures.globs) || matchesAny(f, cfg.tests.helperGlobs);
    for (const file of ctx.files.slice().sort()) {
      if (excluded(file) || matchesAny(file, cfg.lock.paths)) continue;
      const base = file.split('/').pop() ?? '';
      const tool = MATCHERS.find((m) => m.res.some((re) => re.test(base)))?.tool;
      const manifests = SECTIONS.filter((s) => base === s.file);
      const isPackage = base === 'package.json';
      if (!tool && manifests.length === 0 && !isPackage) continue;
      const text = readRepoText(ctx.cwd, file);
      if (text === null || text.trim() === '') continue;
      const note = (tool_: string, line: number) => {
        const evidence = cite(ctx.cwd, file, line, line, text);
        if (evidence)
          skipped.push({ tool: tool_, reason: sanitise(`${file} also holds other settings, so it is not locked as a whole. Guardrails cannot lock one section of a file.`, 300), evidence });
      };
      if (tool) {
        const evidence = cite(ctx.cwd, file, 1, 1, text);
        if (evidence && !PLAIN_PATH.test(file)) {
          skipped.push({ tool, reason: sanitise(`${sanitise(file, 120)} is not locked because its name holds characters Guardrails cannot lock safely. Rename it or add the lock by hand.`, 300), evidence: { ...evidence, path: sanitise(file, 280) } });
        } else if (evidence && file.length <= 280) {
          proposals.push({
            kind: 'lock.path',
            source: 'imported',
            confidence: 'high',
            recommended: true,
            tool,
            title: `Lock ${sanitise(file, 200)} so agents can't weaken your ${tool} rules.`,
            detail: 'Locked files cannot change in a pull request without a code owner approving it.',
            evidence: [evidence],
            fragment: { path: file },
          });
        }
        continue;
      }
      const lines = text.replace(/\r/g, '').split('\n');
      for (const m of manifests) {
        const at = lines.findIndex((l) => m.section.test(l));
        if (at >= 0) note(m.tool, at + 1);
      }
      if (isPackage) {
        const hit = findProperties(text, ['eslintConfig'], true).hits[0];
        if (hit) note('eslint', hit.line);
      }
    }
    return { proposals, skipped };
  },
};
