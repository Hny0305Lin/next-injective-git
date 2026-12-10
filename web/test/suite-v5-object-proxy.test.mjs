import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { deriveSuiteV5ObjectProxyKey } from '../server/suite-v5-state.mjs';

class ResponseCapture extends EventEmitter {
  headers = new Map();
  chunks = [];
  setHeader(name, value) { this.headers.set(name.toLowerCase(), value); }
  write(bytes) { this.chunks.push(Buffer.from(bytes)); return true; }
  end(bytes) { if (bytes) this.chunks.push(Buffer.from(bytes)); this.writableEnded = true; }
  destroy() { this.destroyed = true; }
  get body() { return Buffer.concat(this.chunks); }
}

test('object proxy keeps complete warm runtime and distinguishes R2 failures without exposing signed URLs', async t => {
  const names = ['IGIT_V5_SERVER_CONFIG_JSON', 'IGIT_V5_STATE_ENCRYPTION_KEY', 'IGIT_V5_R2_AUTHOR_ID', 'IGIT_V5_R2_AUTHOR_SECRET'];
  const previous = names.map(name => process.env[name]);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    names.forEach((name, index) => previous[index] === undefined ? delete process.env[name] : process.env[name] = previous[index]);
  });
  const origin = `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`;
  const prefix = `acceptance/fixed-release-${'b'.repeat(32)}/suite-v5`;
  process.env.IGIT_V5_SERVER_CONFIG_JSON = JSON.stringify({ profile: { origin: 'https://www.igit.xyz',
    webOrigin: 'https://www.igit.xyz', apiBase: '/api/suite-v5', objectOrigin: origin },
    storage: { origin, accountId: 'a'.repeat(32), bucket: 'fixture-bucket', prefix } });
  const stateKey = Buffer.alloc(32, 7);
  process.env.IGIT_V5_STATE_ENCRYPTION_KEY = stateKey.toString('base64');
  process.env.IGIT_V5_R2_AUTHOR_ID = 'fixture-id';
  process.env.IGIT_V5_R2_AUTHOR_SECRET = 'fixture-secret';
  const { default: handler } = await import('../api/suite-v5.mjs?object-proxy-regression');
  let mode = 200;
  const calls = [];
  globalThis.fetch = async request => {
    calls.push(new URL(request.url));
    if (mode === 'timeout') throw new DOMException('fixture timeout', 'TimeoutError');
    return new Response('encrypted fixture', { status: typeof mode === 'number' ? mode : 200,
      headers: { 'content-type': mode === 'html' ? 'text/html' : 'application/octet-stream' } });
  };
  const object = 'c'.repeat(32);
  const expires = Date.now() + 30_000;
  const token = createHmac('sha256', deriveSuiteV5ObjectProxyKey(stateKey)).update(object + '/' + expires).digest('hex');
  const run = async (query = `expires=${expires}&token=${token}`, host = 'www.igit.xyz') => {
    const response = new ResponseCapture();
    await handler({ method: 'GET', url: `/api/suite-v5/objects/${object}?${query}`, headers: { host, origin: 'https://www.igit.xyz' } }, response);
    assert.match(response.headers.get('x-request-id'), /^[a-f0-9-]{36}$/);
    return response;
  };
  for (let index = 0; index < 3; index++) {
    const response = await run();
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.toString(), 'encrypted fixture');
    assert.equal(calls.at(-1).origin, origin);
    assert.equal(calls.at(-1).pathname, `/fixture-bucket/${prefix}/${object}`);
    assert.equal(response.headers.get('content-type'), 'application/octet-stream');
  }
  for (const [status, code] of [[403, 'R2_FORBIDDEN'], [404, 'RELEASE_OBJECT_MISSING'], [409, 'R2_CONFLICT'], [500, 'R2_UNAVAILABLE']]) {
    mode = status;
    const response = await run();
    const result = JSON.parse(response.body);
    assert.equal(result.code, code);
    assert.equal(result.upstreamStatus, status);
    assert.equal(result.requestId, response.headers.get('x-request-id'));
    assert.doesNotMatch(response.body.toString(), /fixture-secret|token=|Authorization/);
  }
  mode = 'timeout';
  assert.equal(JSON.parse((await run()).body).code, 'R2_TIMEOUT');
  mode = 'html';
  assert.equal(JSON.parse((await run()).body).code, 'OBJECT_CONTENT_TYPE');
  const count = calls.length;
  assert.equal((await run('expires=1&token=' + token)).statusCode, 403);
  assert.equal((await run('', 'untrusted.example')).statusCode, 403);
  assert.equal(calls.length, count);
});
