import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/', import.meta.url));
const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));

/**
 * Run the actual CLI under an isolated working directory with spaces in the path.
 * @param {import('node:test').TestContext} t Test context.
 * @returns {{dir:string,env:NodeJS.ProcessEnv,run:(command:string,...args:string[])=>string}} Temporary project.
 */
function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rpc generator '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env };
  const run = (command, ...args) =>
    execFileSync(process.execPath, [join(bin, command + '.js'), ...args], {
      cwd: dir,
      env,
      encoding: 'utf8',
      stdio: 'pipe',
    });
  return { dir, env, run };
}

test('both commands honor THRIFT and never silently fall back on failure', (t) => {
  const { dir, env, run } = project(t);
  for (const command of ['thrift', 'cloudpss-rpc']) {
    // A distinct executable with a predictable --version result proves which command ran.
    env.THRIFT = process.execPath;
    assert.equal(run(command, '--version').trim(), process.version);
    env.THRIFT = join(dir, 'missing compiler');
    assert.throws(
      () => run(command, '--version'),
      (error) => error.status !== 0 && error.stderr.includes(env.THRIFT),
    );
  }
});

test('a THRIFT override invoking the package wrapper fails instead of recursing', (t) => {
  const { env, run } = project(t);
  env.THRIFT = process.execPath;
  assert.throws(
    () => run('thrift', join(bin, 'thrift.js'), '--version'),
    (error) => error.status !== 0 && error.stderr.includes('Recursive THRIFT'),
  );
});

test('native thrift keeps its JSON output, while cloudpss-rpc recursively generates TS and extra targets', (t) => {
  const { dir, run } = project(t);
  const entry = join(dir, 'entry.thrift');
  writeFileSync(
    entry,
    'include "common.thrift"\nservice Derived extends common.Base { void run(1: common.Ref value) }',
  );
  assert.match(run('thrift', '-version'), /Thrift version \d+/);
  run('thrift', '-I', fixtures, '--gen', 'json', '-out', dir, entry);
  const raw = JSON.parse(readFileSync(join(dir, 'entry.json'), 'utf8'));
  assert.deepEqual(raw.includes, ['common']);
  assert.equal(raw.services[0].extends, 'common.Base');
  const args = ['-I', fixtures, '--allow-64bit-consts', '--gen', 'markdown:suffix=md', '-o', dir, entry];
  run('cloudpss-rpc', ...args);
  const output = join(dir, 'gen-nodejs');
  const names = readdirSync(output).sort();
  assert.deepEqual(names, ['Base.ts', 'Derived.ts', 'common_types.ts', 'entry_types.ts']);
  assert.match(readFileSync(join(dir, 'gen-markdown', 'entry.md'), 'utf8'), /Derived/);
  const before = names.map((name) => readFileSync(join(output, name), 'utf8'));
  for (const file of before) assert.doesNotMatch(file, /(?:from |require\()['"]thrift['"]/);
  run('cloudpss-rpc', ...args);
  assert.deepEqual(
    names.map((name) => readFileSync(join(output, name), 'utf8')),
    before,
  );
  const flat = join(dir, 'other');
  run('cloudpss-rpc', '--out', flat, '-I', fixtures, entry);
  assert.deepEqual(readdirSync(flat).sort(), names);
  assert.deepEqual(
    names.map((name) => readFileSync(join(flat, name), 'utf8')),
    before,
  );
});

test('compiler errors preserve existing files and propagate a non-zero exit status', (t) => {
  const { dir, run } = project(t);
  const entry = join(dir, 'bad.thrift');
  writeFileSync(entry, 'struct Broken { 1: nonexistent value }');
  writeFileSync(join(dir, 'bad_types.ts'), 'preserve this');
  assert.throws(
    () => run('cloudpss-rpc', '-out', dir, entry),
    (error) => error.status !== 0,
  );
  assert.equal(readFileSync(join(dir, 'bad_types.ts'), 'utf8'), 'preserve this');
  assert.deepEqual(readdirSync(dir).sort(), ['bad.thrift', 'bad_types.ts']);
});
