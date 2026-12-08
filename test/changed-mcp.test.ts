import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../src/mcp.js';
import { repo } from './helpers/repo.js';

// MCP-01: the read-only tools an agent calls to learn which tests to run and what a check left out.

const files = {
  'package.json': '{"name":"app"}\n',
  'AGENTS.md': '# Agents\n\nStart with the entry point.\n',
  'src/core/a.ts': 'export const a = 1;\n',
  'src/core/a.test.ts': "import { a } from './a';\nit('CORE-01 adds', () => { expect(a).toBe(1); });\n",
  'src/lib/b.test.ts': "it('LIB-01 formats', () => { expect('b').toBe('b'); });\n",
};

async function connect() {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([createServer().connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0].text) as Record<string, unknown>;
  return { client, call };
}

describe('MCP-01 guardrails_affected_tests and guardrails_check_changed', () => {
  // The depth rules read the CI environment; keep a CI runner's own variables out of these cases.
  beforeEach(() => { for (const k of ['GITHUB_ACTIONS', 'GITHUB_EVENT_NAME', 'GITHUB_REF', 'GITHUB_BASE_REF', 'GUARDRAILS_DEPTH']) vi.stubEnv(k, ''); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('MCP-01 the server lists both tools, and both say they are read-only', async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual([
      'guardrails_affected_tests', 'guardrails_check', 'guardrails_check_changed', 'guardrails_explain_proposal', 'guardrails_explain_rule', 'guardrails_flag',
      'guardrails_journey_coverage', 'guardrails_list_journeys', 'guardrails_list_specs', 'guardrails_mutants', 'guardrails_report',
      'guardrails_scan_proposals', 'guardrails_scan_status', 'guardrails_validate_test',
    ]);
    expect(tools.filter((t) => /changed|affected/.test(t.name)).map((t) => (t.description ?? '').startsWith('Read-only:'))).toEqual([true, true]);
    await client.close();
  });

  it('MCP-01 affected_tests returns the selection proof for the working tree at dev depth', async () => {
    const r = repo(files).commit().write({ 'src/core/a.ts': 'export const a = 1; // v2\n' });
    const { client, call } = await connect();
    const proof = await call('guardrails_affected_tests', { cwd: r.dir, depth: 'dev' });
    expect([proof.schema, proof.decision, proof.base, (proof.tests as { path: string }[]).map((t) => t.path)]).toEqual(['guardrails.selection/1', 'selected', 'HEAD', ['src/core/a.test.ts']]);
    await client.close();
  });

  it('MCP-01 affected_tests at release depth says every test runs', async () => {
    const r = repo(files).commit().write({ 'src/core/a.ts': 'export const a = 1; // v2\n' });
    const { client, call } = await connect();
    const proof = await call('guardrails_affected_tests', { cwd: r.dir, depth: 'release' });
    expect([proof.decision, proof.reason, (proof.tests as unknown[]).length]).toEqual(['all', 'RELEASE_DEPTH', 2]);
    await client.close();
  });

  it('MCP-01 check_changed returns the findings and the groups it skipped', async () => {
    const r = repo(files).commit().write({ 'src/core/a.ts': 'export const a = 1; // v2\n', 'src/core/cheat.ts': 'export const quiet = !!process.env.VITEST;\n' });
    const { client, call } = await connect();
    const out = await call('guardrails_check_changed', { cwd: r.dir, depth: 'dev' });
    expect([out.ok, (out.skipped as { group: string }[]).map((s) => s.group), (out.findings as { rule: string }[]).map((f) => f.rule)]).toEqual([false, ['docs', 'runbook', 'ci', 'setup', 'flags'], ['ARCH-7']]);
    expect((out.depth as { label: string }).label).toBe('dev depth: partial check');
    await client.close();
  });

  it('MCP-01 check_changed with a base that does not exist is an error naming the base, not a raw git failure', async () => {
    const r = repo(files).commit();
    const { client } = await connect();
    const res = await client.callTool({ name: 'guardrails_check_changed', arguments: { cwd: r.dir, base: 'origin/nope' } });
    expect([res.isError, (res.content as { text: string }[])[0].text]).toEqual([true, 'error: the base "origin/nope" was not found, so --changed cannot tell what changed. Fetch it, or pass a base that exists (--base).']);
    await client.close();
  });
});
