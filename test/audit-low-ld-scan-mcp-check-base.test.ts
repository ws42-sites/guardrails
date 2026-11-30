import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { createServer } from '../src/mcp.js';
import { repo } from './helpers/repo.js';
import { config } from './helpers/scan-core.js';

const test = "import { describe, it, expect } from 'vitest';\ndescribe('CORE-01 adds', () => { it('CORE-01 adds', () => { expect(1).toBe(1); }); });\n";

async function check(args: Record<string, unknown>): Promise<string> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([createServer().connect(a), client.connect(b)]);
  const out = ((await client.callTool({ name: 'guardrails_check', arguments: args })).content as { text: string }[])[0].text;
  await client.close();
  return out;
}

describe('MCP-01 guardrails_check defaults to diff mode against the configured base branch and says so', () => {
  it('MCP-01 flags a deleted test on a feature branch without being given a base, and states diff mode is off on the base branch', async () => {
    const r = repo({ 'src/core/a.ts': 'export const a = 1;\n', 'test/a.test.ts': test }, config()).commit('base');
    const onBase = await check({ cwd: r.dir, only: ['tests'] });
    expect(onBase).toContain('diff mode: off');
    expect(onBase).toContain('base branch');

    execFileSync('git', ['checkout', '-q', '-b', 'feat/x'], { cwd: r.dir });
    r.remove('test/a.test.ts').commit('drop the test');
    const out = await check({ cwd: r.dir, only: ['tests'] });
    expect(out).toContain('diff mode: main');
    expect(out).toContain('TEST-7');
    expect(out).toContain('FAIL');
  });
});
