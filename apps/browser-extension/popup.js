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
  const sites = s.rulesWarningSites ?? [];
  const labels = sites.map(site => site === 'instagram' ? 'Instagram' : 'Reddit');
  const warning = labels.length === 1
    ? `${labels[0]}’s page layout was not recognized on an open tab, so nothing from it is being sent. The capture rules need updating.`
    : labels.length > 1
      ? `${labels.join(' and ')} page layouts were not recognized on open tabs, so nothing from them is being sent. The capture rules need updating.`
      : '';
  set('warning', warning);
}

byId('on').addEventListener('change', async () => {
  await browser.runtime.sendMessage({ kind: 'pause', paused: !byId('on').checked });
  await refresh();
});
byId('options').addEventListener('click', () => { void browser.runtime.openOptionsPage(); window.close(); });
void refresh();
setInterval(() => void refresh(), 1000);
