// Headless Firefox driven over WebDriver BiDi, with a throwaway profile and a
// dead proxy that makes every non-loopback request fail closed.
//
// `launchBidiFirefox` is the shared BiDi driver (used by UI screenshots and
// extension tests). `launchFirefox` layers temporary add-on installation and
// fixture interception for `browser-smoke.mjs`.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const extensionDir = fileURLToPath(new URL('../', import.meta.url));
const fixtureDir = new URL('fixtures/', import.meta.url);

export async function until(label, check, { timeout = 10_000, every = 100 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > end) throw new Error(`Timed out: ${label}`);
    await delay(every);
  }
}

/** Non-loopback requests fail closed; background telemetry and updates are off. */
export const OFFLINE_PREFS = {
  'network.proxy.type': 1,
  'network.proxy.http': '127.0.0.1',
  'network.proxy.http_port': 1,
  'network.proxy.ssl': '127.0.0.1',
  'network.proxy.ssl_port': 1,
  'network.proxy.socks': '127.0.0.1',
  'network.proxy.socks_port': 1,
  'network.proxy.no_proxies_on': '127.0.0.1,localhost,::1',
  'network.proxy.allow_hijacking_localhost': false,
  'network.trr.mode': 5,
  'network.dns.disablePrefetch': true,
  'network.prefetch-next': false,
  'network.connectivity-service.enabled': false,
  'network.captive-portal-service.enabled': false,
  'browser.safebrowsing.malware.enabled': false,
  'browser.safebrowsing.phishing.enabled': false,
  'datareporting.policy.dataSubmissionEnabled': false,
  'toolkit.telemetry.enabled': false,
  'app.update.disabledForTesting': true,
  'extensions.update.enabled': false,
  // Echo console messages and script errors to the captured output, for failure reports.
  'devtools.console.stdout.content': true,
  'devtools.console.stdout.chrome': true,
};

/**
 * Launch a headless Firefox instance over WebDriver BiDi with a throwaway
 * profile and dead-proxy network isolation.
 */
export async function launchBidiFirefox({
  prefs = {},
  env = {},
  profilePrefix = 'lf-firefox-',
  bidiTimeoutMs = 30_000,
} = {}) {
  const profile = await mkdtemp(join(tmpdir(), profilePrefix));
  const mergedPrefs = { ...OFFLINE_PREFS, ...prefs };
  await writeFile(
    join(profile, 'user.js'),
    Object.entries(mergedPrefs)
      .map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`)
      .join('\n'),
  );
  const bin = process.env.FIREFOX_BIN || '/usr/bin/firefox';
  const firefox = spawn(
    bin,
    ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port=0', 'about:blank'],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    },
  );
  firefox.on('error', (error) => console.error(error));
  const stderr = [];
  let debuggerUrl;
  for (const stream of [firefox.stdout, firefox.stderr]) {
    createInterface({ input: stream }).on('line', (line) => {
      debuggerUrl ??= /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(line)?.[1];
      stderr.push(line);
      if (stderr.length > 300) stderr.shift();
    });
  }

  let ws;
  let closing;
  async function close() {
    if (closing) return closing;
    closing = (async () => {
      try {
        ws?.close();
      } catch {
        // Ignore close errors on already-closed sockets.
      }
      if (firefox.exitCode === null && firefox.signalCode === null) {
        const exit = once(firefox, 'exit');
        firefox.kill('SIGTERM');
        const winner = await Promise.race([
          exit.then(() => 'exited'),
          delay(3000).then(() => 'timeout'),
        ]);
        if (winner === 'timeout' && firefox.exitCode === null && firefox.signalCode === null) {
          firefox.kill('SIGKILL');
          await exit;
        }
      }
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    })();
    return closing;
  }

  try {
    ws = new WebSocket(`${await until('Firefox debugger', () => debuggerUrl, { timeout: 30_000 })}/session`);
    await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
  } catch (error) {
    await close();
    throw error;
  }

  try {
    let nextId = 0;
    const listeners = new Set();
    ws.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.type === 'event') for (const listener of listeners) listener(message);
    });

    async function bidi(method, params = {}) {
      const id = ++nextId;
      const { promise, resolve, reject } = Promise.withResolvers();
      const signal = AbortSignal.timeout(bidiTimeoutMs);
      const onAbort = () => reject(new Error(`No BiDi reply: ${method}`));
      signal.addEventListener('abort', onAbort, { once: true });
      function onMessage(event) {
        const response = JSON.parse(event.data);
        if (response.id !== id) return;
        if (response.type === 'error') reject(new Error(`${method}: ${response.error}: ${response.message}`));
        else resolve(response.result);
      }
      ws.addEventListener('message', onMessage);
      try {
        ws.send(JSON.stringify({ id, method, params }));
        return await promise;
      } finally {
        signal.removeEventListener('abort', onAbort);
        ws.removeEventListener('message', onMessage);
      }
    }

    await bidi('session.new', { capabilities: { alwaysMatch: {} } });

    async function evaluate(context, expression, { userActivation = false } = {}) {
      const result = await bidi('script.evaluate', {
        expression,
        target: { context },
        awaitPromise: true,
        userActivation,
        resultOwnership: 'root',
      });
      if (result.type !== 'success') {
        throw new Error(`evaluate failed: ${JSON.stringify(result.exceptionDetails?.text ?? result)}`);
      }
      return result.result;
    }

    /** Evaluate and return a JSON-serializable value. */
    async function value(context, expression) {
      const remote = await evaluate(context, `(async () => JSON.stringify(await (${expression})))()`);
      return remote.value === undefined ? undefined : JSON.parse(remote.value);
    }

    async function navigate(context, url) {
      await bidi('browsingContext.navigate', { context, url, wait: 'complete' });
    }

    async function setViewport(context, width, height = 900, devicePixelRatio = 1) {
      await bidi('browsingContext.setViewport', {
        context,
        viewport: { width, height },
        devicePixelRatio,
      });
    }

    /** Capture a PNG buffer (`origin: 'document'` captures the full scrollable page). */
    async function screenshot(context, { origin = 'document' } = {}) {
      const result = await bidi('browsingContext.captureScreenshot', { context, origin });
      return Buffer.from(result.data, 'base64');
    }

    /** A real pointer click (trusted user input) on the element matched by a selector. */
    async function click(context, selector) {
      const node = await evaluate(
        context,
        `(() => { const node = document.querySelector(${JSON.stringify(selector)});
        node?.scrollIntoView({ block: 'center' }); return node; })()`,
      );
      if (!node.sharedId) throw new Error(`no element for ${selector}`);
      await bidi('input.performActions', {
        context,
        actions: [
          {
            type: 'pointer',
            id: 'mouse',
            parameters: { pointerType: 'mouse' },
            actions: [
              { type: 'pointerMove', x: 0, y: 0, origin: { type: 'element', element: { sharedId: node.sharedId } } },
              { type: 'pointerDown', button: 0 },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      });
    }

    return { bidi, listeners, evaluate, value, navigate, setViewport, screenshot, click, stderr, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Fixture page for a URL: `route(url)` returns a fixture file name. */
async function fixtureBody(name) {
  return readFile(new URL(name, fixtureDir));
}

export async function launchFirefox({ route, extensionPath = extensionDir }) {
  const uuid = '6f0b8a52-1c7e-4a8e-9a43-3f1d9c0e7b21';
  const manifest = JSON.parse(await readFile(join(extensionPath, 'manifest.json'), 'utf8'));
  const extensionId = manifest.browser_specific_settings.gecko.id;

  const session = await launchBidiFirefox({
    profilePrefix: 'lf-extension-',
    prefs: {
      'extensions.webextensions.uuids': JSON.stringify({ [extensionId]: uuid }),
      // Grant the runtime host-permission request without a doorhanger.
      'extensions.webextOptionalPermissionPrompts': false,
    },
    // Lets BiDi script the extension's own pages (options, popup) in this throwaway profile.
    env: { MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
  });

  try {
    const { bidi, listeners, evaluate, value, navigate, click, stderr, close } = session;
    const installed = await bidi('webExtension.install', { extensionData: { type: 'path', path: extensionPath } });
    if (installed.extension !== extensionId) throw new Error('unexpected extension id');
    const extensionOrigin = `moz-extension://${uuid}`;

    // The first tab browses the fixtures; extension pages open in their own window
    // so the fixture tab stays the visible tab of its window.
    const { context: tab } = await bidi('browsingContext.create', { type: 'window' });
    const { context: panel } = await bidi('browsingContext.create', { type: 'window' });
    const served = [];
    listeners.add(({ method, params }) => {
      if (method !== 'network.beforeRequestSent' || !params.isBlocked) return;
      const url = params.request.url;
      served.push(url);
      void (async () => {
        const name = route(url);
        const body = name ? await fixtureBody(name) : Buffer.from('Not found');
        await bidi('network.provideResponse', {
          request: params.request.request,
          statusCode: name ? 200 : 404,
          body: { type: 'base64', value: body.toString('base64') },
          headers: [
            ['Content-Type', name ? 'text/html; charset=utf-8' : 'text/plain'],
            ['Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'"],
          ].map(([headerName, headerValue]) => ({ name: headerName, value: { type: 'string', value: headerValue } })),
        });
      })().catch((error) => console.error(error));
    });
    await bidi('session.subscribe', { events: ['network.beforeRequestSent'], contexts: [tab] });
    await bidi('network.addIntercept', { phases: ['beforeRequestSent'], contexts: [tab] });

    return { bidi, evaluate, value, navigate, click, tab, panel, extensionOrigin, served, stderr, close };
  } catch (error) {
    await session.close();
    throw error;
  }
}
