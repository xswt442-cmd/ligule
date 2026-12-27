import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  buildDockerRunArgs,
  buildSshArgs,
  createSshExecHost,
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

  it('rejects leading dash and whitespace option injection in host, user, and identityFile', () => {
    assert.throws(() => buildSshArgs({ handle: 'bad', host: '-oProxyCommand=evil' }));
    assert.throws(() => buildSshArgs({ handle: 'bad', host: 'example.com', user: '-bad' }));
    assert.throws(() => buildSshArgs({ handle: 'bad', host: 'example.com', user: 'alice bob' }));
    assert.throws(() => buildSshArgs({ handle: 'bad', host: 'example.com', identityFile: '-i/evil' }));
    const okArgs = buildSshArgs({ handle: 'ok', host: 'example.com', user: 'alice' }, 'echo hi');
    assert.ok(okArgs.includes('--'));
    assert.equal(okArgs[okArgs.indexOf('--') + 1], 'alice@example.com');
  });

  it('runs createSshExecHost against a real stub sshExecutable verifying argv/stdin safety, boundary checks, and 6-stage probe', async () => {
    const dir = await makeTempDir('ligule-ssh-stub-');
    const logFile = join(dir, 'calls.jsonl');
    const stubScript = join(dir, 'stub-ssh.mjs');
    await writeFile(
      stubScript,
      `import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const remoteCmd = args.at(-1) ?? '';
const stdin = readFileSync(0, 'utf8');
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, remoteCmd, stdin }) + '\\n');
if (remoteCmd === 'echo ligule-ok') { process.stdout.write('ligule-ok\\n'); process.exit(0); }
if (remoteCmd === 'uname -s') { process.stdout.write('Linux\\n'); process.exit(0); }
if (remoteCmd === 'node -v') { process.stdout.write('v24.0.0\\n'); process.exit(0); }
if (remoteCmd === 'rg --version') { process.stdout.write('ripgrep 14.0.0\\n'); process.exit(0); }
if (remoteCmd.includes('writeFileSync')) { process.exit(0); }
if (remoteCmd.includes('readFileSync') || remoteCmd.startsWith('cat -- ')) { process.stdout.write('stub-content'); process.exit(0); }
process.exit(0);
`,
      'utf8',
    );
    const stages: string[] = [];
    const sshHost = createSshExecHost({
      handle: 'stub',
      host: 'host.example',
      user: 'alice',
      remoteCwd: '/srv/app',
      sshExecutable: process.execPath,
    }, { prefixArgs: [stubScript], onStage: (stage) => stages.push(stage) });

    try {
      const probed = await sshHost.probe();
      assert.equal(probed.platform, 'linux');
      assert.ok(probed.capabilities.includes('ripgrep'));
      assert.deepEqual(stages, ['connect', 'platform', 'node', 'daemon', 'ripgrep', 'start']);

      const policy = { mode: 'workspace-write' as const, workspaceRoot: '/srv/app' };
      const trickyName = 'foo"; id; #.txt';
      const payload = 'hello $(whoami) `id`';
      await sshHost.fs.write(`/srv/app/${trickyName}`, payload, policy);
      const readBack = await sshHost.fs.read(`/srv/app/${trickyName}`, policy);
      assert.equal(readBack, 'stub-content');

      await assert.rejects(
        () => sshHost.fs.read('/srv/app/../escape.txt', policy),
        (error: { code?: string }) => error.code === 'path_escapes_boundary',
      );

      const recorded = (await readFile(logFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { args: string[]; remoteCmd: string; stdin: string });
      const writeCall = recorded.find((entry) => entry.remoteCmd.includes('writeFileSync'));
      assert.ok(writeCall !== undefined, 'expected writeFileSync call to stub ssh');
      assert.equal(writeCall.stdin, payload);
      assert.ok(writeCall.remoteCmd.includes(" -- '"), 'expected -- argv separator before path');
      assert.ok(!writeCall.remoteCmd.includes(payload), 'file content must be piped on stdin, never interpolated');
    } finally {
      await sshHost.dispose();
    }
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
    const extraDir = join(workspaceRoot, 'extra');
    await mkdir(extraDir, { recursive: true });
    const args = buildDockerRunArgs(
      { handle: 'box', image: 'node:24-alpine', network: 'disabled' },
      'ligule-test-container',
      { mode: 'read-only', workspaceRoot, additionalWritableRoots: [extraDir] },
      ['node', '-e', 'console.log(1)'],
      undefined,
      { workdir: '/workspace/sub', env: { LIGULE_TEST: '1' } },
    );
    const networkIdx = args.indexOf('--network');
    assert.ok(networkIdx !== -1);
    assert.equal(args[networkIdx + 1], 'none');
    assert.ok(args.some((arg) => arg.endsWith(':/workspace:ro')));
    assert.ok(args.some((arg) => arg.includes('/extra:ro') || arg.includes('\\extra:ro')));
    assert.ok(args.includes('-w') && args[args.indexOf('-w') + 1] === '/workspace/sub');
    assert.ok(args.includes('-e') && args[args.indexOf('-e') + 1] === 'LIGULE_TEST=1');

    // network='policy' must also fail closed to --network none
    const policyArgs = buildDockerRunArgs(
      { handle: 'box', image: 'node:24-alpine', network: 'policy' },
      'ligule-test-container-2',
      { mode: 'workspace-write', workspaceRoot },
      ['true'],
    );
    assert.equal(policyArgs[policyArgs.indexOf('--network') + 1], 'none');

    // Image names starting with '-' must be rejected
    assert.throws(
      () => buildDockerRunArgs(
        { handle: 'box', image: '--privileged' },
        'ligule-bad-image',
        { mode: 'read-only', workspaceRoot },
        ['true'],
      ),
      (error: { code?: string }) => error.code === 'exec_host_config_invalid',
    );
  });

  it('rejects symlinks pointing outside workspaceRoot', async () => {
    const workspaceRoot = await makeTempDir('ligule-container-sym-ws-');
    const outsideDir = await makeTempDir('ligule-container-sym-out-');
    const linkPath = join(workspaceRoot, 'escape-link');
    try {
      await symlink(outsideDir, linkPath, 'junction');
    } catch {
      return; // Skip only if OS forbids creating symlinks/junctions
    }
    assert.throws(
      () => validateContainerMounts([linkPath], { mode: 'workspace-write', workspaceRoot }),
      (error: { code?: string }) => error.code === 'exec_host_container_mount_forbidden',
    );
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
