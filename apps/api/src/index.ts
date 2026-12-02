import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createDatabase } from "@finia/database";
import { GroqSemanticExtractor } from "@finia/ai";
import { logger } from "@finia/shared";
import { createFiniaBot } from "./bot.js";
import { createDocumentImportHandler } from "./import-handler.js";
import { createP1CommandsHandler } from "./p1-commands.js";
import { createHttpServer } from "./server.js";
import { SessionStore } from "./session.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config();
dotenv.config({ path: path.resolve(__dirname, "../../../.env") });

export * from "./idempotency.js";
export * from "./session.js";
export * from "./orchestrator.js";
export * from "./bot.js";
export * from "./import-handler.js";
export * from "./p1-commands.js";
export * from "./server.js";

async function bootstrap(): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const port = Number(process.env.API_PORT ?? 3000);
  const conn = createDatabase();

  const server = createHttpServer(conn);
  await server.listen({ port, host: "0.0.0.0" });
  logger.info({ port }, "Servidor Fastify iniciado.");

  let stopBot: (() => Promise<void>) | null = null;

  if (token && !token.includes("REPLACE_WITH_")) {
    const extractor = new GroqSemanticExtractor();
    const sessions = new SessionStore();
    const documentImport = createDocumentImportHandler({ db: conn.db, sessions });
    const p1Commands = createP1CommandsHandler(conn.db);
    const { bot } = createFiniaBot({
      token,
      db: conn.db,
      extractor,
      sessions,
      documentImport,
      p1Commands
    });

    void bot.start({
      onStart: (info) => {
        logger.info({ botUsername: info.username }, "Bot FINIA iniciado em modo Long Polling.");
      }
    });

    stopBot = async () => {
      await bot.stop();
    };
  } else {
    logger.warn(
      "TELEGRAM_BOT_TOKEN não configurado; apenas o servidor HTTP /health foi iniciado."
    );
  }

  const shutdown = async () => {
    logger.info("Encerrando FINIA API...");
    if (stopBot) await stopBot();
    await server.close();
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
    logger.error({ err }, "Erro fatal ao iniciar FINIA API.");
    process.exit(1);
  });
}
