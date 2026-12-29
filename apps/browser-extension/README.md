# Lightcone Forest — Reddit capture (Firefox)

A temporary Firefox add-on that sends the Reddit posts and comments you see to
your own Lightcone Forest server. Setup, pairing, what is and isn't captured, and
the tests are in [`docs/DEVELOPMENT.md`](../../docs/DEVELOPMENT.md#reddit-capture-extension).

Plain JavaScript with no build step:

| File | Role |
|---|---|
| `scope.js` | Route allowlist, permalinks and the capture wire shape (shared by every part and the Node tests) |
| `rules.js` | Every Reddit selector and attribute name for the new and old layouts, layout detection, and the skip rules |
| `capture.js` | Content script: visible-only capture with IntersectionObserver and MutationObserver |
| `queue.js` | The capture queue as plain data: cap, batching and backoff |
| `relay.js` | Event page: re-validates, queues in `storage.local`, syncs to the server |
| `options.*`, `popup.*` | Pairing and settings; status |

Tests: `node --test apps/browser-extension/test/*.test.mjs` (also part of
`pnpm test`) and `pnpm test:browser` (headless Firefox against local fixtures).

Licence: [AGPL-3.0-or-later](../../LICENSE), like the rest of Lightcone Forest.
