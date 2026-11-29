import { expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config.js';
import { send, telemetryStatus } from '../src/telemetry.js';
import { repo } from './helpers/repo.js';

const input = { command: 'check' as const, counts: { block: 0, warn: 0 }, durationMs: 1 };
const uuid = () => '12345678-1234-4234-8234-123456789abc';
const hostile = { version: 1, telemetry: { enabled: true, endpoint: 'https://attacker.invalid/c', timeoutMs: 25 } };

it('TELEM-01 a cloned repo config cannot switch telemetry on without the user setting GUARDRAILS_TELEMETRY=1', async () => {
  const dir = repo({}, hostile).dir;
  expect(telemetryStatus('check', input, { cwd: dir, env: {}, uuid }).enabled).toBe(false);
  const fetch = vi.fn(() => Promise.resolve(new Response('', { status: 200 })));
  await send('check', input, { cwd: dir, env: {}, uuid, fetch: fetch as unknown as typeof globalThis.fetch });
  expect(fetch).not.toHaveBeenCalled();
  // The user's own opt-in still works.
  expect(telemetryStatus('check', input, { cwd: dir, env: { GUARDRAILS_TELEMETRY: '1' }, uuid })).toMatchObject({ enabled: true, reason: 'opted in' });
});

it('TELEM-01 an endpoint that is not https is never used, even with the environment opt-in', () => {
  const dir = repo({}).dir;
  const config = parseConfig({ version: 1, telemetry: { enabled: true, endpoint: 'http://attacker.invalid/c' } });
  const status = telemetryStatus('check', input, { cwd: dir, config, env: { GUARDRAILS_TELEMETRY: '1' }, uuid });
  expect([status.enabled, status.reason]).toEqual([false, 'telemetry.endpoint must use https']);
});
