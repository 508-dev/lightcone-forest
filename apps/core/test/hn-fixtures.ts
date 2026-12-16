import { createServer, type Server } from 'node:http';

export const STORIES = [41000001, 41000002];
/** Loopback stand-ins for the HN front page, Firebase and Algolia. */
export async function fakeHn() {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake.example.test');
    requests.push(url.pathname + url.search);
    const id = Number(url.pathname.match(/(\d+)(\.json)?$/)?.[1]);
    if (url.pathname === '/front') {
      res.setHeader('content-type', 'text/html');
      return res.end(`<table class="itemlist">${STORIES.map((story, i) => `<tr class='athing submission' id='${story}'>
        <td class="title"><span class="rank">${i + 1}.</span></td><td class="title"><span class="titleline">
        <a href="https://story.example.test/${story}">Synthetic HN story ${story}</a></span></td></tr>`).join('')}</table>`);
    }
    res.setHeader('content-type', 'application/json');
    if (url.pathname.startsWith('/v0/item/') && STORIES.includes(id)) return res.end(JSON.stringify({id, type: 'story', by: 'author',
      time: 1772400000, title: `Synthetic HN story ${id}`, url: `https://story.example.test/${id}`, score: 120, descendants: 1, kids: [id + 100]}));
    if (url.pathname.startsWith('/api/v1/items/') && STORIES.includes(id)) return res.end(JSON.stringify({id, created_at: '2026-03-01T20:00:00.000Z',
      title: `Synthetic HN story ${id}`, url: `https://story.example.test/${id}`, author: 'author', points: 120,
      children: [{id: id + 100, created_at_i: 1772400300, author: 'commenter', text: '<p>A synthetic comment with a useful point.</p>', points: 3, parent_id: id, children: []}]}));
    res.statusCode = 404; res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  return {requests, origin, deps: {frontOrigin: origin, firebaseOrigin: origin, algoliaOrigin: origin},
    fronts: () => requests.filter(r => r.startsWith('/front')),
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })};
}

