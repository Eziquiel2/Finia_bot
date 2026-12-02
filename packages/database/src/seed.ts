import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { and, eq, isNull } from "drizzle-orm";
import { logger } from "@finia/shared";
import { createDatabase, type FiniaDb } from "./client.js";
import { categories, type CategoryType } from "./schema.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config();
dotenv.config({ path: path.resolve(__dirname, "../../../.env") });

export interface DefaultCategorySeed {
  name: string;
  type: CategoryType;
}

export const DEFAULT_GLOBAL_CATEGORIES: readonly DefaultCategorySeed[] = [
  { name: "Alimentação", type: "EXPENSE" },
  { name: "Transporte", type: "EXPENSE" },
  { name: "Mercado", type: "EXPENSE" },
  { name: "Moradia", type: "EXPENSE" },
  { name: "Lazer", type: "EXPENSE" },
  { name: "Saúde", type: "EXPENSE" },
  { name: "Salário", type: "INCOME" },
  { name: "Outros", type: "EXPENSE" },
  { name: "Outras Receitas", type: "INCOME" }
];

export async function seedDefaultCategories(db: FiniaDb): Promise<number> {
  let inserted = 0;

  for (const cat of DEFAULT_GLOBAL_CATEGORIES) {
    const existing = await db
      .select({ id: categories.id })
      .from(categories)
      .where(
        and(
          isNull(categories.spaceId),
          eq(categories.name, cat.name),
          eq(categories.type, cat.type)
        )
      )
      .limit(1);

    if (existing.length === 0) {
      await db.insert(categories).values({
        spaceId: null,
        name: cat.name,
        type: cat.type
      });
      inserted += 1;
    }
  }

  return inserted;
}

export async function runSeed(connectionString?: string): Promise<number> {
  const conn = createDatabase(connectionString);
  try {
    const inserted = await seedDefaultCategories(conn.db);
    logger.info({ inserted }, "Seed de categorias globais concluído.");
    return inserted;
  } finally {
    await conn.close();
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runSeed().catch((err) => {
    logger.error({ err }, "Erro ao executar seed.");
    process.exit(1);
  });
}
