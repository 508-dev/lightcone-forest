// Popup status. All text is set with textContent.
const byId = id => document.getElementById(id);
const set = (id, value) => { byId(id).textContent = String(value); };

async function refresh() {
  const s = await browser.runtime.sendMessage({ kind: 'status' });
  set('mode', !s.paired ? 'Off: not paired' : s.paused ? 'Off: paused' : 'On');
  byId('on').checked = s.paired && !s.paused;
  byId('on').disabled = !s.paired;
  set('posts', s.posts);
  set('comments', s.comments);
  set('instagram-posts', s.instagramPosts ?? 0);
  set('queued', s.queued);
  set('dropped', s.dropped);
  set('rejected', s.rejected);
  set('overlimit', s.overLimit ?? 0);
  set('sync', s.lastSync ?? 'Never');
  set('result', s.lastResult);
  const languageSites = s.rulesLanguageSites ?? [];
  const layoutSites = (s.rulesWarningSites ?? []).filter(site => !languageSites.includes(site));
  const labels = layoutSites.map(site => site === 'instagram' ? 'Instagram' : 'Reddit');
  const messages = [];
  if (languageSites.includes('instagram')) {
    messages.push('Instagram capture only works with Instagram set to English for now, so nothing from it is being sent.');
  }
  if (labels.length === 1) {
    messages.push(`${labels[0]}’s page layout was not recognized on an open tab, so nothing from it is being sent. The capture rules need updating.`);
  } else if (labels.length > 1) {
    messages.push(`${labels.join(' and ')} page layouts were not recognized on open tabs, so nothing from them is being sent. The capture rules need updating.`);
  }
  set('warning', messages.join(' '));
}

byId('on').addEventListener('change', async () => {
  await browser.runtime.sendMessage({ kind: 'pause', paused: !byId('on').checked });
  await refresh();
});
byId('options').addEventListener('click', () => { void browser.runtime.openOptionsPage(); window.close(); });
void refresh();
setInterval(() => void refresh(), 1000);
