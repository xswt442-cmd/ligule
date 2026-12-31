import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, it } from 'node:test';
import { createContainerExecHost } from '../dist/exec-host/index.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function hasDockerAndNodeImage(): Promise<boolean> {
  try {
    await execFileAsync('docker', ['version', '--format', '{{.Server.Version}}']);
    await execFileAsync('docker', ['image', 'inspect', 'node:24-bookworm-slim']);
    return true;
  } catch {
    return false;
  }
}

describe('Container ExecHost live Docker verification', async () => {
  const ready = await hasDockerAndNodeImage();

  it('creates, reads, lists, deletes files, enforces read-only mount and --network none', { skip: !ready }, async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'ligule-docker-live-'));
    tempDirs.push(workspaceRoot);

    const host = createContainerExecHost({
      handle: 'docker-live',
      image: 'node:24-bookworm-slim',
      network: 'disabled',
    });

    const rwPolicy = { mode: 'workspace-write' as const, workspaceRoot };
    const roPolicy = { mode: 'read-only' as const, workspaceRoot };

    try {
      assert.ok((await host.probe()).capabilities.includes('lsp'));
      await host.fs.create('hello.txt', 'from-container', rwPolicy);
      assert.equal(await host.fs.read('hello.txt', roPolicy), 'from-container');
      assert.equal(await readFile(join(workspaceRoot, 'hello.txt'), 'utf8'), 'from-container');

      const entries = await host.fs.list('.', roPolicy);
      assert.equal(entries.some((entry) => entry.name === 'hello.txt' && entry.isFile), true);

      const info = await host.fs.stat('hello.txt', roPolicy);
      assert.equal(info.isFile, true);
      assert.equal(info.size, Buffer.byteLength('from-container', 'utf8'));

      // Read-only mount rejects writes at OS/container level as well as policy level
      const roWrite = await host.exec({
        command: 'node',
        args: ['-e', "try { require('node:fs').writeFileSync('/workspace/ro.txt', 'no'); process.exit(0); } catch (e) { console.error(e.code); process.exit(1); }"],
        policy: roPolicy,
      });
      assert.equal(roWrite.exitCode, 1);
      assert.match(roWrite.stderr, /EROFS/);

      // --network none leaves only loopback interface (lo)
      const netCheck = await host.exec({
        command: 'node',
        args: ['-e', "const ifs = Object.keys(require('node:os').networkInterfaces()); console.log(JSON.stringify(ifs));"],
        policy: rwPolicy,
      });
      assert.equal(netCheck.exitCode, 0);
      assert.deepEqual(JSON.parse(netCheck.stdout.trim()), ['lo']);

      await host.fs.delete('hello.txt', rwPolicy);
      await assert.rejects(() => host.fs.read('hello.txt', roPolicy));
    } finally {
      await host.dispose();
    }
  });
});
