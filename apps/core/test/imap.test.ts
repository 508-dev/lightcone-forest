import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
test('IMAP bridge security, parsing, state and optional GreenMail integration', async () => {
  await promisify(execFile)('python3',['-B','-m','unittest','discover','-s','bridges/imap/test','-v']);
});

test('actual Python email payloads satisfy the core ingest wire schema', async () => {
  const { ingestItemSchema } = await import('@lightcone-forest/schema');
  const { stdout } = await promisify(execFile)('python3', ['-B','-c',
    "import sys,json; sys.path.insert(0,'bridges/imap/test'); from test_bridge import bridge,DIGEST,ESSAY; print(json.dumps([bridge.email_item(DIGEST),bridge.email_item(ESSAY)]))"]);
  for(const item of JSON.parse(stdout)){
    const parsed=ingestItemSchema.safeParse(item);
    assert.equal(parsed.success,true,JSON.stringify(parsed.error));
    assert.equal(item.sourcePlatform,'email');
  }
});
