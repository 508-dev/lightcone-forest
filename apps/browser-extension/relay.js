// Firefox MV3 event page: validates captures again, queues them in
// storage.local and syncs them to the paired server. State changes run one at
// a time; network I/O runs outside that lock so pause and unpair take effect
// immediately and abort a request in flight.
(() => {
  const DEFAULTS = Object.freeze({ server: 'http://127.0.0.1:47801', token: '', paused: false, blocklist: [],
    captureReddit: true, captureInstagram: false });
  const TOKEN = /^[gl]f_[A-Za-z0-9_-]{43}$/;
  const REQUEST_TIMEOUT_MS = 15_000;
  let state, settings;
  let lock = Promise.resolve();
  let syncing = false;
  let controller = null;
  let generation = 0;      // bumped by pause, clear, unpair and re-pairing; stale replies are ignored
  let timer;
  const warnings = new Map();      // tab id -> { site, warning }
  const captureTabs = new Map();   // tab id -> site whose content script asked for settings

  const ready = browser.storage.local.get(['state', 'settings']).then(data => {
    state = { ...GFqueue.initial(), ...data.state };
    settings = { ...DEFAULTS, ...data.settings, ...GFscope.captureToggles(data.settings) };
  });

  function serial(fn) {
    const result = lock.then(() => ready).then(fn);
    lock = result.catch(() => {});
    return result;
  }

  async function save() {
    await browser.storage.local.set({ state, settings });
    await badge();
  }

  const today = () => new Date().toISOString().slice(0, 10);
  const siteOf = page => page?.platform === 'instagram' ? 'instagram' : 'reddit';
  const platformOf = item => item?.sourcePlatform === 'instagram' ? 'instagram' : 'reddit';
  const siteEnabled = site => GFscope.siteEnabled(settings, site);
  const warningSites = () => [...new Set([...warnings.values()].filter(entry => entry?.warning).map(entry => entry.site))];
  const languageSites = () => [...new Set([...warnings.values()].filter(entry => entry?.warning === 'language').map(entry => entry.site))];
  const rulesWarning = () => warningSites().length > 0;
  const active = () => !settings.paused && !!settings.token;

  async function instagramPermissionGranted() {
    try { return await browser.permissions.contains({ origins: [GFscope.INSTAGRAM_PERMISSION] }); }
    catch { return false; }
  }

  function purgeSiteQueue(site) {
    return GFqueue.removeSite(state, site);
  }

  /** A missing Instagram host permission is treated as Instagram capture off. */
  async function siteAllowed(site) {
    if (!siteEnabled(site)) return false;
    if (site !== 'instagram') return true;
    if (await instagramPermissionGranted()) return true;
    stopInFlight();
    purgeSiteQueue('instagram');
    return false;
  }

  async function badge() {
    const amber = rulesWarning();
    await browser.action.setBadgeText({ text: amber ? '!' : !settings.token ? '' : settings.paused ? 'off' : 'on' });
    await browser.action.setBadgeBackgroundColor({ color: amber ? '#b87900' : settings.paused ? '#6b6b6b' : '#276348' });
  }

  async function view() {
    const counted = state.day === today();
    const configuredInstagram = settings.captureInstagram === true;
    const instagramPermission = configuredInstagram ? await instagramPermissionGranted() : true;
    return {
      server: settings.server, paired: !!settings.token, paused: settings.paused, blocklist: settings.blocklist,
      captureReddit: settings.captureReddit !== false, captureInstagram: configuredInstagram && instagramPermission,
      instagramPermissionMissing: configuredInstagram && !instagramPermission,
      posts: counted ? state.posts : 0, comments: counted ? state.comments : 0,
      instagramPosts: counted ? state.instagramPosts ?? 0 : 0,
      queued: state.queue.length, dropped: state.dropped, rejected: state.rejected, overLimit: GFqueue.overLimitCount(state),
      lastSync: state.lastSync, lastAttempt: state.lastAttempt, lastResult: state.lastResult,
      rulesWarning: rulesWarning(), rulesWarningSites: warningSites(), rulesLanguageSites: languageSites(),
      connectedTabs: captureTabs.size,
    };
  }

  async function captureSettings(site) {
    const enabled = await siteAllowed(site);
    return { paused: !active() || !enabled, enabled, blocklist: settings.blocklist };
  }

  async function broadcast() {
    for (const [tabId, site] of captureTabs) {
      const settingsForTab = await captureSettings(site);
      browser.tabs.sendMessage(tabId, { kind: 'settings', settings: settingsForTab })
        .catch(() => captureTabs.delete(tabId));
    }
  }

  function arm() {
    clearTimeout(timer);
    const wait = active() ? GFqueue.delay(state) : null;
    if (wait !== null) timer = setTimeout(() => void sync(), wait);
  }

  function stopInFlight() {
    generation++;
    controller?.abort();
  }

  function post(server, token, items, signal) {
    return fetch(`${server}/api/v1/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ source: 'browser-capture', items }),
      credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer', signal,
    });
  }

  /** Send due batches until the queue is no longer due or a request fails. */
  async function sync() {
    if (syncing) return;
    syncing = true;
    try {
      for (;;) {
        const job = await serial(async () => {
          await siteAllowed('instagram');
          if (!active() || GFqueue.delay(state) !== 0) return null;
          controller = new AbortController();
          return { entries: GFqueue.batch(state), server: settings.server, token: settings.token, generation, controller };
        });
        if (!job) return;
        const timeout = setTimeout(() => job.controller.abort(), REQUEST_TIMEOUT_MS);
        let outcome;
        try {
          const response = await post(job.server, job.token, job.entries.map(entry => entry.item), job.controller.signal);
          const reply = await response.json().catch(() => null);
          const counts = [reply?.accepted, reply?.updated, reply?.rejected];
          if (response.ok && counts.every(n => Number.isInteger(n) && n >= 0) &&
              counts[0] + counts[1] + counts[2] === job.entries.length) outcome = { rejected: counts[2],
                overLimit: Number.isInteger(reply?.overLimit) && reply.overLimit >= 0 ? reply.overLimit : 0,
                overLimitResetAt: typeof reply?.overLimitResetAt === 'string' && Number.isFinite(Date.parse(reply.overLimitResetAt)) ? reply.overLimitResetAt : null };
          // A malformed batch will never succeed; count it as rejected rather than block the queue.
          else if (response.status === 400 || response.status === 413) outcome = { rejected: job.entries.length };
          else if (response.status === 401 || response.status === 403) outcome = { error: 'The server refused the device token; pair again' };
          else if (response.status === 451 || reply?.error === 'consent_required') outcome = { error: 'Accept the updated terms in Lightcone Forest' };
          else outcome = { error: `The server replied ${response.status}` };
        } catch {
          outcome = { error: 'Server unreachable' };
        } finally {
          clearTimeout(timeout);
        }
        const done = await serial(async () => {
          if (controller === job.controller) controller = null;
          if (generation !== job.generation) return true;
          if (outcome.error) GFqueue.failure(state, outcome.error);
          else GFqueue.success(state, job.entries, outcome.rejected, Date.now(), outcome.overLimit ?? 0, outcome.overLimitResetAt ?? null);
          await save();
          return !!outcome.error;
        });
        if (done) return;
      }
    } finally {
      syncing = false;
      await serial(arm);
    }
  }

  function normalizeBlocklist(value) {
    const names = String(value ?? '').split(/[\s,]+/).map(blocklistName).filter(Boolean);
    return [...new Set(names)].slice(0, 1000);
  }
  function blocklistName(name) {
    const clean = name.replace(/^\/?r\//i, '').replace(/\/$/, '').toLowerCase();
    return /^[a-z0-9_]{2,21}$/.test(clean) ? clean : null;
  }

  async function testConnection() {
    if (!settings.token) return { ok: false, message: 'Not paired. Paste a device token first.' };
    if (!await browser.permissions.contains({ origins: [GFscope.permissionPattern(settings.server)] })) {
      return { ok: false, message: 'Permission for the server was not granted. Save again to grant it.' };
    }
    try {
      // An empty batch is authenticated and then refused as invalid, so it writes nothing.
      const response = await post(settings.server, settings.token, [], AbortSignal.timeout(5000));
      const reply = await response.json().catch(() => null);
      if (response.status === 400 && /items/.test(String(reply?.error))) return { ok: true, message: 'Connected. The server accepted the device token.' };
      if (response.status === 401) return { ok: false, message: 'The server does not recognize this token. It may have been revoked.' };
      if (response.status === 403) return { ok: false, message: 'This token cannot send captures. Create a device token on Account → Devices.' };
      if (response.status === 451 || reply?.error === 'consent_required') return { ok: false, message: 'Accept the updated terms in Lightcone Forest before sending captures.' };
      return { ok: false, message: `Unexpected reply from the server (${response.status}).` };
    } catch {
      return { ok: false, message: 'Server unreachable. Check the address and that the server is running.' };
    }
  }

  async function handleUi(message) {
    switch (message?.kind) {
      case 'status': return view();
      case 'configure': {
        const server = GFscope.serverOrigin(message.server);
        if (!server || !await browser.permissions.contains({ origins: [GFscope.permissionPattern(server)] })) {
          return { ok: false, message: 'Grant permission for this server first.' };
        }
        const token = typeof message.token === 'string' ? message.token.trim() : '';
        if (token && !TOKEN.test(token)) return { ok: false, message: 'That is not a device token. Copy it from Account → Devices.' };
        if (server !== settings.server && settings.token && !token) return { ok: false, message: 'Paste a device token for the new server.' };
        // A new server or token is a new owner: discard captures queued for the old one.
        if (server !== settings.server || (token && token !== settings.token)) {
          stopInFlight();
          state = GFqueue.initial();
        }
        if (!!message.paused !== settings.paused) stopInFlight();
        settings = { ...settings, server, token: token || settings.token, paused: !!message.paused,
          blocklist: normalizeBlocklist(message.blocklist) };
        await save();
        await broadcast();
        arm();
        return { ok: true, message: settings.token ? 'Saved.' : 'Saved. Paste a device token to start sending captures.' };
      }
      case 'site': {
        const site = message.site;
        if (site !== 'reddit' && site !== 'instagram') return { ok: false, message: 'Unknown capture site.' };
        const enabled = !!message.enabled;
        if (site === 'instagram' && enabled && !await instagramPermissionGranted()) {
          return { ok: false, message: 'Permission for Instagram was not granted.' };
        }
        if (site === 'instagram') settings.captureInstagram = enabled;
        else settings.captureReddit = enabled;
        // Captures from a site that is toggled off are never sent, even queued ones.
        if (!enabled) {
          stopInFlight();
          purgeSiteQueue(site);
        }
        await save();
        await broadcast();
        arm();
        const label = site === 'instagram' ? 'Instagram' : 'Reddit';
        return { ok: true, message: `${label} capture is ${enabled ? 'on' : 'off'}.` };
      }
      case 'pause':
        settings.paused = !!message.paused;
        stopInFlight();
        await save();
        await broadcast();
        arm();
        return { ok: true, message: settings.paused ? 'Paused. Nothing is captured or sent.' : 'Capture is on.' };
      case 'clear':
        stopInFlight();
        GFqueue.clear(state);
        await save();
        arm();
        return { ok: true, message: 'Queue cleared.' };
      case 'unpair':
        stopInFlight();
        settings.token = '';
        state = GFqueue.initial();
        warnings.clear();
        await save();
        await broadcast();
        arm();
        return { ok: true, message: 'Unpaired. The token and queued captures were removed from this browser.' };
      case 'test': return testConnection();
      default: return { ok: false };
    }
  }

  async function handleCapture(message, page) {
    const site = siteOf(page);
    const allowed = await siteAllowed(site);
    if (!active() || !allowed || !Array.isArray(message.items) || message.items.length > 500) {
      if (site === 'instagram' && !allowed) void broadcast();
      return { ok: false };
    }
    let queued = 0;
    for (const raw of message.items) {
      const item = GFscope.cleanItem(raw, page);
      if (!item) continue;
      if (item.sourcePlatform === 'reddit' && settings.blocklist.includes(item.capture.subreddit.toLowerCase())) continue;
      GFqueue.enqueue(state, item);
      queued++;
    }
    if (queued) {
      await save();
      arm();
      if (GFqueue.delay(state) === 0) void sync();
    }
    // Items that fail validation here are dropped for good; the page need not resend them.
    return { ok: true, queued };
  }

  const uiPages = () => [browser.runtime.getURL('options.html'), browser.runtime.getURL('popup.html')];

  browser.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== browser.runtime.id) return undefined;
    if (uiPages().includes(sender.url)) return serial(() => handleUi(message));
    // Content scripts: top frame of a tab on an in-scope Reddit or Instagram route only.
    if (!sender.tab || sender.frameId !== 0) return undefined;
    const page = GFscope.route(sender.url ?? '');
    const site = GFscope.siteOfUrl(sender.url ?? '');
    if (message?.kind === 'capture-settings') {
      if (!site) return undefined;
      captureTabs.set(sender.tab.id, site);
      return serial(() => captureSettings(site));
    }
    if (message?.kind === 'rules-warning') {
      return serial(async () => {
        const warning = typeof message.warning === 'string' ? message.warning : message.warning ? 'layout' : null;
        if (site && page && warning) warnings.set(sender.tab.id, { site, warning });
        else warnings.delete(sender.tab.id);
        await badge();
        return { ok: true };
      });
    }
    if (message?.kind === 'capture' && page) return serial(() => handleCapture(message, page));
    return undefined;
  });

  // A new page load in a tab starts without a warning until its content script reports.
  browser.tabs.onUpdated.addListener((tabId, change) => {
    if (change.status === 'loading' && warnings.delete(tabId)) void serial(badge);
  });
  browser.tabs.onRemoved.addListener(tabId => {
    captureTabs.delete(tabId);
    if (warnings.delete(tabId)) void serial(badge);
  });
  // The alarm wakes a suspended event page; the timer gives the ~10 s cadence while awake.
  browser.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'sync') void sync(); });
  browser.alarms.create('sync', { periodInMinutes: 0.5 });
  // A fresh install has no token yet: open the pairing page.
  browser.runtime.onInstalled.addListener(({ reason }) => {
    if (reason === 'install') void ready.then(() => { if (!settings.token) void browser.runtime.openOptionsPage(); });
  });
  void serial(async () => { await badge(); arm(); });
})();
