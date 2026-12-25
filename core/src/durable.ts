/**
 * Public experimental entry for Ligule's durable task state machine
 * and turn/interaction adapters.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
export * from './durable/index.js';
export { openSqliteDatabase, defaultStateDatabasePath, type OpenSqliteOptions, type SqliteDatabase } from './storage/sqlite.js';
export { applyMigrations, CORE_SCHEMA_MIGRATIONS, type SqliteMigration } from './storage/migrations.js';
export { createSqliteSessionBridge, type IndexedSessionRow, type SqliteSessionBridge, type SqliteSessionBridgeOptions } from './session/sqlite-bridge.js';
