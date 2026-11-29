import { readdir } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export async function assertRuntimeAppContents(appRoot) {
  const entries = await readdir(appRoot, { withFileTypes: true });
  const unexpected = entries.filter(entry => entry.name === 'package.json' ? !entry.isFile()
    : entry.name === 'node_modules' ? !entry.isDirectory() : true);
  if (entries.length !== 2 || unexpected.length > 0) {
    throw new Error(`the Desktop runtime app root has unexpected or missing entries: ${unexpected.map(entry => entry.name).join(', ') || 'package.json or node_modules is missing'}`);
  }
}

export function assertInsideTestplace(path, directory) {
  const relativePath = relative(resolve(directory), resolve(path));
  if (relativePath === '' || relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new Error(`temporary Desktop runtime path must remain inside desktop/testplace/tmp: ${path}`);
  }
}
