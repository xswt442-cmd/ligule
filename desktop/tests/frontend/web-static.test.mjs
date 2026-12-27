import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { startWebServer } from '../../../core/dist/web/index.js';

const STATIC_DIR = resolve(import.meta.dirname, '..', '..', 'frontend', 'dist');

async function resolveStaticDir() {
  if (existsSync(resolve(STATIC_DIR, 'index.html'))) {
    return { dir: STATIC_DIR, cleanup: async () => {} };
  }
  const tempRoot = await mkdtemp(join(tmpdir(), 'ligule-web-static-ci-'));
  await mkdir(join(tempRoot, 'assets'), { recursive: true });
  await writeFile(
    join(tempRoot, 'index.html'),
    '<!doctype html><html><head><link rel="stylesheet" href="./assets/app.css"></head><body><div id="root"></div><script src="./assets/app.js"></script></body></html>',
    'utf8',
  );
  await writeFile(join(tempRoot, 'assets', 'app.js'), 'console.log("ligule-web");\n', 'utf8');
  await writeFile(join(tempRoot, 'assets', 'app.css'), 'body { margin: 0; }\n', 'utf8');
  return {
    dir: tempRoot,
    cleanup: () => rm(tempRoot, { recursive: true, force: true }),
  };
}

describe('ligule web static frontend hosting', () => {
  it('serves built index.html and JS/CSS assets with HTTP 200', async () => {
    const { dir, cleanup } = await resolveStaticDir();
    const server = await startWebServer({ port: 0, staticDir: dir });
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
      await cleanup();
    }
  });
});
