// Deletion-ledger locking, merge and retention (#30). Pure file tests, no database or Docker.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendDeletion, mergeDeletionLedgers, pruneDeletionLedger, readDeletionLedger,
} from '../src/account/deletions.ts';

let dir = '';
before(async () => { dir = await mkdtemp(join(tmpdir(), 'lf-ledger-unit-')); });
after(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

test('concurrent appends during prune never lose an entry', { timeout: 60_000 }, async () => {
  const path = join(dir, 'race.log');
  const now = new Date();
  const oldTime = new Date(now.getTime() - 40 * 86_400_000);
  for (let round = 0; round < 15; round++) {
    const oldLines = Array.from({ length: 3000 }, () => `${oldTime.toISOString()} ${randomUUID()}`);
    await writeFile(path, oldLines.join('\n') + '\n', { mode: 0o600 });
    const newIds = Array.from({ length: 20 }, () => randomUUID());
    const at = new Date(now.getTime() - (round + 1) * 1000);
    const pruning = pruneDeletionLedger(path, now);
    await Promise.all(newIds.map(id => appendDeletion(id, { at, path })));
    await pruning;
    const content = await readFile(path, 'utf8');
    for (const id of newIds) assert.ok(content.includes(id), `round ${round}: appended entry ${id} was lost`);
    assert.equal(content.includes(oldLines[0]!.split(' ')[1]!), false, 'old entries are pruned');
  }
});

test('merging ledgers unions, deduplicates, sorts by time and keeps a pre-restore copy', async () => {
  const path = join(dir, 'merge-live.log');
  const incoming = join(dir, 'merge-incoming.log');
  const early = new Date('2026-01-01T00:00:00Z');
  const middle = new Date('2026-01-02T00:00:00Z');
  const late = new Date('2026-01-03T00:00:00Z');
  const a = randomUUID(); const b = randomUUID(); const c = randomUUID();
  await writeFile(path, `${late.toISOString()} ${c}\n${early.toISOString()} ${a}\n${late.toISOString()} ${c}\n`, { mode: 0o600 });
  await writeFile(incoming, `${middle.toISOString()} ${b}\n${early.toISOString()} ${a}\n`, { mode: 0o600 });
  const result = await mergeDeletionLedgers(path, incoming);
  assert.equal(result.merged, 3);
  assert.equal(result.added, 1);
  const merged = await readDeletionLedger(path);
  assert.deepEqual(merged.map(entry => [entry.at.toISOString(), entry.userId]), [
    [early.toISOString(), a], [middle.toISOString(), b], [late.toISOString(), c],
  ]);
  assert.equal(await readFile(`${path}.pre-restore`, 'utf8'), `${late.toISOString()} ${c}\n${early.toISOString()} ${a}\n${late.toISOString()} ${c}\n`);
  assert.equal(await readFile(path, 'utf8').then(text => text.includes('@')), false);
});
