import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

const { Pool } = pg;

export type FiniaDb = NodePgDatabase<typeof schema>;

export interface DatabaseConnection {
  pool: pg.Pool;
  db: FiniaDb;
  close: () => Promise<void>;
}

export function createDatabase(connectionString?: string): DatabaseConnection {
  const url =
    connectionString ??
    process.env.DATABASE_URL ??
    "postgresql://finia:finia_dev_password@localhost:5432/finia";

  const pool = new Pool({
    connectionString: url,
    max: 10
  });

  const db = drizzle(pool, { schema });

  return {
    pool,
    db,
    close: async () => {
      await pool.end();
    }
  };
}
