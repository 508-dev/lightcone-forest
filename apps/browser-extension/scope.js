// Route scope and wire checks shared by the content script, the relay, the
// options page and the Node unit tests. Nothing outside this allowlist is read.
(() => {
  const origin = 'https://www.reddit.com';
  const origins = new Set([origin, 'https://old.reddit.com']);
  const instagramOrigin = 'https://www.instagram.com';
  const INSTAGRAM_PERMISSION = 'https://www.instagram.com/*';
  const LIMITS = Object.freeze({ title: 300, postText: 8000, commentText: 2000, commentsPerPost: 200, url: 4096,
    instagramCaption: 4000, instagramAltText: 1000, instagramAltTexts: 20, instagramLinks: 10 });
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
  const INSTAGRAM_DOMAINS = Object.freeze(['instagram.com', 'instagr.am', 'cdninstagram.com', 'ig.me']);
  const instagramShortcodePattern = /^[A-Za-z0-9_-]{5,40}$/;
  const instagramHandlePattern = /^[A-Za-z0-9._]{1,30}$/;
  const INSTAGRAM_RESERVED = Object.freeze(['p', 'reel', 'reels', 'explore', 'stories', 'direct', 'accounts',
    'locations', 'location', 'tags', 'audio', 'tv', 'web', 'about', 'legal', 'privacy', 'terms', 'help', 'press',
    'api', 'developer', 'developers', 'directory', 'lite', 'invites', 'challenge', 'session', 'your_activity', 'emails',
    'nametag', 'qr', 'embed', 'popular', 'topics', 'notifications', 'messages', 'create', 'select', 'graphql', 'static', 'cdn']);

  /** Capture toggles for stored settings, including old settings without the keys. */
  function captureToggles(value) {
    return { captureReddit: value?.captureReddit !== false, captureInstagram: value?.captureInstagram === true };
  }

  /** Whether a site's capture toggle is on. Instagram is off by default; Reddit is on. */
  function siteEnabled(settings, site) {
    if (site === 'instagram') return settings?.captureInstagram === true;
    return settings?.captureReddit !== false;
  }

  /** Which capture site a URL belongs to, or null. */
  function siteOfUrl(href) {
    const url = URL.parse(href);
    if (!url || url.username || url.password) return null;
    if (url.origin === instagramOrigin) return 'instagram';
    return origins.has(url.origin) ? 'reddit' : null;
  }

  /** The capture scope of a page URL: home feed, subreddit listing, post page, or null. */
  function route(href) {
    const url = URL.parse(href);
    if (!url || url.username || url.password) return null;
    if (url.origin === instagramOrigin) {
      return url.pathname === '/' ? { platform: 'instagram', kind: 'home' } : null;
    }
    if (!origins.has(url.origin)) return null;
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

  function instagramHost(host) {
    const name = host.toLowerCase().replace(/\.+$/, '');
    return INSTAGRAM_DOMAINS.some(domain => name === domain || name.endsWith(`.${domain}`));
  }

  /** IPv4 or bracketed IPv6; URL has already normalized other IPv4 spellings. */
  function ipLiteral(hostname) {
    return hostname.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname.replace(/\.$/, ''));
  }

  /** An external link by hostname, or null for platform-owned hosts, IP literals and anything else. */
  function externalOutbound(href, ownHost) {
    const url = URL.parse(href ?? '');
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        ownHost(url.hostname) || ipLiteral(url.hostname) || url.href.length > LIMITS.url) return null;
    return url.href;
  }

  /** An external link by hostname, or null for Reddit-owned hosts, IP literals and anything else. */
  function outbound(href) { return externalOutbound(href, redditHost); }

  /** An external link by hostname, or null for Instagram-owned hosts, IP literals and anything else. */
  function instagramOutbound(href) { return externalOutbound(href, instagramHost); }

  function instagramSegments(href) {
    const url = URL.parse(href ?? '', instagramOrigin);
    if (!url || url.origin !== instagramOrigin || url.username || url.password) return null;
    return url.pathname.split('/').filter(Boolean);
  }

  /** A post or Reel link from an anchor href, or null. */
  function instagramPostLink(href) {
    const segs = instagramSegments(href);
    if (!segs || !segs.length) return null;
    const handle = instagramHandlePattern.test(segs[0]) && !INSTAGRAM_RESERVED.includes(segs[0].toLowerCase());
    let kind, code;
    if (segs.length === 1) { kind = segs[0].toLowerCase(); code = ''; }
    else if (segs.length === 2) { kind = segs[0].toLowerCase(); code = segs[1]; }
    else if (segs.length === 3 && handle) { kind = segs[1].toLowerCase(); code = segs[2]; }
    else return null;
    if (!['p', 'reel', 'reels'].includes(kind)) return null;
    if (kind === 'p') {
      if (!instagramShortcodePattern.test(code)) return null;
      return { kind: 'post', sourceId: code, url: `${instagramOrigin}/p/${code}/` };
    }
    if (code && !instagramShortcodePattern.test(code)) return null;
    return { kind: 'reel' };
  }

  /** A plain profile link /<handle>/ (not a reserved path), or null. */
  function instagramProfileHandle(href) {
    const segs = instagramSegments(href);
    if (!segs || segs.length !== 1) return null;
    const handle = segs[0];
    if (!instagramHandlePattern.test(handle) || INSTAGRAM_RESERVED.includes(handle.toLowerCase())) return null;
    return handle;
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
  function cleanInstagramItem(item, page, now) {
    if (!page || page.platform !== 'instagram' || page.kind !== 'home' || item?.sourcePlatform !== 'instagram') return null;
    const sourceId = item.sourceId;
    if (!instagramShortcodePattern.test(sourceId ?? '')) return null;
    const url = `${instagramOrigin}/p/${sourceId}/`;
    if (item.url !== url || item.type !== 'note') return null;
    const handle = instagramProfileHandle(item.actor?.url);
    if (!handle || item.actor?.handle !== handle || item.actor?.url !== `${instagramOrigin}/${handle}/`) return null;
    const published = publishedAt(item.published);
    if (!published) return null;
    if (item.capture?.kind !== 'post' || typeof item.content !== 'string') return null;
    const content = item.content.trim();
    if (content.length > LIMITS.instagramCaption) return null;
    const rawAlt = item.capture.altText;
    if (!Array.isArray(rawAlt) || rawAlt.length > LIMITS.instagramAltTexts) return null;
    const altText = [];
    for (const value of rawAlt) {
      if (typeof value !== 'string') return null;
      const alt = value.trim();
      if (!alt) continue;
      if (alt.length > LIMITS.instagramAltText) return null;
      if (!altText.includes(alt)) altText.push(alt);
    }
    if (altText.length > LIMITS.instagramAltTexts) return null;
    let links;
    if (item.capture.links != null) {
      if (!Array.isArray(item.capture.links) || item.capture.links.length > LIMITS.instagramLinks) return null;
      links = [];
      for (const value of item.capture.links) {
        if (typeof value !== 'string') return null;
        const link = instagramOutbound(value);
        if (!link) return null;
        if (!links.includes(link)) links.push(link);
      }
    }
    let engagement;
    if (item.engagement != null) {
      if (typeof item.engagement !== 'object') return null;
      const counts = {};
      for (const key of ['likes', 'comments']) {
        if (item.engagement[key] != null) {
          const value = item.engagement[key];
          if (!Number.isInteger(value) || value < 0 || value > 2147483647) return null;
          counts[key] = value;
        }
      }
      if (Object.keys(counts).length) engagement = counts;
    }
    const capturedAt = now.toISOString();
    const clean = { sourcePlatform: 'instagram', sourceId, type: 'note', url, content,
      actor: { handle, url: `${instagramOrigin}/${handle}/` }, published, fetchedAt: capturedAt,
      capture: { kind: 'post', altText, ...(links?.length ? { links } : {}), capturedAt } };
    if (engagement) clean.engagement = engagement;
    return clean;
  }

  function cleanItem(item, page, now = new Date()) {
    if (item?.sourcePlatform === 'instagram' || page?.platform === 'instagram') return cleanInstagramItem(item, page, now);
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
    LIMITS, REDDIT_DOMAINS, INSTAGRAM_DOMAINS, INSTAGRAM_PERMISSION, INSTAGRAM_RESERVED, instagramOrigin,
    route, siteOfUrl, siteEnabled, captureToggles, permalink, commentPermalink, redditHost, instagramHost, outbound, instagramOutbound,
    instagramPostLink, instagramProfileHandle, serverOrigin, permissionPattern, publishedAt, publishedAtEpoch, capText, cleanItem,
  });
})();
