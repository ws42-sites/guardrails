import { describe, expect, it } from 'vitest';
import { titleMatcher } from '../src/checks/failbase.js';

// Vitest fills it.each values into the reported title as-is, so a value holding a file body brings its newlines with it.
describe('FAILBASE-02 titleMatcher finds it.each results whose filled-in value spans lines', () => {
  it.each([
    ['rejects a fake setup: %s', 'rejects a fake setup: // expect.hasAssertions();\n', true],
    ['body %s ends', 'body line one\nline two ends', true],
    ['body $name ends', 'body a\nb ends', true],
    ['body %s ends', 'body a\nb ends\nextra', false],
    ['exact title', 'exact\ntitle', false],
  ])('FAILBASE-02 %j matches %j: %s', (pattern, reported, expected) => {
    expect(titleMatcher(pattern).test(reported)).toBe(expected);
  });
});
