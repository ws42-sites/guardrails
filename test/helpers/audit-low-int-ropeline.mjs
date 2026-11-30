// A ropeline stand-in that logs one line per run and then answers like the regex fake, so a test can count
// binary runs and still see real test counts.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const fake = fileURLToPath(new URL('./fake-ropeline.mjs', import.meta.url));
if (process.env.AUDIT_LOW_LOG) appendFileSync(process.env.AUDIT_LOW_LOG, `${process.argv[3]}\n`);
process.stdout.write(execFileSync(process.execPath, [fake, ...process.argv.slice(2)], { encoding: 'utf8' }));
