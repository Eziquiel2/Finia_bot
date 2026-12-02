import { and, eq, isNull, or } from "drizzle-orm";
import { categories, type Category, type CategoryType, type FiniaDb } from "@finia/database";
import { ConflictError, ValidationError, normalizeText } from "@finia/shared";
import { recordAuditLog } from "./audit.js";
import { assertCanViewSpace } from "./rbac.js";

const CATEGORY_SYNONYMS: Record<string, string[]> = {
  alimentacao: [
    "almoco",
    "jantar",
    "lanche",
    "cafe",
    "restaurante",
    "ifood",
    "pizza",
    "comida",
    "refeicao",
    "padaria",
    "marmita"
  ],
  transporte: [
    "uber",
    "99",
    "taxi",
    "onibus",
    "metro",
    "trem",
    "gasolina",
    "combustivel",
    "estacionamento",
    "pedagio",
    "passagem"
  ],
  mercado: ["supermercado", "hortifruti", "feira", "acougue", "atacadao", "carrefour", "compras"],
  moradia: ["aluguel", "condominio", "luz", "energia", "agua", "internet", "gas", "iptu", "casa"],
  lazer: ["cinema", "streaming", "netflix", "spotify", "bar", "show", "viagem", "jogo", "parque"],
  saude: ["farmacia", "remedio", "medico", "consulta", "exame", "dentista", "academia", "plano"],
  salario: ["pagamento", "holerite", "freela", "freelance", "bonus", "rendimento", "proventos"]
};

export async function listCategories(
  db: FiniaDb,
  input: { userId: string; spaceId: string; type?: CategoryType }
): Promise<Category[]> {
  await assertCanViewSpace(db, input.userId, input.spaceId);

  const spaceCondition = or(isNull(categories.spaceId), eq(categories.spaceId, input.spaceId));
  const whereClause = input.type
    ? and(spaceCondition, eq(categories.type, input.type))
    : spaceCondition;

  return db.select().from(categories).where(whereClause);
}

export async function createCustomCategory(
  db: FiniaDb,
  input: { userId: string; spaceId: string; name: string; type: CategoryType }
): Promise<Category> {
  await assertCanViewSpace(db, input.userId, input.spaceId);

  const name = input.name.trim();
  if (name.length < 2 || name.length > 100) {
    throw new ValidationError("O nome da categoria deve ter entre 2 e 100 caracteres.");
  }

  const existing = await listCategories(db, {
    userId: input.userId,
    spaceId: input.spaceId,
    type: input.type
  });

  const normalizedName = normalizeText(name);
  if (existing.some((c) => normalizeText(c.name) === normalizedName)) {
    throw new ConflictError(`Categoria "${name}" já existe neste espaço.`);
  }

  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(categories)
      .values({
        spaceId: input.spaceId,
        name,
        type: input.type
      })
      .returning();

    if (!created) {
      throw new Error("Falha ao criar categoria personalizada.");
    }

    await recordAuditLog(tx, {
      entityType: "category",
      entityId: created.id,
      action: "CATEGORY_CREATED",
      actorId: input.userId,
      afterState: { name: created.name, type: created.type, spaceId: created.spaceId }
    });

    return created;
  });
}

export async function resolveCategoryByHint(
  db: FiniaDb,
  input: { userId: string; spaceId: string; hint?: string | null; description?: string | null; type: CategoryType }
): Promise<Category | null> {
  const available = await listCategories(db, {
    userId: input.userId,
    spaceId: input.spaceId,
    type: input.type
  });

  if (available.length === 0) return null;

  const probes = [input.hint, input.description]
    .filter((v): v is string => Boolean(v && v.trim()))
    .map(normalizeText);

  for (const probe of probes) {
    // 1. Exact match
    const exact = available.find((c) => normalizeText(c.name) === probe);
    if (exact) return exact;

    // 2. Partial match
    const partial = available.find((c) => {
      const n = normalizeText(c.name);
      return probe.includes(n) || n.includes(probe);
    });
    if (partial) return partial;

    // 3. Synonym table match
    for (const [canonical, synonyms] of Object.entries(CATEGORY_SYNONYMS)) {
      if (synonyms.some((syn) => probe.includes(syn))) {
        const matched = available.find((c) => normalizeText(c.name) === canonical);
        if (matched) return matched;
      }
    }
  }

  return null;
}
