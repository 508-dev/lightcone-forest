import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isNavigationAbortError, networkEventProblem } from '../src/screenshots/network.ts';

describe('screenshot browser network audit', () => {
  it('ignores requests aborted by navigating to the next state', () => {
    const url = 'http://127.0.0.1:47811/login?next=%2Ffavicon.ico';
    assert.equal(isNavigationAbortError('NS_BINDING_ABORTED'), true);
    assert.equal(isNavigationAbortError('Request cancelled'), true);
    assert.equal(isNavigationAbortError('request-cancelled'), true);
    assert.equal(isNavigationAbortError('Request aborted'), true);
    assert.equal(networkEventProblem('network.fetchError', { errorText: 'NS_BINDING_ABORTED', request: { url } }), null);
    assert.equal(networkEventProblem('network.fetchError', { errorText: 'Request cancelled', request: { url } }), null);
  });

  it('still reports connection failures and 4xx/5xx responses', () => {
    assert.equal(isNavigationAbortError('NS_ERROR_CONNECTION_REFUSED'), false);
    assert.equal(isNavigationAbortError(undefined), false);
    assert.equal(
      networkEventProblem('network.fetchError', { errorText: 'NS_ERROR_CONNECTION_REFUSED', request: { url: 'http://127.0.0.1:47811/static/app.css' } }),
      'request failed: http://127.0.0.1:47811/static/app.css',
    );
    assert.equal(
      networkEventProblem('network.fetchError', { request: { url: 'http://127.0.0.1:47811/favicon.ico' } }),
      'request failed: http://127.0.0.1:47811/favicon.ico',
    );
    assert.equal(
      networkEventProblem('network.responseCompleted', { response: { status: 500 }, request: { url: 'http://127.0.0.1:47811/static/app.css' } }),
      'HTTP 500: http://127.0.0.1:47811/static/app.css',
    );
    assert.equal(
      networkEventProblem('network.responseCompleted', { response: { status: 404 }, request: { url: 'http://127.0.0.1:47811/favicon.ico' } }),
      'HTTP 404: http://127.0.0.1:47811/favicon.ico',
    );
    assert.equal(
      networkEventProblem('network.responseCompleted', { response: { status: 502 }, request: { url: 'http://127.0.0.1:47811/today' } }),
      'HTTP 502: http://127.0.0.1:47811/today',
    );
    assert.equal(networkEventProblem('network.responseCompleted', { response: { status: 200 }, request: { url: 'http://127.0.0.1:47811/static/app.css' } }), null);
  });
});
