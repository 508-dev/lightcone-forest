// Route scope and wire checks shared by the content script, the relay, the
// options page and the Node unit tests. Nothing outside this allowlist is read.
(() => {
  const origin = 'https://www.reddit.com';
  const origins = new Set([origin, 'https://old.reddit.com']);
  const LIMITS = Object.freeze({ title: 300, postText: 8000, commentText: 2000, commentsPerPost: 200, url: 4096 });
  const sorts = '(?:best|hot|new|top|rising)';
  const sub = '([A-Za-z0-9_]{2,21})';
  const base36 = '([a-z0-9]{1,32})';
  const subPattern = /^[A-Za-z0-9_]{2,21}$/;
  const postIdPattern = /^t3_([a-z0-9]{1,32})$/;
  const commentIdPattern = /^t1_([a-z0-9]{1,32})$/;
  const parentPattern = /^t[13]_[a-z0-9]{1,32}$/;
  const homePattern = new RegExp(`^/(?:${sorts}/?)?$`);
  const listingPattern = new RegExp(`^/r/${sub}(?:/(?:${sorts}/?)?)?$`);
  // A post, optionally with its slug, or a single comment thread on it.
  const postPattern = new RegExp(`^/r/${sub}/comments/${base36}(?:/[^/]+(?:/(?:comment/)?([a-z0-9]{1,32}))?)?/?$`);
  // Aggregate pseudo-subreddits are neither the home feed nor a subreddit.
  const aggregates = new Set(['all', 'popular', 'mod', 'friends', 'random', 'randnsfw', 'myrandom']);
  // Mirrors REDDIT_DOMAINS in packages/schema/src/reddit.ts (the unit tests compare them).
  // The core refuses outbound links to these hosts, so they are dropped here.
  const REDDIT_DOMAINS = Object.freeze(['reddit.com', 'redd.it', 'redditmedia.com', 'redditstatic.com', 'redditinc.com',
    'reddithelp.com', 'redditblog.com', 'redditstatus.com', 'redditmail.com', 'redditgifts.com', 'redditspace.com', 'reddit.app']);

  /** The capture scope of a page URL: home feed, subreddit listing, post page, or null. */
  function route(href) {
    const url = URL.parse(href);
    if (!url || !origins.has(url.origin) || url.username || url.password) return null;
    if (homePattern.test(url.pathname)) return { kind: 'home' };
    const listing = listingPattern.exec(url.pathname);
    if (listing) return aggregates.has(listing[1].toLowerCase()) ? null : { kind: 'listing', subreddit: listing[1] };
    const post = postPattern.exec(url.pathname);
    if (!post || aggregates.has(post[1].toLowerCase())) return null;
    return { kind: 'post', subreddit: post[1], root: `t3_${post[2]}`, ...(post[3] ? { focus: `t1_${post[3]}` } : {}) };
  }

  /** Canonical post permalink, or null unless href is that post on that subreddit. */
  function permalink(href, subreddit, sourceId) {
    const id = postIdPattern.exec(sourceId ?? '')?.[1];
    const url = URL.parse(href ?? '', origin);
    if (!id || !subPattern.test(subreddit ?? '') || !url) return null;
    const page = route(url.href);
    if (page?.kind !== 'post' || page.root !== sourceId || page.subreddit.toLowerCase() !== subreddit.toLowerCase()) return null;
    return `${origin}/r/${subreddit}/comments/${id}/`;
  }

  /** The core's comment permalink shape; built, never read from the page. */
  function commentPermalink(subreddit, root, commentId) {
    const post = postIdPattern.exec(root ?? '')?.[1];
    const comment = commentIdPattern.exec(commentId ?? '')?.[1];
    if (!post || !comment || !subPattern.test(subreddit ?? '')) return null;
    return `${origin}/r/${subreddit}/comments/${post}/_/${comment}/`;
  }

  function redditHost(host) {
    const name = host.toLowerCase().replace(/\.+$/, '');
    return REDDIT_DOMAINS.some(domain => name === domain || name.endsWith(`.${domain}`));
  }

  /** IPv4 or bracketed IPv6; URL has already normalized other IPv4 spellings. */
  function ipLiteral(hostname) {
    return hostname.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname.replace(/\.$/, ''));
  }

  /** An external link by hostname, or null for Reddit-owned hosts, IP literals and anything else. */
  function outbound(href) {
    const url = URL.parse(href ?? '');
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        redditHost(url.hostname) || ipLiteral(url.hostname) || url.href.length > LIMITS.url) return null;
    return url.href;
  }

  /** The server origin typed into the options page, or null. */
  function serverOrigin(value) {
    const url = URL.parse(String(value ?? '').trim());
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash || url.pathname !== '/') return null;
    return url.origin;
  }

  /**
   * The host-permission match pattern for a server origin. Match patterns have
   * no port: a pattern with one is accepted and reported as granted, but never
   * matches a request, so Firefox would still apply CORS to it.
   */
  function permissionPattern(serverOrigin) {
    const url = URL.parse(serverOrigin ?? '');
    return url ? `${url.protocol}//${url.hostname}/*` : null;
  }

  /** Reddit's created-timestamp (for example 2026-12-10T10:00:00.123000+0000) as toISOString(). */
  function publishedAt(value) {
    const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:?\d\d)$/.exec(value ?? '');
    if (!parts) return null;
    const offset = parts[3] === 'Z' ? 'Z' : `${parts[3].slice(0, 3)}:${parts[3].slice(-2)}`;
    const millis = Date.parse(`${parts[1]}.${(parts[2] ?? '').padEnd(3, '0').slice(0, 3)}${offset}`);
    return Number.isFinite(millis) ? new Date(millis).toISOString() : null;
  }

  /** Old Reddit's data-timestamp (epoch milliseconds) as toISOString(), or null. */
  function publishedAtEpoch(value) {
    if (!/^\d{1,15}$/.test(String(value ?? ''))) return null;
    const millis = Number(value);
    if (!Number.isSafeInteger(millis)) return null;
    const date = new Date(millis);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }

  /** Cap text without splitting a UTF-16 surrogate pair. */
  function capText(text, limit) {
    const capped = String(text ?? '').slice(0, limit);
    return /[\uD800-\uDBFF]$/.test(capped) ? capped.slice(0, -1) : capped;
  }

  const int32 = value => Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;

  /**
   * Rebuild a capture from scratch in the exact shape the core accepts, or
   * return null. Only listed fields survive, so author data never leaves here.
   * `page` is the route of the tab that produced it.
   */
  function cleanItem(item, page, now = new Date()) {
    const subreddit = item?.capture?.subreddit;
    if (!page || item?.sourcePlatform !== 'reddit' || !subPattern.test(subreddit ?? '')) return null;
    if (page.subreddit && page.subreddit.toLowerCase() !== subreddit.toLowerCase()) return null;
    if (!int32(item.engagement?.score)) return null;
    const capturedAt = now.toISOString();
    const kind = item.capture.kind;
    const content = typeof item.content === 'string' ? item.content : '';
    let clean;
    if (kind === 'post') {
      const url = permalink(item.url, subreddit, item.sourceId);
      const title = typeof item.title === 'string' ? item.title.trim() : '';
      const comments = item.engagement.comments;
      if (!url || url !== item.url || !title || title.length > LIMITS.title || content.length > LIMITS.postText ||
          !int32(comments) || comments < 0 || (page.kind === 'post' && page.root !== item.sourceId)) return null;
      clean = { sourcePlatform: 'reddit', sourceId: item.sourceId, type: 'note', title, url,
        engagement: { score: item.engagement.score, comments }, capture: { kind, subreddit, capturedAt } };
      if (item.capture.outboundUrl != null) {
        const link = outbound(item.capture.outboundUrl);
        if (!link) return null;
        clean.capture.outboundUrl = link;
      }
      if (content.trim()) clean.content = content;
    } else if (kind === 'comment') {
      const parent = item.thread?.parent ?? '';
      if (page.kind !== 'post' || !commentIdPattern.test(item.sourceId ?? '') || item.thread?.root !== page.root ||
          !parentPattern.test(parent) || (parent.startsWith('t3_') && parent !== page.root) ||
          !content.trim() || content.length > LIMITS.commentText) return null;
      clean = { sourcePlatform: 'reddit', sourceId: item.sourceId, type: 'note', content,
        url: commentPermalink(subreddit, page.root, item.sourceId), thread: { root: page.root, parent },
        engagement: { score: item.engagement.score }, capture: { kind, subreddit, capturedAt } };
    } else return null;
    const published = publishedAt(item.published);
    if (published) clean.published = published;
    clean.fetchedAt = capturedAt;
    return clean;
  }

  globalThis.GFscope = Object.freeze({
    LIMITS, REDDIT_DOMAINS, route, permalink, commentPermalink, redditHost, outbound, serverOrigin, permissionPattern, publishedAt, publishedAtEpoch, capText, cleanItem,
  });
})();
