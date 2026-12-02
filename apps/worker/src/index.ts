import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createDatabase, type FiniaDb } from "@finia/database";
import { cleanupExpiredStagingBatches } from "@finia/domain";
import { logger } from "@finia/shared";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config();
dotenv.config({ path: path.resolve(__dirname, "../../../.env") });

export interface WorkerCycleResult {
  expiredBatchesCancelled: number;
}

export async function runWorkerMaintenanceCycle(db: FiniaDb): Promise<WorkerCycleResult> {
  const expiredBatchesCancelled = await cleanupExpiredStagingBatches(db, 24);
  if (expiredBatchesCancelled > 0) {
    logger.info(
      { expiredBatchesCancelled },
      "Worker cancelou lotes de staging expirados (>24h)."
    );
  }
  return { expiredBatchesCancelled };
}

async function bootstrap(): Promise<void> {
  const conn = createDatabase();
  const intervalMs = Number(process.env.WORKER_INTERVAL_MS ?? 15 * 60 * 1000);

  logger.info({ intervalMs }, "FINIA Worker iniciado.");

  const execute = async () => {
    try {
      await runWorkerMaintenanceCycle(conn.db);
    } catch (err) {
      logger.error({ err }, "Erro durante ciclo de manutenção do FINIA Worker.");
    }
  };

  await execute();
  const timer = setInterval(execute, intervalMs);

  const shutdown = async () => {
    logger.info("Encerrando FINIA Worker...");
    clearInterval(timer);
    await conn.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  bootstrap().catch((err) => {
    logger.error({ err }, "Erro fatal no FINIA Worker.");
    process.exit(1);
  });
}
