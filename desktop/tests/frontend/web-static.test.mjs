import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { startWebServer } from '../../../core/dist/web/index.js';

const STATIC_DIR = resolve(import.meta.dirname, '..', '..', 'frontend', 'dist');

describe('ligule web static frontend hosting', () => {
  it('serves built index.html and JS/CSS assets with HTTP 200', async () => {
    assert.equal(existsSync(resolve(STATIC_DIR, 'index.html')), true);
    const server = await startWebServer({ port: 0, staticDir: STATIC_DIR });
    try {
      const unauthRes = await fetch(`${server.url}/`);
      assert.equal(unauthRes.status, 401);

      const authRes = await fetch(server.authUrl, { redirect: 'manual' });
      assert.equal(authRes.status, 303);
      const cookie = (authRes.headers.get('set-cookie') ?? '').split(';')[0];
      assert.ok(cookie.length > 0);

      const htmlRes = await fetch(`${server.url}/`, { headers: { Cookie: cookie } });
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes('<div id="root">'));

      const jsMatch = html.match(/src="(\.?\/assets\/[^"]+\.js)"/);
      assert.ok(jsMatch, 'expected built JS asset reference in index.html');
      const jsPath = jsMatch[1].replace(/^\./, '');
      const jsRes = await fetch(`${server.url}${jsPath}`, { headers: { Cookie: cookie } });
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get('content-type') ?? '', /javascript/);

      const cssMatch = html.match(/href="(\.?\/assets\/[^"]+\.css)"/);
      if (cssMatch) {
        const cssPath = cssMatch[1].replace(/^\./, '');
        const cssRes = await fetch(`${server.url}${cssPath}`, { headers: { Cookie: cookie } });
        assert.equal(cssRes.status, 200);
        assert.match(cssRes.headers.get('content-type') ?? '', /css/);
      }
    } finally {
      await server.close();
    }
  });
});
