# Lightcone Forest — captures (Firefox)

A temporary Firefox add-on that sends the Reddit posts and comments and the
Instagram home-feed posts you see to your own Lightcone Forest server. Reddit
capture is on by default; Instagram capture is off until you turn it on in the
options. Setup, pairing, what is and isn't captured, and the tests are in
[`docs/DEVELOPMENT.md`](../../docs/DEVELOPMENT.md#reddit-and-instagram-capture-extension).

Plain JavaScript with no build step:

| File | Role |
|---|---|
| `scope.js` | Route allowlist, permalinks, outbound checks and the capture wire shape (shared by every part and the Node tests) |
| `rules.js` | Every Reddit selector and attribute name for the new and old layouts, layout detection, and the skip rules |
| `instagram-rules.js` | Every Instagram selector and text anchor, media alt-text filtering, caption links, counts and skip rules |
| `capture.js` | Content script: visible-only capture with IntersectionObserver and MutationObserver |
| `queue.js` | The capture queue as plain data: cap, batching, per-site daily counts and backoff |
| `relay.js` | Event page: re-validates, queues in `storage.local`, syncs to the server |
| `options.*`, `popup.*` | Pairing, capture-site toggles and permissions; status by site |

Tests: `node --test apps/browser-extension/test/*.test.mjs` (also part of
`pnpm test`) and `pnpm test:browser` (headless Firefox against local fixtures).

Licence: [AGPL-3.0-or-later](../../LICENSE), like the rest of Lightcone Forest.
