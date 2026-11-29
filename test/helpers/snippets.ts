import { readFileSync } from 'node:fs';

// Fixture text for tests of the banned-pattern and gaming checks. It lives in .snippet files because the suite audit
// and ARCH-7 read this repo's own test files, and would otherwise take the fixtures for real skipped tests or probes.
export const snippet = (name: string): string => readFileSync(new URL(`../fixtures/audit/${name}.snippet`, import.meta.url), 'utf8');
