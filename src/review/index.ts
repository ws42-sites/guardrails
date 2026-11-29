import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { GuardrailsConfig } from '../config.js';
import { configFromSources } from '../config-md.js';
import { git, isSafeRef, isTestFile, matchesAny, violation } from '../util.js';
import { isProtected } from '../hook.js';
import { shardFiles } from '../shard.js';
import { createReviewer, reviewerError, type Reviewer, type ReviewInput, type Verdict } from './provider.js';

export interface ReviewOptions { base?: string | null; report?: string; testOutput?: unknown; shard?: string }
export type ReviewResult = Verdict | { verdict: 'skipped'; findings: []; reason: string };

/** A base that starts with "-" would be read by git as an option (--output=<file> overwrites a file). */
function baseRef(config: GuardrailsConfig, opts: ReviewOptions): string {
  const ref = opts.base ?? `origin/${config.baseBranch}`;
  if (!isSafeRef(ref)) throw new Error(`invalid base ref "${ref}"`);
  return ref;
}

function changes(cwd: string, config: GuardrailsConfig, opts: ReviewOptions) {
  const base = git(cwd, ['merge-base', baseRef(config, opts), 'HEAD']).trim();
  const range = `${base}..HEAD`;
  const files = git(cwd, ['diff', '--no-ext-diff', '--name-only', '-z', '--no-renames', range]).split('\0').filter(Boolean).sort();
  return { base, range, files };
}

const DIFF_ARGS = ['--literal-pathspecs', '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-renames'];

/**
 * A .gitattributes "-diff" or "binary" entry (the PR controls it) makes git print "Binary files differ" for
 * a text file, so the reviewer would see no hunks. Files whose diff attribute is unset are read again with
 * --text and --no-textconv; real binaries keep git's one-line notice.
 */
function diffText(cwd: string, range: string, files: string[]): string {
  const text = git(cwd, [...DIFF_ARGS, range, '--', ...files]);
  if (!text.includes('Binary files')) return text;
  const hidden = hiddenByAttributes(cwd, files);
  if (!hidden.length) return text;
  const rest = files.filter((f) => !hidden.includes(f));
  const plain = rest.length ? git(cwd, [...DIFF_ARGS, range, '--', ...rest]) : '';
  return plain + git(cwd, [...DIFF_ARGS, '--text', '--no-textconv', range, '--', ...hidden]);
}

function hiddenByAttributes(cwd: string, files: string[]): string[] {
  try {
    const parts = git(cwd, ['--literal-pathspecs', 'check-attr', '-z', 'diff', '--', ...files]).split('\0');
    const out: string[] = [];
    for (let i = 0; i + 2 < parts.length; i += 3) if (parts[i + 1] === 'diff' && parts[i + 2] === 'unset') out.push(parts[i]);
    return out;
  } catch { return []; }
}

export function buildInput(cwd: string, config: GuardrailsConfig, opts: ReviewOptions = {}): ReviewInput {
  const change = changes(cwd, config, opts);
  let files = change.files;
  if (opts.shard !== undefined) {
    if (!/^[1-9]\d*\/[1-9]\d*$/.test(opts.shard)) throw new Error('invalid shard');
    const [index, total] = opts.shard.split('/').map(Number);
    files = shardFiles(cwd, config, files, index, total, { globs: ['**/*'] });
  }
  const text = files.length ? diffText(cwd, change.range, files) : '';
  const bytes = Buffer.from(text);
  let end = Math.min(bytes.length, config.review.maxDiffBytes);
  while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  return { diff: { text: bytes.subarray(0, end).toString(), truncated: bytes.length > config.review.maxDiffBytes }, testOutput: opts.report ? JSON.parse(readFileSync(resolve(cwd, opts.report), 'utf8')) : opts.testOutput ?? [], files };
}

/**
 * The reviewer is chosen by the base branch, not by the PR under review: otherwise a PR could swap in a
 * reviewer that always passes and be judged by it. A repo with no config at all on base (first adoption)
 * keeps the head settings, since nothing was enforced yet. A base config that exists but cannot be read
 * fails closed instead of quietly trusting the PR's own settings. Like loadConfig, guardrails.md counts.
 */
function trustedConfig(cwd: string, config: GuardrailsConfig, opts: ReviewOptions): GuardrailsConfig | Verdict {
  let base: string;
  try {
    base = git(cwd, ['merge-base', baseRef(config, opts), 'HEAD']).trim();
  } catch (e) {
    // An unsafe ref must stop here; a ref that merely does not resolve fails again when the diff is built.
    return /^invalid base ref/.test((e as Error).message) ? reviewerError('invalid base ref') : config;
  }
  const at = (file: string): string | null => { try { return git(cwd, ['show', `${base}:${file}`]); } catch { return null; } };
  const json = at('guardrails.config.json');
  const markdown = at('guardrails.md');
  // Nothing on base vouched for the reviewer, so the PR's own envAllowlist must not widen what its command can read.
  const untrusted = { ...config, review: { ...config.review, envAllowlist: [] } };
  if (json === null && markdown === null) return untrusted;
  try {
    const before = configFromSources(markdown, json);
    return before.review.enabled ? { ...config, review: before.review } : untrusted;
  } catch { return reviewerError('the base branch config could not be read, so the reviewer settings cannot be trusted'); }
}

export async function review(cwd: string, headConfig: GuardrailsConfig, opts: ReviewOptions = {}, reviewer?: Reviewer): Promise<ReviewResult> {
  // The base decides first: a PR that sets review.enabled=false must not skip a review the base turned on.
  const trusted = trustedConfig(cwd, headConfig, opts);
  if ('verdict' in trusted) return trusted;
  const config = trusted;
  if (!config.review.enabled) return { verdict: 'skipped', findings: [], reason: 'review disabled' };
  // An enabled review with the stub provider and no failOn patterns can never fail: say so instead of looking like a real pass.
  if (config.review.provider === 'stub' && !config.review.stub.failOn.length)
    process.stderr.write('guardrails review: warning: review is enabled with the stub provider and no stub.failOn patterns, so it cannot find anything. Set review.provider to "command" for a real review.\n');
  reviewer ??= createReviewer(config.review);
  try {
    if (config.review.onlyWhenRisky) {
      const change = changes(cwd, config, opts);
      const risky = change.files.some((file) => {
        if (matchesAny(file, ['guardrails.config.json', 'guardrails.md', '.guardrails/**', ...config.review.paths]) || (isTestFile(config, file) && isProtected(cwd, config, file))) return true;
        if (!config.lock.specTests || !isTestFile(config, file)) return false;
        try { return new RegExp(config.specs.idPattern.replace(/^\^|\$$/g, '')).test(git(cwd, ['show', `${change.base}:${file}`])); } catch { return false; }
      });
      if (!risky) return { verdict: 'skipped', findings: [], reason: 'no risky files changed' };
    }
    const input = buildInput(cwd, config, opts);
    if (!input.files.length) return { verdict: 'skipped', findings: [], reason: 'no changed files in shard' };
    // A cut diff means part of the change was never reviewed, and the author can choose which part by path order. Fail closed.
    if (input.diff.truncated) return reviewerError(`diff is larger than review.maxDiffBytes (${config.review.maxDiffBytes}), so part of it was not reviewed; raise the limit or review in shards`);
    return await reviewer.review(input);
  } catch { return reviewerError('unable to build input or run reviewer'); }
}

export function reviewViolations(result: ReviewResult) {
  return result.verdict === 'fail' ? result.findings.map((f) => violation('REVIEW-1', f.file, f.message, f.message, f.line)) : [];
}
