// Passive capture: observe what Reddit or Instagram has rendered on screen.
// Never scroll, click, expand, open or fetch anything. Out-of-scope routes and
// sites toggled off read no DOM.
(() => {
  const RULES_GRACE_MS = 5000;
  let settings = { paused: true, enabled: false, blocklist: [] };
  let current = null;      // the URL being observed, or null when out of scope
  let page = null;
  let arrivedAt = 0;
  let scheduled = false;
  let watching = false;
  let warning = null;      // null until reported, so the relay always hears this page's state
  const observed = new Set();
  const inView = new Set();
  const sent = new Map();       // sourceId -> last snapshot sent (excluding capture times)
  const pending = new Set();
  const commentsByPost = new Map();
  const snapshot = item => JSON.stringify({ ...item, fetchedAt: undefined, capture: { ...item.capture, capturedAt: undefined } });

  const intersections = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting && entry.intersectionRatio > 0 && observed.has(entry.target)) inView.add(entry.target);
      else inView.delete(entry.target);
    }
    schedule();
  }, { threshold: [0, 0.01] });
  const mutations = new MutationObserver(schedule);

  function reset() {
    intersections.disconnect();
    mutations.disconnect();
    watching = false;
    observed.clear();
    inView.clear();
    sent.clear();
    warning = null;
  }

  function setWarning(value) {
    if (warning === value) return;
    warning = value;
    browser.runtime.sendMessage({ kind: 'rules-warning', warning }).catch(() => {});
  }

  const rulesFor = value => value?.platform === 'instagram' ? globalThis.GFinstagramRules : globalThis.GFrules;

  function capture() {
    if (!page || settings.paused || !settings.enabled || document.visibilityState !== 'visible') {
      return { items: [], results: 0, broken: 0, language: 0 };
    }
    const rules = rulesFor(page);
    const items = [];
    let results = 0, broken = 0, language = 0;
    for (const card of inView) {
      const result = rules.extract(card, page, settings.blocklist);
      if (result.skip === 'not-visible') continue;
      results++;
      if (result.broken) broken++;
      if (result.broken === 'language') language++;
      const item = result.item;
      if (!item || pending.has(item.sourceId) || sent.get(item.sourceId) === snapshot(item)) continue;
      if (item.capture.kind === 'comment') {
        const ids = commentsByPost.get(item.thread.root) ?? new Set();
        if (ids.size >= GFscope.LIMITS.commentsPerPost && !ids.has(item.sourceId)) continue;
        ids.add(item.sourceId);
        commentsByPost.set(item.thread.root, ids);
      }
      items.push(item);
    }
    if (items.length) send(items);
    return { items, results, broken, language };
  }

  function send(items) {
    for (const item of items) pending.add(item.sourceId);
    browser.runtime.sendMessage({ kind: 'capture', items }).then(reply => {
      if (!reply?.ok) return;
      for (const item of items) sent.set(item.sourceId, snapshot(item));
      while (sent.size > 5000) sent.delete(sent.keys().next().value);
    }).catch(() => {}).finally(() => { for (const item of items) pending.delete(item.sourceId); });
  }

  function refresh() {
    scheduled = false;
    if (location.href !== current) {
      reset();
      current = location.href;
      page = GFscope.route(current);
      arrivedAt = performance.now();
    }
    if (!page) { setWarning(false); return; }
    if (!settings.enabled) {
      for (const card of observed) intersections.unobserve(card);
      observed.clear();
      inView.clear();
      setWarning(false);
      return;
    }
    if (!watching) {
      mutations.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
      watching = true;
    }
    const cards = new Set(rulesFor(page).cards(page));
    for (const card of observed) {
      if (cards.has(card)) continue;
      intersections.unobserve(card);
      observed.delete(card);
      inView.delete(card);
    }
    for (const card of cards) {
      if (observed.has(card)) continue;
      observed.add(card);
      intersections.observe(card);
    }
    const { results, broken, language } = capture();
    // A supported page with no recognizable posts, or only unreadable ones, means the rules are stale.
    const settled = performance.now() - arrivedAt > RULES_GRACE_MS;
    if (!cards.size) setWarning(settled ? 'layout' : false);
    else if (results) {
      if (language && language === results) setWarning('language');
      else setWarning(broken === results ? 'layout' : false);
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(refresh);
  }

  function configure(value) {
    if (!value || typeof value !== 'object') return;
    settings = { paused: !!value.paused, enabled: value.enabled !== false,
      blocklist: Array.isArray(value.blocklist) ? value.blocklist : [] };
    if (settings.paused || !settings.enabled) sent.clear();
    schedule();
  }
  const loadSettings = () => browser.runtime.sendMessage({ kind: 'capture-settings' }).then(configure).catch(() => {});

  // Settings arrive from the relay; this script never reads extension storage.
  browser.runtime.onMessage.addListener((message, sender) => {
    if (sender.id === browser.runtime.id && !sender.tab && message?.kind === 'settings') configure(message.settings);
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') loadSettings(); schedule(); });
  window.addEventListener('popstate', schedule);
  // Notices single-page navigation (history.pushState) without patching the page's functions.
  setInterval(() => { if (location.href !== current) schedule(); else if (page) schedule(); }, 1000);
  setInterval(loadSettings, 30000);
  loadSettings();
  refresh();
})();
