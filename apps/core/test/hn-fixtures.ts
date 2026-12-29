import { createServer, type Server } from 'node:http';

export const STORIES = [41000001, 41000002];
export type FakeHnReply = 'ok' | 'null' | 'fail' | '404';
export interface FakeHnOptions {
  stories?: number[];
  page2Stories?: number[];
  frontReply?: 'ok' | 'empty' | 'fail' | '404';
  /** Per-day front page replies, which win over `frontReply`. */
  frontByDay?: Record<string, 'ok' | 'empty' | 'fail' | '404'>;
  firebase?: Record<number, FakeHnReply>;
  algolia?: Record<number, FakeHnReply>;
}
/** Loopback stand-ins for the HN front page, Firebase and Algolia. */
export async function fakeHn(options: FakeHnOptions = {}) {
  const stories = options.stories ?? STORIES;
  const page2Stories = options.page2Stories ?? stories;
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake.example.test');
    requests.push(url.pathname + url.search);
    const id = Number(url.pathname.match(/(\d+)(\.json)?$/)?.[1]);
    if (url.pathname === '/front') {
      const reply = options.frontByDay?.[url.searchParams.get('day') ?? ''] ?? options.frontReply;
      if (reply === '404') { res.statusCode = 404; return res.end('{}'); }
      if (reply === 'fail') { res.statusCode = 500; return res.end('{}'); }
      res.setHeader('content-type', 'text/html');
      if (reply === 'empty') return res.end('<table class="itemlist"></table>');
      const shown = url.searchParams.get('p') === '2' ? page2Stories : stories;
      return res.end(`<table class="itemlist">${shown.map((story, i) => `<tr class='athing submission' id='${story}'>
        <td class="title"><span class="rank">${i + 1}.</span></td><td class="title"><span class="titleline">
        <a href="https://story.example.test/${story}">Synthetic HN story ${story}</a></span></td></tr>`).join('')}</table>`);
    }
    res.setHeader('content-type', 'application/json');
    const fail = (reply: FakeHnReply | undefined): boolean => {
      if (reply === '404') { res.statusCode = 404; res.end('{}'); return true; }
      if (reply === 'fail') { res.statusCode = 500; res.end('{}'); return true; }
      if (reply === 'null') { res.end('null'); return true; }
      return false;
    };
    const allStories = [...stories, ...page2Stories];
    if (url.pathname.startsWith('/v0/item/') && allStories.includes(id)) {
      if (fail(options.firebase?.[id])) return;
      return res.end(JSON.stringify({id, type: 'story', by: 'author',
        time: 1772400000, title: `Synthetic HN story ${id}`, url: `https://story.example.test/${id}`, score: 120, descendants: 1, kids: [id + 100]}));
    }
    if (url.pathname.startsWith('/api/v1/items/') && allStories.includes(id)) {
      if (fail(options.algolia?.[id])) return;
      return res.end(JSON.stringify({id, created_at_i: 1772400000, created_at: '2026-03-01T20:00:00.000Z',
        title: `Synthetic HN story ${id}`, url: `https://story.example.test/${id}`, author: 'author', points: 120,
        children: [{id: id + 100, created_at_i: 1772400300, author: 'commenter', text: '<p>A synthetic comment with a useful point.</p>', points: 3, parent_id: id, children: []}]}));
    }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  return {requests, origin, deps: {frontOrigin: origin, firebaseOrigin: origin, algoliaOrigin: origin},
    fronts: () => requests.filter(r => r.startsWith('/front')),
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })};
}

