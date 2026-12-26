import { JSDOM } from 'jsdom';
import { leadFoldSummary, sectionSlug, splitOpeningSummary } from '../../edition/render.ts';

/**
 * Editions stored before the phone iteration carry the v2 markup: a plain opening paragraph, the
 * reactions rail beside the main column and a `details.more` inside Discussion. The web reader
 * adapts them in memory, on the way to the page only, so they get the same phone folds and In brief
 * labels as new editions without rewriting the database. The stored HTML stays untouched.
 */
export function adaptStoredEdition(stored: string): string {
  const dom = new JSDOM(`<!doctype html><body>${stored}</body>`);
  const doc = dom.window.document;
  try {
    const opening = doc.querySelector('.opening > div > p.opening__text');
    if (opening && !doc.querySelector('.opening .opening__full')) {
      const fold = splitOpeningSummary(opening.textContent ?? '');
      if (fold) {
        const peek = doc.createElement('p');
        peek.className = 'opening__text opening__text--peek';
        peek.setAttribute('dir', 'auto');
        peek.textContent = fold.preview;
        const details = doc.createElement('details');
        details.className = 'opening__full';
        const summary = doc.createElement('summary');
        summary.textContent = 'Read the full summary';
        const full = doc.createElement('p');
        full.className = 'opening__text';
        full.setAttribute('dir', 'auto');
        full.textContent = fold.full;
        details.append(summary, full);
        opening.replaceWith(peek, details);
      }
    }

    for (const article of doc.querySelectorAll('article.story.lead')) {
      if (article.querySelector(':scope > details.lead-more')) continue;
      const aside = article.querySelector(':scope > aside.story__rail');
      if (!aside) continue;
      const discussion = article.querySelector(':scope > .story__main .discussion');
      const rest = discussion?.querySelector(':scope > details.more') ?? null;
      let extraQuotes = 0;
      if (rest) {
        rest.classList.add('discussion-rest');
        extraQuotes = rest.querySelectorAll('blockquote.quote').length;
        rest.remove();
      }
      const reactionQuotes = aside.querySelectorAll('blockquote.rquote').length;
      const networks = aside.querySelectorAll('.network').length;
      const label = leadFoldSummary(extraQuotes, reactionQuotes, networks);
      const wrapper = doc.createElement('details');
      wrapper.className = 'lead-more';
      const summary = doc.createElement('summary');
      summary.append(`${label.label} `);
      const count = doc.createElement('span');
      count.className = 'count';
      count.textContent = `(${label.count})`;
      summary.append(count);
      wrapper.append(summary);
      if (rest) wrapper.append(rest);
      aside.remove();
      wrapper.append(aside);
      const foot = article.querySelector(':scope > footer.story__foot');
      if (foot) article.insertBefore(wrapper, foot);
      else article.append(wrapper);
    }

    for (const section of doc.querySelectorAll('section.brief-section')) {
      const line = section.querySelector(':scope > p.more-line');
      if (!line) continue;
      const links = [...line.querySelectorAll('a')];
      const numLink = links.find(a => /^and \d+ more$/.test(a.textContent?.trim() ?? ''));
      const leftLink = links.find(a => /^left out here$/.test(a.textContent?.trim() ?? ''));
      const plain = /^and (\d+) more$/.exec((line.textContent ?? '').trim());
      const count = numLink ? /^and (\d+) more$/.exec(numLink.textContent?.trim() ?? '')?.[1] : plain?.[1];
      if (!count) continue;
      const name = section.querySelector(':scope > h3 > span:not(.label)')?.textContent?.trim() || section.querySelector(':scope > h3')?.textContent?.trim() || '';
      const rawHref = leftLink?.getAttribute('href') || numLink?.getAttribute('href') || '';
      const isHn = !!numLink && /news\.ycombinator\.com\/front\?day=/.test(numLink.getAttribute('href') ?? '');
      const isLeft = !!leftLink || /\/left-out(?:#|$)/.test(rawHref);
      const href = isLeft && rawHref ? `${rawHref.replace(/#.*$/, '')}#left-out-${sectionSlug(name)}` : rawHref;
      line.className = `more-line${isHn ? ' more-line--hn' : ''}${isLeft ? ' more-line--left' : ''}`;
      line.textContent = '';
      // One wrapper element, as in render.ts: the link is inline-flex and would drop the space.
      const label = () => {
        const wrap = doc.createElement('span');
        const span = doc.createElement('span');
        span.setAttribute('dir', 'auto');
        span.textContent = name;
        wrap.append(`${count} left out of `, span);
        return [wrap];
      };
      if (href) {
        const a = doc.createElement('a');
        a.setAttribute('rel', 'noopener noreferrer');
        a.setAttribute('href', href);
        a.append(...label());
        line.append(a);
      } else {
        line.append(...label());
      }
    }
    const addContents = (section: Element) => {
      if (section.querySelector(':scope > p.contents-link')) return;
      const p = doc.createElement('p');
      p.className = 'contents-link';
      const a = doc.createElement('a');
      a.setAttribute('href', '#inside-h');
      a.setAttribute('rel', 'noopener noreferrer');
      a.textContent = 'Contents';
      p.append(a);
      section.append(p);
    };
    for (const section of doc.querySelectorAll('#front, #among, #in-brief')) addContents(section);
    return doc.body.innerHTML;
  } finally {
    dom.window.close();
  }
}
