// The capture queue as plain data, so the relay and the Node tests share it.
// The relay keeps it in storage.local and serializes every change.
(() => {
  const CAP = 5000;              // queued items; the oldest are dropped first
  const BATCH = 100;             // items per POST
  const SOON = 50;               // sync without waiting once this many are queued
  const INTERVAL_MS = 10_000;    // otherwise sync ~10 s after the oldest item arrived
  const BACKOFF_BASE_MS = 10_000;
  const BACKOFF_MAX_MS = 5 * 60_000;
  const SEEN_MAX = 20_000;

  function initial() {
    return { queue: [], dropped: 0, rejected: 0, overLimit: 0, overLimitResetAt: null, failures: 0, nextAttempt: 0, lastSync: null, lastAttempt: null,
      lastResult: 'Not synced yet', day: '', posts: 0, comments: 0, instagramPosts: 0, seen: [] };
  }

  const utcDay = now => new Date(now).toISOString().slice(0, 10);

  /** Queue the latest snapshot of an item, keeping its place if it is already queued. */
  function enqueue(state, item, now = Date.now()) {
    const day = utcDay(now);
    if (state.day !== day) Object.assign(state, { day, posts: 0, comments: 0, instagramPosts: 0, seen: [] });
    if (state.overLimitResetAt && Date.parse(state.overLimitResetAt) <= now) Object.assign(state, { overLimit: 0, overLimitResetAt: null });
    if (!state.seen.includes(item.sourceId)) {
      state.seen.push(item.sourceId);
      if (state.seen.length > SEEN_MAX) state.seen.shift();
      if (item.sourcePlatform === 'instagram') state.instagramPosts++;
      else if (item.capture.kind === 'post') state.posts++; else state.comments++;
    }
    const entry = { key: crypto.randomUUID(), at: now, item };
    const index = state.queue.findIndex(queued => queued.item.sourceId === item.sourceId);
    if (index >= 0) state.queue[index] = { ...entry, at: state.queue[index].at };
    else state.queue.push(entry);
    const overflow = Math.max(0, state.queue.length - CAP);
    if (overflow) {
      state.queue.splice(0, overflow);
      state.dropped += overflow;
    }
    return state;
  }

  function batch(state) { return state.queue.slice(0, BATCH); }

  /** Milliseconds until the next sync is due, or null when there is nothing to send. */
  function delay(state, now = Date.now()) {
    if (!state.queue.length) return null;
    if (now < state.nextAttempt) return state.nextAttempt - now;
    if (state.failures || state.queue.length >= SOON) return 0;
    return Math.max(0, state.queue[0].at + INTERVAL_MS - now);
  }

  function backoff(failures) { return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 10)); }

  function failure(state, message, now = Date.now()) {
    state.failures++;
    state.nextAttempt = now + backoff(state.failures);
    state.lastAttempt = new Date(now).toISOString();
    state.lastResult = `${message}; retrying in ${Math.round(backoff(state.failures) / 1000)} s`;
    return state;
  }

  /** Remove the sent entries. A newer snapshot queued meanwhile has a new key and stays. */
  function success(state, entries, rejected = 0, now = Date.now(), overLimit = 0, overLimitResetAt = null) {
    const keys = new Set(entries.map(entry => entry.key));
    state.queue = state.queue.filter(entry => !keys.has(entry.key));
    state.failures = 0;
    state.nextAttempt = 0;
    state.lastSync = state.lastAttempt = new Date(now).toISOString();
    state.rejected += rejected;
    if (state.overLimitResetAt && Date.parse(state.overLimitResetAt) <= now) Object.assign(state, { overLimit: 0, overLimitResetAt: null });
    state.overLimit = (state.overLimit ?? 0) + overLimit;
    if (overLimit && overLimitResetAt) state.overLimitResetAt = overLimitResetAt;
    if (rejected) state.lastResult = `Synced; the server rejected ${rejected} of ${entries.length}`;
    else if (overLimit) state.lastResult = `Synced ${entries.length}; ${overLimit} saved over today's limit (not in today's edition)`;
    else state.lastResult = `Synced ${entries.length}`;
    return state;
  }

  function clear(state) {
    state.queue = [];
    state.failures = 0;
    state.nextAttempt = 0;
    return state;
  }

  /** Remove queued items for one capture site, leaving the other site alone. */
  function removeSite(state, site) {
    const platform = item => item?.sourcePlatform === 'instagram' ? 'instagram' : 'reddit';
    const before = state.queue.length;
    state.queue = state.queue.filter(entry => platform(entry.item) !== site);
    return before - state.queue.length;
  }

  function overLimitCount(state, now = Date.now()) {
    if (state.overLimitResetAt && Date.parse(state.overLimitResetAt) <= now) return 0;
    return state.overLimit ?? 0;
  }

  globalThis.GFqueue = Object.freeze({ CAP, BATCH, SOON, INTERVAL_MS, initial, enqueue, batch, delay, backoff, failure, success, clear, removeSite, overLimitCount });
})();
