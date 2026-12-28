import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';

import { createDelegationGrant, delegationPathOf, listDelegationGrants, revokeDelegationGrant } from '../../core/dist/host/agent-control.js';
import { setTrusted } from '@ligule/core/kernel/workspace-trust.js';

const execFileAsync = promisify(execFile);
const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

test('ligule schedule CLI validates trust/grant, adds, lists, disables, enables, and removes cron automations in SQLite', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ligule-cli-schedule-'));
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;
  const env = { ...process.env, LIGULE_HOME: home };

  try {
    await setTrusted(home, true);
    const grantsPath = delegationPathOf();
    const grantSnap = await createDelegationGrant(grantsPath, {
      name: 'cli-schedule-grant',
      projectRoot: home,
      maxPermissionProfile: 'read-only',
      defaultPermissionProfile: 'read-only',
      maxNetwork: 'disabled',
      defaultNetwork: 'disabled',
      defaultPolicy: 'ask',
      allowedPolicies: ['ask', 'never'],
      allowOperator: false,
      confirmFullAccess: false,
      confirmUnrestrictedNetwork: false,
      expiresAt: null,
    }, (await listDelegationGrants(grantsPath)).version);
    const grantId = grantSnap.grants[grantSnap.grants.length - 1]!.id;

    // Invalid grant fails closed
    await assert.rejects(() => execFileAsync(process.execPath, [
      cliEntry, 'schedule', 'add', '--name', 'bad', '--cron', '0 2 * * *', '--grant', 'nonexistent', '--prompt', 'x', '--project', home, '--json',
    ], { env }));

    const added = await execFileAsync(process.execPath, [
      cliEntry,
      'schedule',
      'add',
      '--name', 'nightly-check',
      '--cron', '0 2 * * *',
      '--grant', grantId,
      '--prompt', 'run nightly check',
      '--project', home,
      '--json',
    ], { env });
    const addedJson = JSON.parse(added.stdout) as { ok: boolean; automation: { id: string; enabled: boolean } };
    assert.equal(addedJson.ok, true);
    const id = addedJson.automation.id;
    assert.equal(addedJson.automation.enabled, true);

    const listed = await execFileAsync(process.execPath, [cliEntry, 'schedule', 'list', '--json'], { env });
    const listedJson = JSON.parse(listed.stdout) as { ok: boolean; automations: { id: string }[] };
    assert.equal(listedJson.automations.length, 1);
    assert.equal(listedJson.automations[0]?.id, id);

    const disabled = await execFileAsync(process.execPath, [cliEntry, 'schedule', 'disable', id, '--json'], { env });
    assert.equal((JSON.parse(disabled.stdout) as { automation: { enabled: boolean } }).automation.enabled, false);

    const enabled = await execFileAsync(process.execPath, [cliEntry, 'schedule', 'enable', id, '--json'], { env });
    assert.equal((JSON.parse(enabled.stdout) as { automation: { enabled: boolean } }).automation.enabled, true);

    await execFileAsync(process.execPath, [cliEntry, 'schedule', 'disable', id, '--json'], { env });
    await revokeDelegationGrant(grantsPath, grantId, (await listDelegationGrants(grantsPath)).version);
    await assert.rejects(() => execFileAsync(process.execPath, [cliEntry, 'schedule', 'enable', id, '--json'], { env }));

    const removed = await execFileAsync(process.execPath, [cliEntry, 'schedule', 'remove', id, '--json'], { env });
    assert.equal((JSON.parse(removed.stdout) as { removed: string }).removed, id);

    const empty = await execFileAsync(process.execPath, [cliEntry, 'schedule', 'list', '--json'], { env });
    assert.equal((JSON.parse(empty.stdout) as { automations: unknown[] }).automations.length, 0);
  } finally {
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
