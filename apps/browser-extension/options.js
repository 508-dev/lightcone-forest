// Options page. All text is set with textContent; the token is never read back.
const byId = id => document.getElementById(id);
const say = text => { byId('result').textContent = text; };
const send = message => browser.runtime.sendMessage(message);

async function load() {
  const status = await send({ kind: 'status' });
  let instagramOn = status.captureInstagram;
  let permissionLost = status.instagramPermissionMissing === true;
  if (instagramOn) {
    let permission = false;
    try {
      permission = await browser.permissions.contains({ origins: [GFscope.INSTAGRAM_PERMISSION] });
    } catch {
      permission = false;
    }
    if (!permission) permissionLost = true;
  }
  if (permissionLost) {
    instagramOn = false;
    await send({ kind: 'site', site: 'instagram', enabled: false });
  }
  byId('server').value = status.server;
  byId('paused').checked = status.paused;
  byId('capture-reddit').checked = status.captureReddit;
  byId('capture-instagram').checked = instagramOn;
  byId('blocklist').value = status.blocklist.join('\n');
  byId('token').value = '';
  byId('paired').textContent = status.paired
    ? `Paired with ${status.server}.${status.paused ? ' Paused.' : ''}`
    : 'Not paired.';
  if (permissionLost) {
    say('Instagram capture is off because Firefox no longer has permission for Instagram. Turn it on again to allow access.');
  }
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

byId('capture-reddit').addEventListener('change', async () => {
  const result = await send({ kind: 'site', site: 'reddit', enabled: byId('capture-reddit').checked });
  say(result.message ?? (result.ok ? 'Saved.' : 'Could not save.'));
  await load();
});

byId('capture-instagram').addEventListener('change', async () => {
  const enabled = byId('capture-instagram').checked;
  if (enabled) {
    let granted = false;
    try {
      // Ask while this click still counts as user input.
      granted = await browser.permissions.request({ origins: [GFscope.INSTAGRAM_PERMISSION] });
    } catch {
      granted = false;
    }
    if (!granted) {
      byId('capture-instagram').checked = false;
      say('Permission for Instagram was not granted.');
      return;
    }
  }
  const result = await send({ kind: 'site', site: 'instagram', enabled });
  if (!enabled) {
    try {
      await browser.permissions.remove({ origins: [GFscope.INSTAGRAM_PERMISSION] });
    } catch {
      // The toggle is off either way, so captures from Instagram will not be sent.
    }
  }
  say(result.message ?? (result.ok ? 'Saved.' : 'Could not save.'));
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
