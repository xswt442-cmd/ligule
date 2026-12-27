import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  buildDockerRunArgs,
  buildSshArgs,
  parseContainerExecHostConfigs,
  parseSshExecHostConfigs,
  SSH_MAX_DIAGNOSTIC_LINE_CHARS,
  truncateDiagnosticLine,
  validateContainerMounts,
} from '../dist/exec-host/index.js';
import { loadConfigLayers } from '../dist/kernel/config-file.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('ExecHost config trust boundary', () => {
  it('rejects exec_host.ssh declared in project configuration', async () => {
    const projectRoot = await makeTempDir('ligule-exechost-proj-');
    const home = await makeTempDir('ligule-exechost-home-');
    await mkdir(join(projectRoot, '.ligule'), { recursive: true });
    await writeFile(
      join(projectRoot, '.ligule', 'config.toml'),
      '[exec_host.ssh.prod]\nhost = "example.com"\n',
      'utf8',
    );
    await assert.rejects(
      () => loadConfigLayers({ projectRoot, userHome: home }),
      (error: { code?: string }) => error.code === 'exec_host_source_untrusted',
    );
  });

  it('rejects exec_host.container declared in local configuration', async () => {
    const projectRoot = await makeTempDir('ligule-exechost-local-');
    const home = await makeTempDir('ligule-exechost-home-');
    await mkdir(join(projectRoot, '.ligule'), { recursive: true });
    await writeFile(
      join(projectRoot, '.ligule', 'config.local.toml'),
      '[exec_host.container.box]\nimage = "node:24-alpine"\n',
      'utf8',
    );
    await assert.rejects(
      () => loadConfigLayers({ projectRoot, userHome: home }),
      (error: { code?: string }) => error.code === 'exec_host_source_untrusted',
    );
  });
});

describe('SSH ExecHost provider rules', () => {
  it('always enforces StrictHostKeyChecking=yes and BatchMode=yes', () => {
    const args = buildSshArgs({
      handle: 'devbox',
      host: '192.0.2.10',
      port: 2222,
      user: 'alice',
      identityFile: '/keys/id_ed25519',
    }, 'node --version');
    assert.ok(args.includes('StrictHostKeyChecking=yes'));
    assert.ok(args.includes('BatchMode=yes'));
    assert.ok(args.includes('2222'));
    assert.ok(args.includes('alice@192.0.2.10'));
    assert.equal(args.at(-1), 'node --version');
  });

  it('parses user-layer SSH configs and truncates long diagnostic lines', () => {
    const parsed = parseSshExecHostConfigs({
      exec_host: {
        ssh: {
          remote1: { host: 'host.example', port: 22, user: 'bob', remoteCwd: '/srv/app' },
        },
      },
    });
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]!.handle, 'remote1');
    assert.equal(parsed[0]!.host, 'host.example');

    const longLine = 'x'.repeat(SSH_MAX_DIAGNOSTIC_LINE_CHARS + 500);
    assert.equal(truncateDiagnosticLine(longLine).length, SSH_MAX_DIAGNOSTIC_LINE_CHARS);
  });
});

describe('Container ExecHost provider rules', () => {
  it('rejects docker.sock, home directory, root, .ssh, and outside paths', async () => {
    const workspaceRoot = await makeTempDir('ligule-container-ws-');
    const outsideDir = await makeTempDir('ligule-container-out-');
    const policy = { mode: 'workspace-write' as const, workspaceRoot };

    assert.throws(
      () => validateContainerMounts(['/var/run/docker.sock'], policy),
      (error: { code?: string }) => error.code === 'exec_host_container_mount_forbidden',
    );
    assert.throws(
      () => validateContainerMounts([homedir()], policy),
      (error: { code?: string }) => error.code === 'exec_host_container_mount_forbidden',
    );
    assert.throws(
      () => validateContainerMounts(['/'], policy),
      (error: { code?: string }) => error.code === 'exec_host_container_mount_forbidden',
    );
    assert.throws(
      () => validateContainerMounts([join(workspaceRoot, '.ssh')], policy),
      (error: { code?: string }) => error.code === 'exec_host_container_mount_forbidden',
    );
    assert.throws(
      () => validateContainerMounts([outsideDir], policy),
      (error: { code?: string }) => error.code === 'exec_host_container_mount_forbidden',
    );
  });

  it('maps network=disabled to --network none and mounts workspaceRoot read-only when requested', async () => {
    const workspaceRoot = await makeTempDir('ligule-container-run-');
    const args = buildDockerRunArgs(
      { handle: 'box', image: 'node:24-alpine', network: 'disabled' },
      'ligule-test-container',
      { mode: 'read-only', workspaceRoot },
      ['node', '-e', 'console.log(1)'],
    );
    const networkIdx = args.indexOf('--network');
    assert.ok(networkIdx !== -1);
    assert.equal(args[networkIdx + 1], 'none');
    assert.ok(args.some((arg) => arg.endsWith(':/workspace:ro')));
  });

  it('parses user-layer container configs', () => {
    const parsed = parseContainerExecHostConfigs({
      exec_host: {
        container: {
          sandbox: { image: 'node:24-alpine', network: 'disabled' },
        },
      },
    });
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]!.handle, 'sandbox');
    assert.equal(parsed[0]!.network, 'disabled');
  });
});
