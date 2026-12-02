import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { logger } from "@finia/shared";
import { createDatabase } from "./client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config();
dotenv.config({ path: path.resolve(__dirname, "../../../.env") });
export const MIGRATIONS_FOLDER = path.resolve(__dirname, "../drizzle");

export async function runMigrations(connectionString?: string): Promise<void> {
  const conn = createDatabase(connectionString);
  try {
    await migrate(conn.db, { migrationsFolder: MIGRATIONS_FOLDER });
    logger.info({ migrationsFolder: MIGRATIONS_FOLDER }, "Migrations executadas com sucesso.");
  } finally {
    await conn.close();
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runMigrations().catch((err) => {
    logger.error({ err }, "Erro ao executar migrations.");
    process.exit(1);
  });
}
