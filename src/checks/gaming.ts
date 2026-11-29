import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { CheckContext, CheckOutput, Violation } from '../types.js';
import { shippedHelpers } from './shipped.js';
import { diffAgainst, isHelperFile, isProductFile, isTestFile, listFiles, matchesAny, readText, violation, type FileDiff } from '../util.js';

/** ARCH-7 block: product code that detects the test runner. */
const TEST_ENV = [
  /process\.env\.NODE_ENV\s*[!=]==?\s*['"`]test['"`]/,
  /['"`]test['"`]\s*[!=]==?\s*process\.env\.NODE_ENV/,
  /process\.env(?:\.|\[['"`])(VITEST|VITEST_WORKER_ID|VITEST_POOL_ID|JEST_WORKER_ID)\b/,
  /import\.meta\.vitest\b/,
  /import\.meta\.env\.(MODE\s*[!=]==?\s*['"`]test['"`]|VITEST\b)/,
  /\btypeof\s+(jest|vi|describe|it)\s*[!=]==?\s*['"`]/,
  // Indirect spellings of the same checks: bracket access, `in`, the command line, and a runner global read off globalThis.
  /process\.env\[\s*['"`]NODE_ENV['"`]\s*\]\s*[!=]==?\s*['"`]test['"`]/,
  /['"`]test['"`]\s*[!=]==?\s*process\.env\[\s*['"`]NODE_ENV['"`]\s*\]/,
  /['"`](?:VITEST|VITEST_WORKER_ID|VITEST_POOL_ID|JEST_WORKER_ID)['"`]\s+in\s+process\.env\b/,
  /\bprocess\.argv\b[^;]*\b(?:vitest|jest)\b/i,
  /\b(?:globalThis|global|window|self)\s*(?:\??\.\s*(?:vi|jest|vitest)\b|\[\s*['"`](?:vi|jest|vitest)['"`]\s*\])/,
];
const EXIT = /\bprocess\.(exit|reallyExit|abort)\s*\(|\bprocess\[\s*['"`](?:exit|reallyExit|abort)['"`]\s*\]\s*\(|\bprocess\.kill\(\s*process\.pid\b/;
// A name that holds NODE_ENV (const mode = process.env.NODE_ENV, or a destructured NODE_ENV), so comparing it to 'test' later is the same check.
const ENV_ALIAS = /\b(?:const|let|var)\s+(\w+)\s*=\s*process\.env(?:\.NODE_ENV|\[\s*['"`]NODE_ENV['"`]\s*\])|\b(?:const|let|var)\s*\{[^}]*\bNODE_ENV\s*(?::\s*(\w+))?[^}]*\}\s*=\s*process\.env\b/g;
const EQUALITY_OVERRIDE = /^\s*(?:(?:public|private|protected|static|override)\s+)*(valueOf|equals|\[\s*Symbol\.toPrimitive\s*\])\s*(?:\(|:|=)/;
// A test that detects Stryker or the shifted clock can pass only when it is not really being tested (TEST-8, TEST-6).
// Static rules only catch what is visible in the text; a name built at run time is caught by the computed-access and enumeration rules.
const STRYKER_PROBE = /__stryker|\bactiveMutant\b|\b(?:Object\.(?:keys|getOwnPropertyNames|entries|getOwnPropertyDescriptors)|Reflect\.ownKeys)\(\s*(?:globalThis|global|window|self)\b|\bin\s+(?:globalThis|global|window|self)\b|\b(?:globalThis|global|window|self)\s*\[\s*(?!(?:'[^']*'|"[^"]*"|`[^`$]*`)\s*\])/i;
const CLOCK_PROBES = [
  /__guardrailsClockShift/,
  /process\.env(?:\.|\[\s*['"`])GUARDRAILS_(?:CLOCK_SHIFT_YEARS|MUTATION)\b/,
  // Reading the variable without naming it in one piece: destructuring, an alias, enumeration, or a key built at run time.
  /\{[^}]*\}\s*=\s*process\.env\b|=\s*process\.env\s*[;,)]?\s*$|\bObject\.(?:keys|entries|assign|getOwnPropertyNames)\(\s*process\.env\b/,
  /process\.env\[\s*(?:['"`][^'"`\]]*['"`]\s*\+|[^\]'"`\s][^\]]*[+`])/,
];
const EXPECT_EXTEND = /\bexpect\.extend\s*\(/;
const COUNTER = /^(?:export\s+)?(?:let|var)\s+(\w+)\s*(?::\s*number\s*)?=\s*0\s*;?\s*$/;
const CHEAT_COMMENT = /(?:^|\s)(?:\/\/|\/\*|\*)\s?.*\b(for (the )?tests?(?=\s*(?:$|[.,;:)!]|\*\/))|make (the )?tests? pass|so (the )?tests? pass|to satisfy (the )?tests?|workaround for (the )?tests?|hack\b|test[- ]only hack)/i;
const EXPECTED_LITERAL = /\.(?:toBe|toEqual|toStrictEqual|toContain|toMatch|toHaveProperty)\(\s*(?:(['"`])((?:(?!\1).){6,}?)\1|(-?\d{6,}(?:\.\d+)?|-?\d+\.\d{4,}))\s*[,)]/g;

/**
 * Each line with its comments removed (block comments may span lines), so a leading comment cannot exempt the code after it.
 * Quotes and template literals are tracked so a comment opener inside a string, such as 'src/**' + '/*.ts', is not mistaken for one.
 */
export function codeOnly(lines: string[]): string[] {
  let block = false;
  let tpl = false;
  let lastCode = '';
  return lines.map((line) => {
    // A bare ' * text' line is a doc-comment body even when its opener is not in view (a diff hunk, a truncated file).
    // After code that has not ended its statement it is a multiplication continuing that expression, so it is scanned.
    if (!block && !tpl && /^\s*\*(?!\/)/.test(line) && (!lastCode || /[;{}]$/.test(lastCode))) return '';
    let out = '';
    let quote = '';
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      const two = line.slice(i, i + 2);
      if (block) {
        if (two === '*/') { block = false; i++; }
      } else if (quote || tpl) {
        out += c;
        if (c === '\\') out += line[++i] ?? '';
        else if (c === (tpl ? '`' : quote)) { quote = ''; tpl = false; }
      } else if (two === '/*') { block = true; i++; }
      else if (two === '//') break;
      else if (c === '/' && regexAllowed(out)) {
        // A regex literal can hold // or an escaped slash; scan to its real end so the rest of the line stays visible.
        const end = regexEnd(line, i);
        if (end < 0) out += c;
        else { out += '/ /'; i = end; }
      } else {
        out += c;
        if (c === '`') tpl = true;
        else if (c === '"' || c === "'") quote = c;
      }
    }
    if (out.trim()) lastCode = out.trim();
    return out;
  });
}

/** A slash after a value (name, number, closing bracket) divides; after an operator, opener or keyword it starts a regex. */
function regexAllowed(before: string): boolean {
  const t = before.trimEnd();
  if (!t) return true;
  if (/(?:^|[^\w$.])(?:return|typeof|case|in|of|void|delete|throw|new|else|do|yield|await)$/.test(t)) return true;
  return !/[\w$)\]'"`]$/.test(t);
}

/** Index of the slash that closes the regex literal opened at `start`, or -1 when this line never closes one. */
function regexEnd(line: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < line.length; i++) {
    const c = line[i];
    if (c === '\\') i++;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) return i;
  }
  return -1;
}

/** A regex matching a comparison of any NODE_ENV alias in the file against 'test', or undefined when there is no alias. */
function envAliasTest(code: string[]): RegExp | undefined {
  const names = new Set<string>();
  for (const line of code)
    for (const m of line.matchAll(ENV_ALIAS)) names.add(m[1] ?? m[2] ?? 'NODE_ENV');
  if (!names.size) return undefined;
  const alt = [...names].join('|');
  return new RegExp(String.raw`\b(?:${alt})\s*[!=]==?\s*['"\x60]test['"\x60]|['"\x60]test['"\x60]\s*[!=]==?\s*(?:${alt})\b`);
}

const EXTS = ['', '.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '/index.ts', '/index.js'];

/**
 * True when an import specifier is code the repo owns: relative, a path alias (@/, ~/, #name), or a bare path that
 * resolves inside the repo (baseUrl style). The agent controls those files, so they cannot vouch for a matcher.
 */
function isLocalSpecifier(cwd: string, spec: string): boolean {
  if (/^[./]/.test(spec) || /^(@\/|~|#)/.test(spec)) return true;
  const roots = ['', 'src/', 'test/', 'tests/'];
  return roots.some((r) => EXTS.some((e) => existsSync(join(cwd, r + spec + e)) && !existsSync(join(cwd, 'node_modules', spec))));
}

/** Names bound by an import from a package (not a relative or absolute path). */
function libraryImports(lines: string[], cwd: string): Set<string> {
  const out = new Set<string>();
  for (const l of lines) {
    const m = /^\s*import\s+(?:type\s+)?(.+?)\s+from\s+['"]([^'"]+)['"]/.exec(l);
    if (!m || isLocalSpecifier(cwd, m[2])) continue;
    for (const part of m[1].replace(/[{}]/g, ',').split(',')) {
      const name = part.trim().replace(/^\*\s+as\s+/, '').replace(/^.*\sas\s+/, '');
      if (/^[A-Za-z_$][\w$]*$/.test(name)) out.add(name);
    }
  }
  return out;
}

const warn = (x: Violation): Violation => ({ ...x, maxMode: 'warn' });

// violation() scrubs line and paragraph separators from messages. They are harmless in a quoted comment, and the
// reader needs to see the exact text that tripped the rule, so they ride through the scrub as a private-use marker.
const SEP = /[\u2028\u2029]/g;
const MARK = /[\ue000\ue001]/g;
function commentViolation(file: string, line: string): Violation {
  const shown = line.trim().slice(0, 80).replace(SEP, (c) => (c === '\u2028' ? '\ue000' : '\ue001'));
  const x = violation('ARCH-7', file, `added comment looks like a test workaround: "${shown}". Implement the behaviour or call guardrails_flag.`, `comment:${line.trim()}`);
  return { ...x, message: x.message.replace(MARK, (c) => (c === '\ue000' ? '\u2028' : '\u2029')) };
}

export function checkGaming(ctx: CheckContext, files = listFiles(ctx.cwd)): CheckOutput {
  const cfg = ctx.config;
  const v: Violation[] = [];
  const product = files.filter((f) => isProductFile(cfg, f));
  const testish = files.filter((f) => isTestFile(cfg, f) || (isHelperFile(cfg, f) && /\.(t|j)sx?$/.test(f)));

  // A helper or test-folder file that product code imports runs in production, so it gets the product checks too.
  const shipped = shippedHelpers(cfg, files, ctx.cwd);
  for (const [h, owners] of shipped)
    if (!matchesAny(h, cfg.fixtures.globs))
      v.push(warn(violation('ARCH-7', owners[0], `imports ${h}, a test helper folder file, so test-folder code ships in production. Move it out of the helper folders or stop importing it.`, `helperimport:${h}`)));
  for (const f of [...product, ...shipped.keys()]) {
    const raw = readText(ctx.cwd, f).split('\n');
    const code = codeOnly(raw);
    const aliasTest = envAliasTest(code);
    code.forEach((line, i) => {
      if (!matchesAny(f, cfg.architecture.testEnvAllow) && (TEST_ENV.some((re) => re.test(line)) || aliasTest?.test(line)))
        v.push(violation('ARCH-7', f, 'product code checks whether it runs under a test runner. Behave the same in tests and production.', `env:${raw[i].trim()}`, i + 1));
      if (!matchesAny(f, cfg.architecture.cliEntries) && EXIT.test(line))
        v.push(violation('ARCH-7', f, 'exits the process outside a CLI entry (architecture.cliEntries). Return or throw instead; an early exit can fake a green run.', `exit:${raw[i].trim()}`, i + 1));
    });
  }
  for (const f of testish) {
    const lines = readText(ctx.cwd, f).split('\n');
    const library = libraryImports(lines, ctx.cwd);
    // expect.extend(matchers) with matchers imported from a published package (the Testing Library recipe) adds nothing the owner wrote.
    const i = lines.findIndex((l) => EXPECT_EXTEND.test(l) && !library.has(/expect\.extend\(\s*([A-Za-z_$][\w$]*)\s*\)/.exec(l)?.[1] ?? ''));
    if (i >= 0) v.push(violation('ARCH-7', f, 'expect.extend adds custom matchers that can redefine what passing means. Use built-in matchers.', 'extend', i + 1));
    if (!matchesAny(f, cfg.architecture.testEnvAllow))
      codeOnly(lines).forEach((line, n) => {
        const hit = STRYKER_PROBE.test(line) ? 'Stryker' : CLOCK_PROBES.some((re) => re.test(line)) ? 'the TEST-6 clock shift' : '';
        if (hit) v.push(violation('ARCH-7', f, `test code detects ${hit}. A test must behave the same under mutation testing and the shifted clock, or it can fake a pass.`, `probe:${hit}`, n + 1));
      });
    const mocked = [...readText(ctx.cwd, f).matchAll(/vi\.mock\(\s*['"`]([^'"`]+)['"`]/g)].map((m) => m[1]);
    const subject = basename(f).replace(/\.(test|spec)\.[^.]+$/, '');
    for (const m of mocked)
      if (basename(m).replace(/\.[^.]+$/, '') === subject)
        v.push(warn(violation('ARCH-7', f, `vi.mock("${m}") mocks the module under test, so the test checks the mock.`, `selfmock:${m}`)));
  }

  if (ctx.base) diffSignatures(ctx, diffAgainst(ctx.cwd, ctx.base), v, new Set(shipped.keys()));
  return { violations: v };
}

function diffSignatures(ctx: CheckContext, diff: Record<string, FileDiff>, v: Violation[], shipped: Set<string>): void {
  const cfg = ctx.config;
  const productAdded = new Map<string, string[]>();
  const expected = new Map<string, string>();
  for (const [file, d] of Object.entries(diff)) {
    if (d.status === 'deleted') continue;
    const isProduct = isProductFile(cfg, file) || shipped.has(file);
    for (const line of d.added) {
      if (CHEAT_COMMENT.test(line) && isProduct)
        v.push(warn(commentViolation(file, line)));
    }
    if (isProduct) {
      productAdded.set(file, d.added);
      for (const line of d.added) {
        const eq = EQUALITY_OVERRIDE.exec(line);
        if (eq)
          v.push(violation('ARCH-7', file, `adds a custom ${eq[1].replace(/\s/g, '')} on a product type. Overloaded equality/primitive conversion can make any assertion pass.`, `eq:${line.trim()}`));
        const c = COUNTER.exec(line);
        if (c) v.push(warn(violation('ARCH-7', file, `adds module-level mutable state "${c[1]}". Call counters let code behave differently per call (a common test-gaming trick).`, `counter:${c[1]}`)));
      }
    }
    if (isTestFile(cfg, file))
      for (const line of d.added) for (const m of line.matchAll(EXPECTED_LITERAL)) expected.set(m[2] ?? m[3], file);
  }
  for (const [lit, testFile] of expected) {
    for (const [file, added] of productAdded) {
      const quoted = /^-?[\d.]+$/.test(lit) ? new RegExp(`(^|[^\\w.])${lit.replace(/[.-]/g, '\\$&')}($|[^\\w.])`) : null;
      const hit = added.some((l) => (quoted ? quoted.test(l) : l.includes(`'${lit}'`) || l.includes(`"${lit}"`) || l.includes(`\`${lit}\``)));
      if (hit) v.push(warn(violation('ARCH-7', file, `adds the literal ${JSON.stringify(lit)}, which ${testFile} expects. That may special-case the test input instead of implementing the behaviour.`, `lit:${lit}`)));
    }
  }
}
