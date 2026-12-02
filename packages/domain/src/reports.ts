import { and, desc, eq, gte, inArray, lte } from "drizzle-orm";
import {
  accountPostings,
  accounts,
  categories,
  financialEvents,
  type Account,
  type FinancialEventType,
  type FiniaDb
} from "@finia/database";
import { assertCanUseAccount, assertCanViewSpace } from "./rbac.js";

export interface SpaceSummaryInput {
  actorUserId: string;
  spaceId: string;
  periodStart?: string;
  periodEnd?: string;
  categoryId?: string;
  accountId?: string;
}

export interface CategoryBreakdownItem {
  categoryId: string | null;
  categoryName: string;
  type: "EXPENSE" | "INCOME";
  totalMinor: number;
  count: number;
}

export interface SpaceEventListItem {
  id: string;
  type: FinancialEventType;
  amountMinor: number;
  description: string;
  occurredAt: string;
  categoryId: string | null;
  categoryName: string | null;
  source: string;
  status: string;
  createdBy: string;
}

export interface SpaceSummaryResult {
  spaceId: string;
  spaceName: string;
  periodStart: string | null;
  periodEnd: string | null;
  totalExpenseMinor: number;
  totalIncomeMinor: number;
  netMinor: number;
  eventCount: number;
  byCategory: CategoryBreakdownItem[];
  events: SpaceEventListItem[];
}

/**
 * T-13 (RF-06, RN-10, RN-14):
 * Consultas agregadas por período, categoria, conta e espaço respeitando RBAC.
 * Transferências (TRANSFER) são excluídas dos totais de despesa/receita.
 */
export async function getSpaceSummary(
  db: FiniaDb,
  input: SpaceSummaryInput
): Promise<SpaceSummaryResult> {
  const access = await assertCanViewSpace(db, input.actorUserId, input.spaceId);

  if (input.accountId) {
    await assertCanUseAccount(db, input.actorUserId, input.accountId);
  }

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
  if (input.categoryId) {
    conditions.push(eq(financialEvents.categoryId, input.categoryId));
  }

  let eventIdsForAccount: string[] | null = null;
  if (input.accountId) {
    const postingRows = await db
      .select({ eventId: accountPostings.eventId })
      .from(accountPostings)
      .where(eq(accountPostings.accountId, input.accountId));
    eventIdsForAccount = [...new Set(postingRows.map((p) => p.eventId))];
    if (eventIdsForAccount.length === 0) {
      return {
        spaceId: access.space.id,
        spaceName: access.space.name,
        periodStart: input.periodStart ?? null,
        periodEnd: input.periodEnd ?? null,
        totalExpenseMinor: 0,
        totalIncomeMinor: 0,
        netMinor: 0,
        eventCount: 0,
        byCategory: [],
        events: []
      };
    }
    conditions.push(inArray(financialEvents.id, eventIdsForAccount));
  }

  const rows = await db
    .select({
      event: financialEvents,
      categoryName: categories.name
    })
    .from(financialEvents)
    .leftJoin(categories, eq(financialEvents.categoryId, categories.id))
    .where(and(...conditions))
    .orderBy(desc(financialEvents.occurredAt), desc(financialEvents.createdAt));

  let totalExpenseMinor = 0;
  let totalIncomeMinor = 0;
  const categoryMap = new Map<string, CategoryBreakdownItem>();
  const events: SpaceEventListItem[] = [];

  for (const row of rows) {
    const ev = row.event;
    events.push({
      id: ev.id,
      type: ev.type,
      amountMinor: ev.amountMinor,
      description: ev.description,
      occurredAt: ev.occurredAt,
      categoryId: ev.categoryId,
      categoryName: row.categoryName,
      source: ev.source,
      status: ev.status,
      createdBy: ev.createdBy
    });

    // RN-10: Transferências não inflam receitas nem despesas
    if (ev.type === "EXPENSE") {
      totalExpenseMinor += ev.amountMinor;
      const key = `EXPENSE:${ev.categoryId ?? "none"}`;
      const existing = categoryMap.get(key);
      if (existing) {
        existing.totalMinor += ev.amountMinor;
        existing.count += 1;
      } else {
        categoryMap.set(key, {
          categoryId: ev.categoryId,
          categoryName: row.categoryName ?? "Sem categoria",
          type: "EXPENSE",
          totalMinor: ev.amountMinor,
          count: 1
        });
      }
    } else if (ev.type === "INCOME") {
      totalIncomeMinor += ev.amountMinor;
      const key = `INCOME:${ev.categoryId ?? "none"}`;
      const existing = categoryMap.get(key);
      if (existing) {
        existing.totalMinor += ev.amountMinor;
        existing.count += 1;
      } else {
        categoryMap.set(key, {
          categoryId: ev.categoryId,
          categoryName: row.categoryName ?? "Sem categoria",
          type: "INCOME",
          totalMinor: ev.amountMinor,
          count: 1
        });
      }
    }
  }

  const byCategory = [...categoryMap.values()].sort((a, b) => b.totalMinor - a.totalMinor);

  return {
    spaceId: access.space.id,
    spaceName: access.space.name,
    periodStart: input.periodStart ?? null,
    periodEnd: input.periodEnd ?? null,
    totalExpenseMinor,
    totalIncomeMinor,
    netMinor: totalIncomeMinor - totalExpenseMinor,
    eventCount: events.length,
    byCategory,
    events
  };
}

export interface AccountBalanceResult {
  account: Account;
  initialBalanceMinor: number | null;
  postingsNetMinor: number;
  balanceMinor: number;
  isEstimated: boolean;
  estimatedNotice: string | null;
}

/**
 * T-13 (RN-13, CT-10):
 * Calcula saldo da conta considerando apenas eventos ACTIVE.
 * Sinaliza isEstimated = true quando initial_balance_minor for nulo.
 */
export async function getAccountBalance(
  db: FiniaDb,
  input: { actorUserId: string; accountId: string }
): Promise<AccountBalanceResult> {
  const account = await assertCanUseAccount(db, input.actorUserId, input.accountId);

  const rows = await db
    .select({
      amountMinor: accountPostings.amountMinor
    })
    .from(accountPostings)
    .innerJoin(financialEvents, eq(accountPostings.eventId, financialEvents.id))
    .where(and(eq(accountPostings.accountId, account.id), eq(financialEvents.status, "ACTIVE")));

  let postingsNetMinor = 0;
  for (const row of rows) {
    postingsNetMinor += row.amountMinor;
  }

  const isEstimated = account.initialBalanceMinor === null;
  const balanceMinor = (account.initialBalanceMinor ?? 0) + postingsNetMinor;

  return {
    account,
    initialBalanceMinor: account.initialBalanceMinor,
    postingsNetMinor,
    balanceMinor,
    isEstimated,
    estimatedNotice: isEstimated
      ? "Saldo estimado/parcial (saldo inicial da conta não foi informado)."
      : null
  };
}

export async function listUserAccountBalances(
  db: FiniaDb,
  userId: string
): Promise<AccountBalanceResult[]> {
  const userAccounts = await db.select().from(accounts).where(eq(accounts.userId, userId));
  const results: AccountBalanceResult[] = [];
  for (const account of userAccounts) {
    results.push(await getAccountBalance(db, { actorUserId: userId, accountId: account.id }));
  }
  return results;
}
