// A ropeline stand-in that reads nothing and logs what it was given: one JSON line per run, listing
// the files under the folder, so a test can count runs and see which files were copied for it.
import { appendFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const [, , command, folder] = process.argv;
if (command !== 'tests' || !folder) process.exit(2);
const walk = (dir) => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? walk(path) : [path];
});
if (process.env.AUDIT_LOW_LOG) {
  const seen = walk(folder).map((p) => relative(folder, p).split(sep).join('/')).sort();
  appendFileSync(process.env.AUDIT_LOW_LOG, `${JSON.stringify(seen)}\n`);
}
process.stdout.write(JSON.stringify({ format: 'ropeline.tests/1', files: [] }));
