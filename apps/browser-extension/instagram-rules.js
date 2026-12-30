// Every Instagram selector, attribute name and text anchor lives here. Markup
// the rules don't recognize fails closed: nothing is emitted and the popup
// badge turns amber. English UI anchors are noted in docs/DEVELOPMENT.md.
(() => {
  const selectors = Object.freeze({
    card: 'article',
    hidden: '[hidden], [inert], [aria-hidden="true"]',
    links: 'a[href]',
    time: 'time[datetime]',
    mediaImage: 'ul li img[alt]',
    avatarAncestors: 'a, [role="link"], header',
    caption: 'span[dir] > div > span[dir]',
    textBlocks: 'span, div, a, button',
    buttons: 'button, [role="button"]',
    sections: 'section',
    likeCount: 'section [dir]',
    commentLink: 'a[href], button, [role="button"], [role="link"]',
  });
  const markers = Object.freeze({
    sponsored: 'sponsored',
    suggested: 'suggested for you',
    follow: 'follow',
  });

  const getter = element => name => element.getAttribute(name);
  const text = element => String(element?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const textLower = element => text(element).toLowerCase();

  function languageAllowed(doc = globalThis.document) {
    const root = doc?.documentElement;
    const raw = root && root.lang !== undefined ? root.lang : root?.getAttribute?.('lang');
    return String(raw ?? '').trim().toLowerCase().startsWith('en');
  }

  function visible(element) {
    if (!element || element.closest(selectors.hidden) ||
        !element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth;
  }

  function parseCount(value) {
    const raw = String(value ?? '').trim();
    if (!/^\d[\d,\s]*$/.test(raw)) return null;
    const compact = raw.replace(/\s/g, '');
    if (compact.includes(',') && !/^\d{1,3}(?:,\d{3})+$/.test(compact)) return null;
    const digits = compact.replace(/,/g, '');
    if (!/^\d{1,10}$/.test(digits)) return null;
    const number = Number(digits);
    return Number.isInteger(number) && number >= 0 && number <= 2147483647 ? number : null;
  }

  const likeLine = /^(?:Liked by\b|[0-9][0-9,.\s]*\s+(?:likes?|others?)\b)/i;

  function likesFromText(value) {
    const line = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (!line) return null;
    let match = /^([0-9][0-9,.\s]*)\s+likes?$/i.exec(line);
    if (match) return parseCount(match[1]);
    match = /^Liked by\b.*\band\s+([0-9][0-9,.\s]*)\s+others?$/i.exec(line);
    if (match) {
      const count = parseCount(match[1]);
      if (count === null) return null;
      const total = count + 1; // the named liker plus the N others
      return total <= 2147483647 ? total : null;
    }
    match = /^([0-9][0-9,.\s]*)\s+others?$/i.exec(line);
    return match ? parseCount(match[1]) : null;
  }

  function commentsFromText(value) {
    const line = String(value ?? '').replace(/\s+/g, ' ').trim();
    const match = /^View all ([0-9][0-9,.\s]*) comments?$/i.exec(line);
    return match ? parseCount(match[1]) : null;
  }

  function hasMarker(card, marker) {
    for (const element of card.querySelectorAll(selectors.textBlocks)) {
      if (textLower(element) === marker) return true;
    }
    return false;
  }

  function hasFollowButton(card) {
    for (const element of card.querySelectorAll(selectors.buttons)) {
      if (textLower(element) === markers.follow) return true;
    }
    return false;
  }

  function captionElement(card) {
    return card.querySelector(selectors.caption);
  }

  function captionText(card, caption) {
    if (!caption) return '';
    const raw = typeof caption.innerText === 'string' ? caption.innerText : caption.textContent;
    const trimmed = String(raw ?? '').trim();
    return GFscope.capText(trimmed, GFscope.LIMITS.instagramCaption).trim();
  }

  function captionLinks(caption) {
    const links = [];
    const pattern = /https?:\/\/[^\s<>"'`]+/gi;
    for (const match of caption.matchAll(pattern)) {
      if (links.length >= GFscope.LIMITS.instagramLinks) break;
      const raw = match[0].replace(/[.,;:!?)\]}]+$/u, '');
      const link = GFscope.instagramOutbound(raw);
      if (link && !links.includes(link)) links.push(link);
    }
    return links;
  }

  const generatedAltStart = /^(?:photos?|videos?|reels?|images?|gifs?|clips?)(?:\s+(?:shared|posted))?\s+by\s+/i;
  const taggingClause = /\btagging\s+(?:@[A-Za-z0-9._]+(?:\s*(?:,|&|\band\b)\s*(?:and\b\s*)?@[A-Za-z0-9._]+)*)/gi;
  const mentionToken = /@[A-Za-z0-9._]+/g;

  function firstSentenceEnd(value) {
    for (let index = 0; index < value.length; index++) {
      if (value[index] !== '.') continue;
      const next = value[index + 1];
      if (next && !/\s/.test(next)) continue;
      const lastWord = /([A-Za-z]{1,4})$/.exec(value.slice(0, index))?.[1] ?? '';
      if (/^(?:dr|mr|mrs|ms|st|mt|jr|sr|vs)$/i.test(lastWord) || /^[A-Z]$/.test(lastWord)) continue;
      return index + 1;
    }
    return value.length;
  }

  function cleanAltText(value) {
    let cleaned = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (!cleaned) return '';
    if (generatedAltStart.test(cleaned)) cleaned = cleaned.slice(firstSentenceEnd(cleaned)).trim();
    cleaned = cleaned.replace(taggingClause, ' ').replace(mentionToken, ' ');
    cleaned = cleaned.replace(/\s+([.,;:!?])/g, '$1').replace(/\s+/g, ' ').trim();
    return /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : '';
  }

  function altTexts(card) {
    const altText = [];
    for (const image of card.querySelectorAll(selectors.mediaImage)) {
      if (altText.length >= GFscope.LIMITS.instagramAltTexts) break;
      if (image.closest?.(selectors.avatarAncestors)) continue;
      const raw = String(getter(image)('alt') ?? '').trim();
      if (!raw || /profile picture/i.test(raw)) continue;
      const cleaned = cleanAltText(raw);
      if (!cleaned) continue;
      const capped = GFscope.capText(cleaned, GFscope.LIMITS.instagramAltText).trim();
      if (!capped || altText.includes(capped)) continue;
      altText.push(capped);
    }
    return altText;
  }

  function outsideCaption(element, caption) {
    if (!caption) return true;
    return element !== caption && !caption.contains?.(element) && !element.contains?.(caption);
  }

  function engagementCounts(card, caption) {
    const engagement = {};
    for (const block of card.querySelectorAll(selectors.likeCount)) {
      if (!outsideCaption(block, caption)) continue;
      const line = text(block);
      if (!likeLine.test(line)) continue;
      const likes = likesFromText(line);
      if (likes !== null) engagement.likes = likes;
      break;
    }
    for (const link of card.querySelectorAll(selectors.commentLink)) {
      if (!outsideCaption(link, caption)) continue;
      const comments = commentsFromText(text(link));
      if (comments !== null) { engagement.comments = comments; break; }
    }
    return engagement;
  }

  /** Candidate elements for a page in scope. Only called after GFscope.route() accepted the URL. */
  function cards(page) {
    if (page?.platform !== 'instagram' || page.kind !== 'home' || !globalThis.document?.querySelectorAll) return [];
    return [...document.querySelectorAll(selectors.card)];
  }

  // Each result is {item}, {skip: reason} or {broken: reason}; only items are sent.
  function extract(card, page) {
    if (page?.platform !== 'instagram' || page.kind !== 'home') return { skip: 'not-a-card' };
    if (!languageAllowed(card.ownerDocument)) return { broken: 'language' };
    if (card.parentElement?.closest?.(selectors.card)) return { skip: 'nested' };
    if (!visible(card)) return { skip: 'not-visible' };
    if (hasMarker(card, markers.sponsored)) return { skip: 'sponsored' };
    if (hasMarker(card, markers.suggested)) return { skip: 'suggested' };
    if (hasFollowButton(card)) return { skip: 'follow' };

    const anchors = [...card.querySelectorAll(selectors.links)];
    let permalinkIndex = -1;
    let postLink = null;
    for (let index = 0; index < anchors.length; index++) {
      const link = GFscope.instagramPostLink(getter(anchors[index])('href'));
      if (!link) continue;
      if (link.kind === 'reel') return { skip: 'reel' };
      permalinkIndex = index;
      postLink = link;
      break;
    }
    if (!postLink) return { skip: 'no-permalink' };

    const timeElement = card.querySelector(selectors.time);
    const published = timeElement ? GFscope.publishedAt(getter(timeElement)('datetime')) : null;
    if (!published) return { skip: 'no-time' };

    let handle = null;
    for (const anchor of anchors.slice(0, permalinkIndex)) {
      handle = GFscope.instagramProfileHandle(getter(anchor)('href'));
      if (handle) break;
    }
    if (!handle) return { broken: 'author' };

    const caption = captionElement(card);
    const content = captionText(card, caption);
    const links = captionLinks(content);
    const altText = altTexts(card);
    const engagement = engagementCounts(card, caption);
    const item = GFscope.cleanItem({ sourcePlatform: 'instagram', sourceId: postLink.sourceId, type: 'note',
      url: postLink.url, content, actor: { handle, url: `${GFscope.instagramOrigin}/${handle}/` }, published,
      ...(Object.keys(engagement).length ? { engagement } : {}),
      capture: { kind: 'post', altText, ...(links.length ? { links } : {}) } }, page);
    return item ? { item } : { broken: 'post-fields' };
  }

  globalThis.GFinstagramRules = Object.freeze({ selectors, markers, extract, cards, visible,
    likesFromText, commentsFromText, parseCount, cleanAltText, languageAllowed });
})();
