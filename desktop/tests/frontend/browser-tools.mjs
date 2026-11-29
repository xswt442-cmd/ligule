import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function loadBrowserTools(frontend) {
  const { LIGULE_PLAYWRIGHT_MODULE: playwrightModule, LIGULE_BROWSER_EXE: browserExecutable } = process.env;
  if (!playwrightModule || !browserExecutable) {
    throw new Error('Set LIGULE_PLAYWRIGHT_MODULE and LIGULE_BROWSER_EXE to run the Desktop browser tests.');
  }
  const requireFrontend = createRequire(join(frontend, 'package.json'));
  const [{ createServer }, { chromium }] = await Promise.all([
    import(pathToFileURL(requireFrontend.resolve('vite')).href),
    import(pathToFileURL(playwrightModule).href),
  ]);
  return { createServer, chromium, browserExecutable };
}
