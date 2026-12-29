// Every Reddit selector and attribute name lives here. Markup the rules don't
// recognize fails closed: nothing is emitted and the popup badge turns amber.
(() => {
  const selectors = Object.freeze({
    feedPost: 'shreddit-feed shreddit-post',
    post: 'shreddit-post',
    comment: 'shreddit-comment',
    postBody: '[slot="text-body"]',
    commentBody: '[slot="comment"]',
    hidden: '[hidden], [inert], [aria-hidden="true"]',
    // Inside a post card: crossposts, content gates, blurred NSFW or spoiler media, ads.
    postSkipChild: 'shreddit-post, [slot="crosspost"], [slot="content-gate"], shreddit-blurred-container, shreddit-spoiler, shreddit-ad-post',
    // Around a post card or on the page: ads and quarantine interstitials.
    postSkipAncestor: 'shreddit-ad-post, [promoted], [is-promoted]',
    // A quarantined community's interstitial. A quarantined post's own flag is in postFlags;
    // it must not stop the other posts on a mixed feed.
    quarantinePage: 'shreddit-quarantine-interstitial',
  });
  const attrs = Object.freeze({
    id: ['thingid', 'id'], subreddit: ['subreddit-prefixed-name', 'subreddit-name'], permalink: 'permalink',
    title: 'post-title', outbound: 'content-href', published: 'created-timestamp', score: 'score',
    comments: 'comment-count', parent: 'parentid', postType: 'post-type',
    // Read only to reject bots and deleted accounts; never copied into a capture.
    author: 'author',
  });
  const postFlags = ['promoted', 'is-promoted', 'over-18', 'over18', 'nsfw', 'is-nsfw', 'spoiler', 'is-spoiler',
    'is-crosspost', 'crosspost-root', 'quarantined', 'is-quarantined', 'is-blocked'];
  const commentFlags = ['deleted', 'is-deleted', 'removed', 'is-removed', 'collapsed', 'is-collapsed',
    'stickied', 'is-stickied'];
  const botAuthors = /^(?:automoderator|\[deleted\]|\[removed\])$/i;

  const flagged = (get, name) => { const value = get(name); return value != null && !['false', '0'].includes(value.toLowerCase()); };
  const first = (get, names) => names.map(get).find(Boolean) ?? '';
  function integer(value) {
    return value != null && /^-?\d{1,10}$/.test(value.trim()) ? Number(value) : null;
  }
  function normalizeSubreddit(value) { return String(value ?? '').replace(/^\/?r\//i, ''); }

  /** Why a post is skipped, from its attributes alone (`get` reads one attribute), or null. */
  function postSkipReason(get, blocklist) {
    const flag = postFlags.find(name => flagged(get, name));
    if (flag) return flag;
    if (/^(?:crosspost|ad|promoted)$/i.test(get(attrs.postType) ?? '')) return 'post-type';
    const subreddit = normalizeSubreddit(first(get, attrs.subreddit)).toLowerCase();
    if (subreddit && blocklist.includes(subreddit)) return 'blocklist';
    return null;
  }

  /** Why a comment is skipped, from its attributes alone, or null. */
  function commentSkipReason(get) {
    const flag = commentFlags.find(name => flagged(get, name));
    if (flag) return flag;
    if (botAuthors.test(get(attrs.author) ?? '')) return 'bot-or-deleted';
    return null;
  }

  /** Why a reply is skipped because of an ancestor: a collapsed thread or a bot or moderator sticky. */
  function ancestorSkipReason(get) {
    const flag = ['collapsed', 'is-collapsed', 'stickied', 'is-stickied'].find(name => flagged(get, name));
    return flag ?? (/^automoderator$/i.test(get(attrs.author) ?? '') ? 'bot' : null);
  }

  // Old Reddit's markup. The page layout is #siteTable for listings and the post;
  // comments are under .commentarea. Authors are read only to reject bots and
  // deleted accounts; data-author-fullname is never read.
  const oldSelectors = Object.freeze({
    layout: '#siteTable, .commentarea',
    feedPost: '#siteTable div.thing.link',
    postInPage: '#siteTable div.thing.link',
    post: 'div.thing.link',
    comment: 'div.thing.comment',
    commentsInPage: '.commentarea div.thing.comment',
    postTitle: 'p.title > a.title',
    postBody: '.expando .usertext-body .md',
    commentBody: ':scope > .entry .usertext-body .md',
    commentScore: ':scope > .entry .tagline .score.unvoted',
    promoted: '.promoted',
    nsfw: '.over18',
    spoiler: '.spoiler',
    crosspost: '.crosspost',
    stickied: '.stickied',
    collapsed: '.collapsed',
    noncollapsed: '.noncollapsed',
    deleted: '.deleted',
    removed: '.removed',
    morechildren: '.morechildren',
    // The real old-Reddit quarantine markup is not verified against a live page
    // (the skeleton has none). Detect broadly and fail closed: a quarantine
    // class on a post or inside it skips that post; a quarantine class anywhere
    // outside a post thing, the interstitial, or a quarantine form action skips
    // the whole page.
    quarantineClass: '[class*="quarantine" i]',
    quarantineInterstitial: '.interstitial, .interstitial-page',
    quarantineForm: 'form[action*="quarantine" i]',
  });
  const oldAttrs = Object.freeze({
    id: ['data-fullname'], subreddit: ['data-subreddit-prefixed', 'data-subreddit'], permalink: 'data-permalink',
    outbound: 'data-url', published: 'data-timestamp', score: 'data-score', comments: 'data-comments-count',
    author: 'data-author', subredditType: 'data-subreddit-type', promoted: 'data-promoted', nsfw: 'data-nsfw',
    spoiler: 'data-spoiler',
    // A crosspost has data-target-root-fullname and data-crosspost-root-* attributes.
    // data-num-crossposts is how often this post was crossposted, not that it is one.
    crosspost: ['data-target-root-fullname', 'data-target-parent-fullname', 'data-crosspost-root-title',
      'data-crosspost-root-score', 'data-crosspost-root-num-comments', 'data-crosspost-root-author',
      'data-crosspost-root-subreddit', 'data-crosspost-root-time'],
  });
  const newLayout = 'shreddit-app, shreddit-feed, shreddit-post, shreddit-comment, shreddit-comment-tree, ' +
    'shreddit-ad-post, shreddit-quarantine-interstitial, shreddit-blurred-container, shreddit-spoiler';

  function oldPostSkipReason(get, blocklist, hasClass = () => false) {
    if (flagged(get, oldAttrs.promoted) || hasClass('promoted')) return 'promoted';
    if (flagged(get, oldAttrs.nsfw) || hasClass('over18')) return 'nsfw';
    if (flagged(get, oldAttrs.spoiler) || hasClass('spoiler')) return 'spoiler';
    if (oldAttrs.crosspost.some(name => get(name) != null) || hasClass('crosspost')) return 'crosspost';
    if ((get(oldAttrs.subredditType) ?? '').toLowerCase() === 'quarantined') return 'quarantined';
    const subreddit = normalizeSubreddit(first(get, oldAttrs.subreddit)).toLowerCase();
    if (subreddit && blocklist.includes(subreddit)) return 'blocklist';
    return null;
  }

  function oldCommentSkipReason(get, hasClass = () => false) {
    if (hasClass('collapsed') || !hasClass('noncollapsed')) return 'collapsed';
    if (hasClass('stickied')) return 'stickied';
    if (hasClass('deleted')) return 'deleted';
    if (hasClass('removed')) return 'removed';
    if (botAuthors.test(get(oldAttrs.author) ?? '')) return 'bot-or-deleted';
    return null;
  }

  function oldAncestorSkipReason(get, hasClass = () => false) {
    if (hasClass('collapsed') || !hasClass('noncollapsed')) return 'collapsed';
    if (hasClass('stickied')) return 'stickied';
    return /^automoderator$/i.test(get(oldAttrs.author) ?? '') ? 'bot' : null;
  }

  const classCheck = element => name => element.matches(`.${name}`);

  function oldQuarantinePage(doc) {
    if (!doc?.querySelector) return false;
    if (doc.querySelector(oldSelectors.quarantineInterstitial) || doc.querySelector(oldSelectors.quarantineForm)) return true;
    if (typeof doc.querySelectorAll !== 'function') return false;
    for (const element of doc.querySelectorAll(oldSelectors.quarantineClass)) {
      if (!element.closest?.(oldSelectors.post)) return true;
    }
    return false;
  }

  function oldPostHasQuarantineMark(card) {
    if (card.matches?.(oldSelectors.quarantineClass)) return true;
    if (typeof card.querySelectorAll !== 'function') return false;
    return [...card.querySelectorAll(oldSelectors.quarantineClass)]
      .some(element => element.closest?.(oldSelectors.post) === card);
  }

  function oldDomPostSkip(card, blocklist) {
    if (oldPostHasQuarantineMark(card)) return 'quarantined';
    if (oldQuarantinePage(card.ownerDocument)) return 'quarantined';
    const hasClass = name => card.matches(`.${name}`) || (['promoted', 'over18', 'spoiler'].includes(name) && !!card.closest(`.${name}`));
    return oldPostSkipReason(getter(card), blocklist, hasClass);
  }

  function oldPostItem(card, page, blocklist) {
    if (card.parentElement?.closest(oldSelectors.post)) return { skip: 'nested' };
    if (!visible(card)) return { skip: 'not-visible' };
    const skip = oldDomPostSkip(card, blocklist);
    if (skip) return { skip };
    const get = getter(card);
    const subreddit = normalizeSubreddit(first(get, oldAttrs.subreddit)) || page.subreddit || '';
    const sourceId = first(get, oldAttrs.id);
    const url = GFscope.permalink(get(oldAttrs.permalink), subreddit, sourceId);
    const title = GFscope.capText((card.querySelector(oldSelectors.postTitle)?.textContent ?? '').trim(), GFscope.LIMITS.title).trim();
    const score = integer(get(oldAttrs.score));
    const comments = integer(get(oldAttrs.comments));
    if (!url || !title || score === null || comments === null) return { broken: 'post-fields' };
    const body = card.querySelector(oldSelectors.postBody);
    const content = visible(body) ? GFscope.capText(body.innerText.trim(), GFscope.LIMITS.postText) : '';
    const rawOutbound = (get(oldAttrs.outbound) ?? '').trim();
    const outboundUrl = GFscope.outbound(rawOutbound.startsWith('//') ? `https:${rawOutbound}` : rawOutbound);
    const published = GFscope.publishedAtEpoch(get(oldAttrs.published));
    const item = GFscope.cleanItem({ sourcePlatform: 'reddit', sourceId, title, url, content, published,
      engagement: { score, comments }, capture: { kind: 'post', subreddit, ...(outboundUrl ? { outboundUrl } : {}) } }, page);
    return item ? { item } : { skip: 'out-of-scope' };
  }

  function oldCommentItem(card, page, blocklist, post) {
    if (!visible(card)) return { skip: 'not-visible' };
    // Never capture comments under a skipped, blocked or unrecognized thread.
    if (!post) return { broken: 'no-post' };
    if (oldDomPostSkip(post, blocklist)) return { skip: 'thread-skipped' };
    const get = getter(card);
    const own = oldCommentSkipReason(get, classCheck(card));
    if (own) return { skip: own };
    for (let node = card.parentElement?.closest(oldSelectors.comment); node; node = node.parentElement?.closest(oldSelectors.comment)) {
      const skip = oldAncestorSkipReason(getter(node), classCheck(node));
      if (skip) return { skip: `parent-${skip}` };
    }
    const parentCard = card.parentElement?.closest(oldSelectors.comment);
    // On a comment-permalink page the focused comment has no ancestor card, so
    // its real parent is not on the page; skip it but keep its descendants.
    if (!parentCard && page.focus) return { skip: 'parent-unknown' };
    const body = card.querySelector(oldSelectors.commentBody);
    if (!body) return { broken: 'comment-body' };
    if (!visible(body)) return { skip: 'not-visible' };
    const content = GFscope.capText(body.innerText.trim(), GFscope.LIMITS.commentText);
    if (!content || /^\[(?:deleted|removed)\]$/i.test(content)) return { skip: 'deleted' };
    const scoreElement = card.querySelector(oldSelectors.commentScore);
    const score = scoreElement ? integer(scoreElement.getAttribute('title')) : null;
    if (score === null) return { skip: 'score-hidden' };
    const parent = (parentCard ? first(getter(parentCard), oldAttrs.id) : '') || page.root;
    // Use the post card's subreddit so the comment permalink matches the post's casing.
    const subreddit = normalizeSubreddit(first(getter(post), oldAttrs.subreddit)) || page.subreddit;
    const item = GFscope.cleanItem({ sourcePlatform: 'reddit', sourceId: first(get, oldAttrs.id), content,
      thread: { root: page.root, parent }, engagement: { score }, capture: { kind: 'comment', subreddit } }, page);
    return item ? { item } : { broken: 'comment-fields' };
  }

  function oldThreadPost(page) {
    return [...document.querySelectorAll(oldSelectors.postInPage)].find(card =>
      first(getter(card), oldAttrs.id) === page.root && !card.parentElement?.closest(oldSelectors.post)) ?? null;
  }

  const getter = element => name => element.getAttribute(name);

  function visible(element) {
    if (!element || element.closest(selectors.hidden) ||
        !element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth;
  }

  function domPostSkip(card, blocklist) {
    return postSkipReason(getter(card), blocklist) ??
      (card.querySelector(selectors.postSkipChild) ? 'gated-content' : null) ??
      (card.parentElement?.closest(selectors.postSkipAncestor) ? 'promoted' : null) ??
      (card.ownerDocument.querySelector(selectors.quarantinePage) ? 'quarantined' : null);
  }

  // Each result is {item}, {skip: reason} or {broken: reason}; only items are sent.
  function extractPost(card, page, blocklist) {
    if (card.parentElement?.closest(selectors.post)) return { skip: 'nested' };
    if (!visible(card)) return { skip: 'not-visible' };
    const skip = domPostSkip(card, blocklist);
    if (skip) return { skip };
    const get = getter(card);
    const subreddit = normalizeSubreddit(first(get, attrs.subreddit)) || page.subreddit || '';
    const sourceId = first(get, attrs.id);
    const url = GFscope.permalink(get(attrs.permalink), subreddit, sourceId);
    const title = GFscope.capText((get(attrs.title) ?? '').trim(), GFscope.LIMITS.title).trim();
    const score = integer(get(attrs.score));
    const comments = integer(get(attrs.comments));
    if (!url || !title || score === null || comments === null) return { broken: 'post-fields' };
    const body = card.querySelector(selectors.postBody);
    const content = visible(body) ? GFscope.capText(body.innerText.trim(), GFscope.LIMITS.postText) : '';
    const outboundUrl = GFscope.outbound(get(attrs.outbound));
    const item = GFscope.cleanItem({ sourcePlatform: 'reddit', sourceId, title, url, content, published: get(attrs.published),
      engagement: { score, comments }, capture: { kind: 'post', subreddit, ...(outboundUrl ? { outboundUrl } : {}) } }, page);
    return item ? { item } : { skip: 'out-of-scope' };
  }

  function extractComment(card, page, blocklist, post) {
    if (!visible(card)) return { skip: 'not-visible' };
    // Never capture comments under a skipped, blocked or unrecognized thread.
    if (!post) return { broken: 'no-post' };
    if (domPostSkip(post, blocklist)) return { skip: 'thread-skipped' };
    const own = commentSkipReason(getter(card));
    if (own) return { skip: own };
    for (let node = card.parentElement?.closest(selectors.comment); node; node = node.parentElement?.closest(selectors.comment)) {
      const skip = ancestorSkipReason(getter(node));
      if (skip) return { skip: `parent-${skip}` };
    }
    const body = [...card.querySelectorAll(selectors.commentBody)].find(element => element.closest(selectors.comment) === card);
    if (!body) return { broken: 'comment-body' };
    if (!visible(body)) return { skip: 'not-visible' };
    const content = GFscope.capText(body.innerText.trim(), GFscope.LIMITS.commentText);
    if (!content || /^\[(?:deleted|removed)\]$/i.test(content)) return { skip: 'deleted' };
    const get = getter(card);
    const parentCard = card.parentElement?.closest(selectors.comment);
    const parent = get(attrs.parent) || (parentCard ? first(getter(parentCard), attrs.id) : page.root);
    const score = integer(get(attrs.score));
    // Use the post card's subreddit so the comment permalink matches the post's casing.
    const subreddit = normalizeSubreddit(first(getter(post), attrs.subreddit)) || page.subreddit;
    if (score === null) return { broken: 'comment-fields' };
    const item = GFscope.cleanItem({ sourcePlatform: 'reddit', sourceId: first(get, attrs.id), content,
      thread: { root: page.root, parent }, engagement: { score }, capture: { kind: 'comment', subreddit } }, page);
    return item ? { item } : { broken: 'comment-fields' };
  }

  /** Which Reddit layout the page uses: 'old', 'new' or null when neither or both are present. */
  function layout(doc = globalThis.document) {
    if (!doc?.querySelector) return null;
    const oldPresent = !!doc.querySelector(oldSelectors.layout);
    const newPresent = !!doc.querySelector(newLayout);
    if (oldPresent === newPresent) return null;
    return oldPresent ? 'old' : 'new';
  }

  /** Candidate elements for a page in scope. Only called after GFscope.route() accepted the URL. */
  function cards(page) {
    const kind = layout();
    if (kind === 'old') {
      if (page.kind !== 'post') return [...document.querySelectorAll(oldSelectors.feedPost)];
      return [...document.querySelectorAll(`${oldSelectors.postInPage}, ${oldSelectors.commentsInPage}`)];
    }
    if (kind === 'new') {
      if (page.kind !== 'post') return [...document.querySelectorAll(selectors.feedPost)];
      return [...document.querySelectorAll(`${selectors.post}, ${selectors.comment}`)];
    }
    return [];
  }

  function threadPost(page) {
    return [...document.querySelectorAll(selectors.post)].find(card =>
      first(getter(card), attrs.id) === page.root && !card.parentElement?.closest(selectors.post)) ?? null;
  }

  function extract(card, page, blocklist) {
    const kind = layout();
    if (kind === 'old') {
      if (oldQuarantinePage(card.ownerDocument ?? globalThis.document)) return { skip: 'quarantined' };
      if (card.matches(oldSelectors.post)) return oldPostItem(card, page, blocklist);
      if (card.matches(oldSelectors.comment)) {
        if (page.kind !== 'post') return { skip: 'not-a-post-page' };
        return oldCommentItem(card, page, blocklist, oldThreadPost(page));
      }
      return { skip: 'not-a-card' };
    }
    if (kind === 'new') {
      if (card.matches(selectors.post)) return extractPost(card, page, blocklist);
      if (page.kind !== 'post') return { skip: 'not-a-post-page' };
      return extractComment(card, page, blocklist, threadPost(page));
    }
    return { skip: 'unknown-layout' };
  }

  globalThis.GFrules = Object.freeze({ selectors, attrs, oldSelectors, oldAttrs, newLayout, postSkipReason, commentSkipReason, ancestorSkipReason,
    oldPostSkipReason, oldCommentSkipReason, oldAncestorSkipReason, integer, normalizeSubreddit, layout, cards, extract, visible });
})();
