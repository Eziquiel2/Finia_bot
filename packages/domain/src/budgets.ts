import { and, desc, eq, gte, lte } from "drizzle-orm";
import {
  budgets,
  categories,
  financialEvents,
  type Budget,
  type FiniaDb
} from "@finia/database";
import {
  ValidationError,
  assertSafeIntegerAmount,
  formatBrl,
  getMonthBoundsIso
} from "@finia/shared";
import { recordAuditLog } from "./audit.js";
import { assertCanViewSpace } from "./rbac.js";

export interface SetCategoryBudgetInput {
  actorUserId: string;
  spaceId: string;
  categoryId: string;
  limitMinor: number;
}

export interface BudgetStatusItem {
  budget: Budget;
  categoryName: string;
  month: string;
  spentMinor: number;
  limitMinor: number;
  percentUsed: number;
  level: "OK" | "WARNING_80" | "EXCEEDED_100";
}

export interface BudgetAlertResult {
  level: "WARNING_80" | "EXCEEDED_100";
  categoryName: string;
  spentMinor: number;
  limitMinor: number;
  percentUsed: number;
  message: string;
}

/**
 * T-21 (RF-11): Define ou atualiza o teto mensal de gastos para uma categoria no espaço.
 */
export async function setCategoryBudget(
  db: FiniaDb,
  input: SetCategoryBudgetInput
): Promise<Budget> {
  assertSafeIntegerAmount(input.limitMinor, "limitMinor");
  if (input.limitMinor <= 0) {
    throw new ValidationError("O limite mensal do orçamento deve ser maior que zero.");
  }

  await assertCanViewSpace(db, input.actorUserId, input.spaceId);

  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(budgets)
      .where(and(eq(budgets.spaceId, input.spaceId), eq(budgets.categoryId, input.categoryId)))
      .limit(1);

    if (existing) {
      const [updated] = await tx
        .update(budgets)
        .set({
          limitMinor: input.limitMinor,
          updatedAt: new Date()
        })
        .where(eq(budgets.id, existing.id))
        .returning();

      if (!updated) throw new Error("Falha ao atualizar orçamento.");

      await recordAuditLog(tx, {
        entityType: "budget",
        entityId: updated.id,
        action: "BUDGET_UPDATED",
        actorId: input.actorUserId,
        beforeState: { limitMinor: existing.limitMinor },
        afterState: { limitMinor: updated.limitMinor }
      });

      return updated;
    }

    const [created] = await tx
      .insert(budgets)
      .values({
        spaceId: input.spaceId,
        categoryId: input.categoryId,
        limitMinor: input.limitMinor,
        createdBy: input.actorUserId
      })
      .returning();

    if (!created) throw new Error("Falha ao criar orçamento.");

    await recordAuditLog(tx, {
      entityType: "budget",
      entityId: created.id,
      action: "BUDGET_CREATED",
      actorId: input.actorUserId,
      afterState: {
        spaceId: created.spaceId,
        categoryId: created.categoryId,
        limitMinor: created.limitMinor
      }
    });

    return created;
  });
}

/**
 * T-21 (RF-11): Lista orçamentos do espaço com gasto acumulado no mês e status de alerta.
 */
export async function listSpaceBudgets(
  db: FiniaDb,
  input: { actorUserId: string; spaceId: string; yearMonth?: string }
): Promise<BudgetStatusItem[]> {
  await assertCanViewSpace(db, input.actorUserId, input.spaceId);

  const bounds = getMonthBoundsIso(input.yearMonth);
  const budgetRows = await db
    .select({
      budget: budgets,
      categoryName: categories.name
    })
    .from(budgets)
    .innerJoin(categories, eq(budgets.categoryId, categories.id))
    .where(eq(budgets.spaceId, input.spaceId));

  const results: BudgetStatusItem[] = [];

  for (const row of budgetRows) {
    const spentRows = await db
      .select({ amountMinor: financialEvents.amountMinor })
      .from(financialEvents)
      .where(
        and(
          eq(financialEvents.spaceId, input.spaceId),
          eq(financialEvents.categoryId, row.budget.categoryId),
          eq(financialEvents.type, "EXPENSE"),
          eq(financialEvents.status, "ACTIVE"),
          gte(financialEvents.occurredAt, bounds.start),
          lte(financialEvents.occurredAt, bounds.end)
        )
      );

    const spentMinor = spentRows.reduce((sum, r) => sum + r.amountMinor, 0);
    const percentUsed = Math.round((spentMinor * 100) / row.budget.limitMinor);
    const level: BudgetStatusItem["level"] =
      spentMinor >= row.budget.limitMinor
        ? "EXCEEDED_100"
        : spentMinor * 100 >= row.budget.limitMinor * 80
          ? "WARNING_80"
          : "OK";

    results.push({
      budget: row.budget,
      categoryName: row.categoryName,
      month: bounds.yearMonth,
      spentMinor,
      limitMinor: row.budget.limitMinor,
      percentUsed,
      level
    });
  }

  return results;
}

/**
 * T-21 (RF-11): Avalia se uma nova despesa atingiu 80% ou 100% do teto mensal da categoria.
 */
export async function evaluateBudgetAlertAfterExpense(
  db: FiniaDb,
  input: {
    actorUserId: string;
    spaceId: string;
    categoryId: string | null;
    occurredAt: string;
  }
): Promise<BudgetAlertResult | null> {
  if (!input.categoryId) return null;

  await assertCanViewSpace(db, input.actorUserId, input.spaceId);

  const [row] = await db
    .select({
      budget: budgets,
      categoryName: categories.name
    })
    .from(budgets)
    .innerJoin(categories, eq(budgets.categoryId, categories.id))
    .where(and(eq(budgets.spaceId, input.spaceId), eq(budgets.categoryId, input.categoryId)))
    .limit(1);

  if (!row) return null;

  const bounds = getMonthBoundsIso(input.occurredAt.slice(0, 7));
  const spentRows = await db
    .select({ amountMinor: financialEvents.amountMinor })
    .from(financialEvents)
    .where(
      and(
        eq(financialEvents.spaceId, input.spaceId),
        eq(financialEvents.categoryId, input.categoryId),
        eq(financialEvents.type, "EXPENSE"),
        eq(financialEvents.status, "ACTIVE"),
        gte(financialEvents.occurredAt, bounds.start),
        lte(financialEvents.occurredAt, bounds.end)
      )
    );

  const spentMinor = spentRows.reduce((sum, r) => sum + r.amountMinor, 0);
  const limitMinor = row.budget.limitMinor;
  const percentUsed = Math.round((spentMinor * 100) / limitMinor);

  if (spentMinor >= limitMinor) {
    return {
      level: "EXCEEDED_100",
      categoryName: row.categoryName,
      spentMinor,
      limitMinor,
      percentUsed,
      message:
        `🚨 *Alerta de Orçamento (100%+):* Você atingiu *${percentUsed}%* do limite mensal de *${row.categoryName}* ` +
        `(${formatBrl(spentMinor)} de ${formatBrl(limitMinor)}).`
    };
  }

  if (spentMinor * 100 >= limitMinor * 80) {
    return {
      level: "WARNING_80",
      categoryName: row.categoryName,
      spentMinor,
      limitMinor,
      percentUsed,
      message:
        `⚠️ *Alerta de Orçamento (80%+):* Você já utilizou *${percentUsed}%* do limite mensal de *${row.categoryName}* ` +
        `(${formatBrl(spentMinor)} de ${formatBrl(limitMinor)}).`
    };
  }

  return null;
}

export interface SpaceExportRow {
  occurredAt: string;
  type: string;
  description: string;
  categoryName: string | null;
  amountMinor: number;
  source: string;
  status: string;
}

/**
 * T-21 (RF-12): Busca eventos autorizados de um espaço para exportação em CSV (respeitando RBAC).
 */
export async function getSpaceEventsForExport(
  db: FiniaDb,
  input: {
    actorUserId: string;
    spaceId: string;
    periodStart?: string;
    periodEnd?: string;
  }
): Promise<{ spaceName: string; rows: SpaceExportRow[] }> {
  const access = await assertCanViewSpace(db, input.actorUserId, input.spaceId);

  const conditions = [
    eq(financialEvents.spaceId, input.spaceId),
    eq(financialEvents.status, "ACTIVE")
  ];

  if (input.periodStart) {
    conditions.push(gte(financialEvents.occurredAt, input.periodStart));
  }
  if (input.periodEnd) {
    conditions.push(lte(financialEvents.occurredAt, input.periodEnd));
  }

  const rows = await db
    .select({
      occurredAt: financialEvents.occurredAt,
      type: financialEvents.type,
      description: financialEvents.description,
      categoryName: categories.name,
      amountMinor: financialEvents.amountMinor,
      source: financialEvents.source,
      status: financialEvents.status
    })
    .from(financialEvents)
    .leftJoin(categories, eq(financialEvents.categoryId, categories.id))
    .where(and(...conditions))
    .orderBy(desc(financialEvents.occurredAt), desc(financialEvents.createdAt));

  return {
    spaceName: access.space.name,
    rows
  };
}
