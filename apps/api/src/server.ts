import Fastify, { type FastifyInstance } from "fastify";
import type { DatabaseConnection } from "@finia/database";
import { logger } from "@finia/shared";

export function createHttpServer(conn: DatabaseConnection): FastifyInstance {
  const app = Fastify({ logger: false });

  app.get("/health", async (_req, reply) => {
    try {
      await conn.pool.query("SELECT 1");
      return reply.status(200).send({
        status: "ok",
        service: "finia-api",
        database: "connected",
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      logger.error({ err }, "Healthcheck falhou ao consultar PostgreSQL.");
      return reply.status(503).send({
        status: "degraded",
        service: "finia-api",
        database: "disconnected"
      });
    }
  });

  return app;
}
