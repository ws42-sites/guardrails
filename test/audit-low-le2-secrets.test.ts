import { describe, expect, it } from 'vitest';
import { secretsCheck } from '../src/runbook-cmds.js';

const say = (text: string) => `node -e "console.log('${text}')"`;

describe('RUN-04 secrets-check matches whole listed names, not prose or look-alikes', () => {
  it('RUN-04 does not pass a name that only appears in prose or through regex metacharacters, and still reads real listings', () => {
    expect(secretsCheck(['API_KEY'], say('no secret named API_KEY was found'), process.cwd())).toEqual({ ok: false, missing: ['API_KEY'] });
    expect(secretsCheck(['API.KEY'], say('APIXKEY'), process.cwd())).toEqual({ ok: false, missing: ['API.KEY'] });
    expect(secretsCheck(['API_KEY', 'TOKEN'], say('API_KEY: Value Encrypted'), process.cwd())).toEqual({ ok: false, missing: ['TOKEN'] });
    const json = `node -e "console.log(JSON.stringify([{ name: 'API.KEY', type: 'secret_text' }]))"`;
    expect(secretsCheck(['API.KEY'], json, process.cwd()).ok).toBe(true);
  });
});
