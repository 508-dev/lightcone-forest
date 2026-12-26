// Progressive enhancement only. Every mutation still has a plain POST path.
const announce = text => { document.querySelector('#live-status').textContent = text; };
const sameOrigin = value => new URL(value, location.href).origin === location.origin;
async function fragment(response, selector) {
  if (!sameOrigin(response.url) || !response.headers.get('content-type')?.includes('text/html')) throw new Error('Unavailable');
  const page = new DOMParser().parseFromString(await response.text(), 'text/html');
  const node = page.querySelector(selector);
  if (!node) throw new Error('Missing fragment');
  return document.importNode(node, true);
}
const pending = new WeakSet();
document.addEventListener('submit', async event => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || !form.dataset.swap || !sameOrigin(form.action)) return;
  event.preventDefault();
  if (pending.has(form)) return;
  pending.add(form);
  const submitter = event.submitter;
  const data = new FormData(form, submitter);
  const focusedId = document.activeElement?.id;
  form.setAttribute('aria-busy', 'true');
  let response;
  try {
    const body = form.enctype === 'multipart/form-data' ? data : new URLSearchParams([...data].map(([k,v]) => [k,String(v)]));
    try { response = await fetch(form.action, {method:'POST', body, credentials:'same-origin'}); }
    catch {
      // No response at all, so the server never saw it: submit normally, keeping the clicked button's name/value.
      if (submitter?.name) {
        const input = document.createElement('input');
        input.type='hidden'; input.name=submitter.name; input.value=submitter.value; form.append(input);
      }
      HTMLFormElement.prototype.submit.call(form);
      return;
    }
    // Server-rendered pages, including 4xx pages that re-show the form with its errors.
    const node = await fragment(response, form.dataset.swap);
    const old = document.querySelector(form.dataset.swap);
    if (!old) throw new Error('Missing target');
    document.querySelector('dialog[data-confirmation]')?.close();
    old.replaceWith(node);
    const focus = node.querySelector('[aria-invalid="true"]') || (focusedId && document.getElementById(focusedId)) || node;
    focus.focus({preventScroll:true});
    announce(node.querySelector('.notice')?.textContent?.trim() || (response.ok ? 'Saved' : 'Not saved'));
    document.dispatchEvent(new Event('ui:updated'));
  } catch {
    // The server answered but the page can't be swapped. Never POST again: show the result with a GET.
    location.assign(response && sameOrigin(response.url) ? response.url : location.href);
  } finally { pending.delete(form); form.removeAttribute('aria-busy'); }
});

document.addEventListener('click', async event => {
  const link = event.target.closest('a[href]');
  if (!link || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !sameOrigin(link.href)) return;
  const url = new URL(link.href);
  if (link.closest('#edition, [data-votes]') && /^\/f\/[^/]+$/.test(url.pathname)) {
    event.preventDefault();
    if (pending.has(link)) return;
    pending.add(link); link.setAttribute('aria-busy','true');
    const undo = link.getAttribute('aria-pressed') === 'true';
    try {
      const response = await fetch(url, {method:'POST', headers:{Accept:'application/json'}, body:new URLSearchParams(undo?{undo:'1'}:{}), credentials:'same-origin'});
      if (!response.ok) throw new Error('Unavailable');
      const result = await response.json();
      if (!['saved','undone'].includes(result.state)) throw new Error('Invalid state');
      link.dataset.label ??= link.textContent;
      link.setAttribute('role','button');
      link.setAttribute('aria-pressed',String(result.state==='saved'));
      link.textContent = result.state==='saved' ? `${link.dataset.label} · Undo` : link.dataset.label;
      announce(result.state==='saved'?'Saved':'Undone');
    } catch { location.assign(link.href); }
    finally { pending.delete(link); link.removeAttribute('aria-busy'); }
    return;
  }
  if (link.hasAttribute('data-confirm') && typeof HTMLDialogElement !== 'undefined' && HTMLDialogElement.prototype.showModal) {
    event.preventDefault();
    if (pending.has(link)) return;
    pending.add(link);
    try {
      const content = await fragment(await fetch(link.href), '#main');
      const form = content.querySelector('form[method="post"]');
      if (!form) throw new Error('Missing confirmation');
      form.action = link.href; form.dataset.swap = '#main';
      const dialog = document.createElement('dialog'); dialog.dataset.confirmation='';
      const heading = content.querySelector('h1'); heading.id='confirmation-title';
      dialog.setAttribute('aria-labelledby',heading.id);
      const cancelForm = document.createElement('form'); cancelForm.method='dialog';
      const cancel = document.createElement('button'); cancel.textContent='Cancel'; cancel.autofocus=true;
      cancelForm.append(cancel);
      // The page's own "keep it" link becomes the Cancel button, in the same place. Otherwise Cancel goes first.
      const way = content.querySelector('.confirm > a.btn--text');
      if (way) { cancel.className='btn btn--text'; cancel.textContent=way.textContent; way.replaceWith(cancelForm); dialog.append(...content.childNodes); }
      else dialog.append(cancelForm, ...content.childNodes);
      dialog.addEventListener('close',()=>dialog.remove(),{once:true});
      document.body.append(dialog); dialog.showModal();
    } catch { location.assign(link.href); }
    finally { pending.delete(link); }
  }
});
// Enhanced links have button keyboard behavior while retaining their no-JS destination.
document.addEventListener('keydown', event => {
  if (event.key===' ' && !event.isComposing && event.target.matches('a[role="button"]')) { event.preventDefault(); event.target.click(); }
});
function prepareVotes() {
  for (const link of document.querySelectorAll('#edition a[href], [data-votes] a[href]')) {
    if (sameOrigin(link.href) && /^\/f\/[^/]+$/.test(new URL(link.href).pathname)) {
      link.setAttribute('role','button');
      if (!link.hasAttribute('aria-pressed')) link.setAttribute('aria-pressed','false');
    }
  }
}
prepareVotes();
document.addEventListener('ui:updated',prepareVotes);

// Live run progress: re-fetch the [data-poll] fragment every 2 s, backing off on errors, until the run ends.
let pollTimer, pollDelay = 2000;
function schedulePoll(delay = 2000) {
  clearTimeout(pollTimer);
  pollTimer = document.querySelector('[data-poll]') ? setTimeout(poll, delay) : undefined;
}
async function poll() {
  const node = document.querySelector('[data-poll]');
  if (!node) return;
  if (document.hidden) return schedulePoll(pollDelay);
  try {
    const response = await fetch(node.dataset.poll, {credentials:'same-origin', cache:'no-store'});
    if (!response.ok) throw new Error('Unavailable');
    const fresh = await fragment(response, `#${node.id}`);
    if (node.isConnected) {
      const focused = node.contains(document.activeElement) ? document.activeElement.id || node.id : '';
      if (!fresh.hasAttribute('data-poll')) {
        const badgeText = fresh.querySelector('[data-result] .badge')?.textContent?.trim() ?? '';
        const editionLink = node.dataset.pollLand === 'edition'
          ? fresh.querySelector('a.btn--primary[href^="/editions/"]')
          : null;
        if (editionLink instanceof HTMLAnchorElement && sameOrigin(editionLink.href)) {
          location.assign(editionLink.href);
          return;
        }
        const finishUrl = node.dataset.pollFinish;
        if (finishUrl && sameOrigin(finishUrl)) {
          try {
            const pageRes = await fetch(finishUrl, {credentials:'same-origin', cache:'no-store'});
            if (pageRes.ok) {
              const swapSelector = document.querySelector('.today-main') ? '.today-main' : '.flow';
              const mainFresh = await fragment(pageRes, swapSelector);
              const mainOld = document.querySelector(swapSelector);
              if (mainOld) {
                mainOld.replaceWith(mainFresh);
                (mainFresh.querySelector('.btn--primary') || mainFresh).focus?.({preventScroll:true});
                announce(`Run finished: ${badgeText}`);
                document.dispatchEvent(new Event('ui:updated'));
                return;
              }
            }
          } catch { /* fall back to swapping the progress fragment itself */ }
        }
        node.replaceWith(fresh);
        if (focused) (document.getElementById(focused) || fresh).focus({preventScroll:true});
        announce(`Run finished: ${badgeText}`);
        document.dispatchEvent(new Event('ui:updated'));
        return;
      }
      node.replaceWith(fresh);
      if (focused) (document.getElementById(focused) || fresh).focus({preventScroll:true});
    }
    pollDelay = 2000;
  } catch { pollDelay = Math.min(pollDelay * 2, 30000); }
  schedulePoll(pollDelay);
}
schedulePoll();
document.addEventListener('ui:updated', () => { pollDelay = 2000; schedulePoll(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && document.querySelector('[data-poll]')) schedulePoll(0); });
// Settings → Models: a preset fills in the base URL as soon as it is chosen (the server applies it on submit too).
document.addEventListener('change', event => {
  const select = event.target;
  if (!(select instanceof HTMLSelectElement) || !select.dataset.presetFor) return;
  const url = select.selectedOptions[0]?.dataset.url;
  const input = document.getElementById(select.dataset.presetFor);
  if (url && input instanceof HTMLInputElement) { input.value = url; announce(`Base URL set to ${url}`); }
});
// First run & hosted onboarding: fill in the browser's time zone unless the reader already chose one.
const zoneControl = document.querySelector('[data-local-timezone]');
if (zoneControl instanceof HTMLInputElement) {
  try { const zone = Intl.DateTimeFormat().resolvedOptions().timeZone; if (zone) zoneControl.value = zone; } catch { /* keep UTC */ }
} else if (zoneControl instanceof HTMLSelectElement) {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (zone) {
      if (![...zoneControl.options].some(opt => opt.value === zone)) {
        const option = document.createElement('option');
        option.value = zone; option.textContent = zone;
        zoneControl.append(option);
      }
      zoneControl.value = zone;
    }
  } catch { /* keep default */ }
}


// Hosted onboarding sources: keep the selected-pack count near the primary button in step with the checkboxes.
const sourceCount = document.querySelector('[data-source-count]');
if (sourceCount) {
  const sourceChoices = [...document.querySelectorAll('input[data-source-choice]')].filter(input => input instanceof HTMLInputElement);
  const updateSourceCount = () => {
    const count = sourceChoices.filter(input => input.checked).length;
    sourceCount.textContent = count === 0 ? 'No packs selected yet' : `${count} ${count === 1 ? 'pack' : 'packs'} selected`;
  };
  document.addEventListener('change', event => { if (event.target instanceof HTMLInputElement && sourceChoices.includes(event.target)) updateSourceCount(); });
  updateSourceCount();
}

// Copy buttons are progressive enhancement: the markup starts hidden so the address stays plain selectable text without scripts.
for (const button of document.querySelectorAll('[data-copy]')) button.hidden = false;
document.addEventListener('click', async event => {
  const button = event.target.closest('[data-copy]');
  if (!(button instanceof HTMLButtonElement)) return;
  const selector = button.getAttribute('data-copy');
  const target = selector ? document.querySelector(selector) : null;
  const text = target?.textContent?.trim() || '';
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    announce(button.getAttribute('data-copy-announce') || 'Copied.');
    const label = button.textContent;
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = label; }, 1500);
  } catch {
    // Clipboard access can be blocked; leave the address selectable and say how to copy it.
    const selection = window.getSelection();
    const range = document.createRange();
    if (target && selection) { range.selectNodeContents(target); selection.removeAllRanges(); selection.addRange(range); }
    announce('Select the address to copy it.');
  }
});

// A redirected save is announced once through the polite live region; the visible notice has no live role and focus stays where the reader is.
const savedNotice = document.querySelector('.notice--ok[data-announce]');
if (savedNotice) {
  const text = savedNotice.getAttribute('data-announce') || savedNotice.textContent?.trim() || '';
  setTimeout(() => announce(text), 100);
}

// On a phone the navigation scrolls sideways: bring the current page into view.
const current = document.querySelector('.nav [aria-current="page"]');
if (current && current.closest('.nav').scrollWidth > current.closest('.nav').clientWidth) {
  const nav = current.closest('.nav');
  nav.scrollLeft = current.offsetLeft - (nav.clientWidth - current.offsetWidth) / 2;
}

// The grouped Settings navigation is a compact menu on phones and two open tab groups from 40em up.
const groupedMenu = document.querySelector('.subnav--grouped .subnav-menu');
if (groupedMenu instanceof HTMLDetailsElement) {
  const wide = window.matchMedia('(min-width: 40.01em)');
  const syncMenu = () => { groupedMenu.open = wide.matches; };
  syncMenu();
  wide.addEventListener('change', syncMenu);
}

// A link to a story or to a "Why is this here?" entry may land inside a closed disclosure ("5 more in Science"). A browser does not
// scroll to what is hidden, so open the entry and its parents, then scroll to it.
function openTargetEntry() {
  let id = '';
  try { id = decodeURIComponent(location.hash.slice(1)); } catch { return; }
  const el = id ? document.getElementById(id) : null;
  if (!el) return;
  if (el.matches('details.entry, details.disclosure')) el.open = true;
  const child = el.querySelector(':scope > details');
  if (child instanceof HTMLDetailsElement) child.open = true;
  for (let parent = el.parentElement?.closest('details'); parent; parent = parent.parentElement?.closest('details')) parent.open = true;
  el.scrollIntoView({ block: 'start' });
}
addEventListener('hashchange', openTargetEntry);
openTargetEntry();
// "Why is this here?" on an in-brief story: open its entry in place. Without scripts the link reloads the page with that entry open (?why=).
document.addEventListener('click', event => {
  const link = event.target instanceof Element ? event.target.closest('a.why-link') : null;
  if (!(link instanceof HTMLAnchorElement) || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (!link.hash || !document.getElementById(decodeURIComponent(link.hash.slice(1)))) return;
  event.preventDefault();
  if (location.hash === link.hash) openTargetEntry(); else location.hash = link.hash;
});
