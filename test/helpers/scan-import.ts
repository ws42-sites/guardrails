import { parseConfig } from '../../src/config.js';
import type { ScanContext } from '../../src/scan/schema.js';
import { listFiles } from '../../src/util.js';
import { BASE_CONFIG, type Repo } from './repo.js';

/** What a producer sees: the repo's files and a parsed config (BASE_CONFIG plus any overrides). */
export const ctxFor = (r: Repo, extra: object = {}): ScanContext => ({
  cwd: r.dir,
  config: parseConfig({ ...BASE_CONFIG, ...extra }),
  files: listFiles(r.dir),
  revision: 'test',
});

export const ESC = String.fromCharCode(27);
export const BIDI = String.fromCharCode(0x202e);
