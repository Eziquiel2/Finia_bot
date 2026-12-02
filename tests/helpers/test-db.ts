import {
  createDatabase,
  runMigrations,
  seedDefaultCategories,
  type DatabaseConnection
} from "@finia/database";

export const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgresql://finia:finia_dev_password@127.0.0.1:5433/finia_test";

let migrated = false;

export async function setupTestDb(): Promise<DatabaseConnection> {
  if (!migrated) {
    await runMigrations(TEST_DB_URL);
    migrated = true;
  }
  const conn = createDatabase(TEST_DB_URL);
  await resetTestDb(conn);
  await seedDefaultCategories(conn.db);
  return conn;
}

export async function resetTestDb(conn: DatabaseConnection): Promise<void> {
  await conn.pool.query(`
    TRUNCATE TABLE
      reconciliation_matches,
      import_rows,
      import_batches,
      expense_allocations,
      account_postings,
      financial_events,
      budgets,
      invitations,
      memberships,
      accounts,
      categories,
      spaces,
      telegram_identities,
      telegram_updates,
      audit_logs,
      users
    RESTART IDENTITY CASCADE
  `);
}
