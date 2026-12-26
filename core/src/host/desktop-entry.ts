#!/usr/bin/env node
import { serveHost } from './host.js';
import { loadHostEnvironment } from './environment.js';
import { createConfigStore } from '../kernel/config-store.js';
import { createInteractivePermissionContext } from '../capability/permission-capabilities.js';
import { createDurableEngine } from '../durable/engine.js';
import { reconcileUnknownOutcomesToSessionLogs } from '../durable/recovery-bridge.js';
import { defaultStateDatabasePath, openSqliteDatabase } from '../storage/sqlite.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../storage/migrations.js';
import { sessionDirectory } from '../session/list.js';
import { fileURLToPath } from 'node:url';

const projectRoot = process.cwd();
const shippedModes = fileURLToPath(new URL('../../modes/', import.meta.url));
async function loadProjectEnvironment(root: string) {
  return loadHostEnvironment(root, shippedModes);
}

const sqlite = openSqliteDatabase({ path: defaultStateDatabasePath() });
let durable: ReturnType<typeof createDurableEngine> | undefined;
let cleanedUp = false;
function cleanupStorage(): void {
  if (cleanedUp) return;
  cleanedUp = true;
  try {
    durable?.close();
  } finally {
    try {
      if (!sqlite.readOnly && sqlite.path !== ':memory:') sqlite.checkpoint('TRUNCATE');
    } finally {
      sqlite.close();
    }
  }
}

try {
  applyMigrations(sqlite, CORE_SCHEMA_MIGRATIONS);
  durable = createDurableEngine({ db: sqlite, migrate: false });
  const resumeReport = durable.resume();
  const { layers, ...environment } = await loadProjectEnvironment(projectRoot);
  if (resumeReport.unknownOutcomeTaskIds.length > 0) {
    const defaultSessionDir = sessionDirectory({
      workspaceRoot: environment.config.workspaceRoot ?? projectRoot,
      boundary: environment.config.boundary ?? projectRoot,
    });
    await reconcileUnknownOutcomesToSessionLogs({
      engine: durable,
      resumeReport,
      resolveSessionDirectory: (sid) => {
        const row = sqlite.prepare('SELECT project_root FROM sessions WHERE id = ?;').get(sid) as { project_root?: string } | undefined;
        if (typeof row?.project_root === 'string' && row.project_root !== '') {
          return sessionDirectory({ workspaceRoot: row.project_root, boundary: row.project_root });
        }
        return defaultSessionDir;
      },
    });
  }
  const permission = await createInteractivePermissionContext({
    shellConfig: environment.config,
    workspaceRoot: environment.config.workspaceRoot ?? environment.config.boundary ?? projectRoot,
  });
  const host = serveHost({
    ...environment,
    permission,
    loadEnvironment: loadProjectEnvironment,
    interactive: true,
    permissionControl: true,
    configLayers: layers,
    configStoreFor: (root, ownLayers) => createConfigStore({ projectRoot: root, layers: ownLayers }),
    sqlite,
    durable,
  });
  const shutdown = (): void => {
    void host.release().finally(() => {
      cleanupStorage();
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.once('exit', cleanupStorage);
} catch (error) {
  cleanupStorage();
  throw error;
}
