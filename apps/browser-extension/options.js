// Options page. All text is set with textContent; the token is never read back.
const byId = id => document.getElementById(id);
const say = text => { byId('result').textContent = text; };
const send = message => browser.runtime.sendMessage(message);

async function load() {
  const status = await send({ kind: 'status' });
  byId('server').value = status.server;
  byId('paused').checked = status.paused;
  byId('blocklist').value = status.blocklist.join('\n');
  byId('token').value = '';
  byId('paired').textContent = status.paired
    ? `Paired with ${status.server}.${status.paused ? ' Paused.' : ''}`
    : 'Not paired.';
}

byId('pair').addEventListener('submit', async event => {
  event.preventDefault();
  const server = GFscope.serverOrigin(byId('server').value);
  if (!server) { say('Enter an http:// or https:// address with no path, for example http://127.0.0.1:47801.'); return; }
  const token = byId('token').value;
  byId('token').value = '';
  try {
    // Ask for the host permission first, while this click still counts as user input.
    if (!await browser.permissions.request({ origins: [GFscope.permissionPattern(server)] })) { say('Permission for the server was not granted.'); return; }
    const result = await send({ kind: 'configure', server, token, paused: byId('paused').checked, blocklist: byId('blocklist').value });
    say(result.message ?? (result.ok ? 'Saved.' : 'Could not save.'));
    if (result.ok) await load();
  } catch {
    say('Could not save. Check the server address and try again.');
  }
});

byId('paused').addEventListener('change', async () => {
  const result = await send({ kind: 'pause', paused: byId('paused').checked });
  say(result.message);
  await load();
});

for (const kind of ['test', 'clear', 'unpair']) {
  byId(kind).addEventListener('click', async () => {
    if (kind === 'test') say('Testing…');
    const result = await send({ kind });
    say(result.message ?? 'Done.');
    await load();
  });
}

void load();
