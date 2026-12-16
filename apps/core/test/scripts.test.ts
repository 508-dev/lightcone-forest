import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('the measurement scripts require a workspace slug and assume none', () => {
  for (const script of ['measure.ts', 'measure-fixes.ts']) {
    const path = fileURLToPath(new URL(`../src/${script}`, import.meta.url));
    // An unreachable database port: the scripts must stop before connecting anyway.
    const run = spawnSync(process.execPath, [path], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, LF_DB_PORT: '1' } });
    assert.equal(run.status, 2, script);
    assert.match(run.stderr, new RegExp(`Usage: node apps/core/src/${script.replace('.', '\\.')} <workspace slug>`));
  }
});
