import { and, desc, eq } from "drizzle-orm";
import {
  accountPostings,
  categories,
  expenseAllocations,
  financialEvents,
  type AccountPosting,
  type EventSource,
  type ExpenseAllocation,
  type FinancialEvent,
  type FiniaDb
} from "@finia/database";
import {
  NotFoundError,
  ValidationError,
  assertSafeIntegerAmount,
  normalizeText
} from "@finia/shared";
import { recordAuditLog } from "./audit.js";
import {
  assertCanCreateEvent,
  assertCanModifyEvent,
  assertCanUseAccount,
  assertCanViewSpace
} from "./rbac.js";

export interface RecordFinancialEventInput {
  actorUserId: string;
  spaceId: string;
  accountId: string;
  type: "EXPENSE" | "INCOME" | "ADJUSTMENT";
  amountMinor: number;
  description: string;
  occurredAt: string; // YYYY-MM-DD
  categoryId?: string | null;
  source: EventSource;
  adjustmentDirection?: "INFLOW" | "OUTFLOW";
  externalId?: string | null;
  fingerprint?: string | null;
}

export interface RecordedFinancialEventResult {
  event: FinancialEvent;
  postings: AccountPosting[];
  allocations: ExpenseAllocation[];
}

function validateIsoDate(dateStr: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new ValidationError(`Data inválida (esperado YYYY-MM-DD): ${dateStr}`);
  }
}

/**
 * T-10 (RN-06, RN-07, RN-14):
 * Persiste evento financeiro, account_postings, expense_allocations e audit_logs em transação ACID única.
 */
export async function recordFinancialEvent(
  db: FiniaDb,
  input: RecordFinancialEventInput
): Promise<RecordedFinancialEventResult> {
  assertSafeIntegerAmount(input.amountMinor, "amountMinor");
  if (input.amountMinor <= 0) {
    throw new ValidationError("O valor do lançamento deve ser maior que zero.");
  }
  const description = input.description.trim();
  if (!description) {
    throw new ValidationError("A descrição do lançamento é obrigatória.");
  }
  validateIsoDate(input.occurredAt);

  return db.transaction(async (tx) => {
    await assertCanCreateEvent(tx, input.actorUserId, input.spaceId);
    await assertCanUseAccount(tx, input.actorUserId, input.accountId);

    const [event] = await tx
      .insert(financialEvents)
      .values({
        spaceId: input.spaceId,
        createdBy: input.actorUserId,
        categoryId: input.categoryId ?? null,
        type: input.type,
        amountMinor: input.amountMinor,
        currency: "BRL",
        description,
        occurredAt: input.occurredAt,
        source: input.source,
        status: "ACTIVE",
        externalId: input.externalId ?? null,
        fingerprint: input.fingerprint ?? null
      })
      .returning();

    if (!event) {
      throw new Error("Falha ao registrar evento financeiro.");
    }

    const signedPostingAmount =
      input.type === "EXPENSE" ||
      (input.type === "ADJUSTMENT" && input.adjustmentDirection === "OUTFLOW")
        ? -input.amountMinor
        : input.amountMinor;

    const [posting] = await tx
      .insert(accountPostings)
      .values({
        eventId: event.id,
        accountId: input.accountId,
        amountMinor: signedPostingAmount
      })
      .returning();

    const postings: AccountPosting[] = posting ? [posting] : [];
    const allocations: ExpenseAllocation[] = [];

    // RN-14: Despesa (inclusive paga por conta privada em espaço compartilhado) gera 1 única alocação no espaço destino
    if (input.type === "EXPENSE") {
      const [allocation] = await tx
        .insert(expenseAllocations)
        .values({
          eventId: event.id,
          spaceId: input.spaceId,
          amountMinor: input.amountMinor
        })
        .returning();
      if (allocation) {
        allocations.push(allocation);
      }
    }

    await recordAuditLog(tx, {
      entityType: "financial_event",
      entityId: event.id,
      action: "EVENT_CREATED",
      actorId: input.actorUserId,
      afterState: {
        id: event.id,
        spaceId: event.spaceId,
        type: event.type,
        amountMinor: event.amountMinor,
        description: event.description,
        occurredAt: event.occurredAt,
        categoryId: event.categoryId,
        source: event.source,
        accountId: input.accountId
      }
    });

    return { event, postings, allocations };
  });
}

export interface RecordTransferInput {
  actorUserId: string;
  spaceId: string;
  fromAccountId: string;
  toAccountId: string;
  amountMinor: number;
  description?: string;
  occurredAt: string;
  source: EventSource;
  externalId?: string | null;
  fingerprint?: string | null;
}

/**
 * T-12 (RF-13, RN-10, RN-11):
 * Transferência entre contas do mesmo titular: dois account_postings opostos, zero expense_allocations.
 */
export async function recordTransfer(
  db: FiniaDb,
  input: RecordTransferInput
): Promise<RecordedFinancialEventResult> {
  assertSafeIntegerAmount(input.amountMinor, "amountMinor");
  if (input.amountMinor <= 0) {
    throw new ValidationError("O valor da transferência deve ser maior que zero.");
  }
  if (input.fromAccountId === input.toAccountId) {
    throw new ValidationError("A conta de origem e a conta de destino devem ser diferentes.");
  }
  validateIsoDate(input.occurredAt);

  return db.transaction(async (tx) => {
    await assertCanCreateEvent(tx, input.actorUserId, input.spaceId);
    const fromAccount = await assertCanUseAccount(tx, input.actorUserId, input.fromAccountId);
    const toAccount = await assertCanUseAccount(tx, input.actorUserId, input.toAccountId);

    const description =
      input.description?.trim() || `Transferência: ${fromAccount.name} → ${toAccount.name}`;

    const [event] = await tx
      .insert(financialEvents)
      .values({
        spaceId: input.spaceId,
        createdBy: input.actorUserId,
        categoryId: null,
        type: "TRANSFER",
        amountMinor: input.amountMinor,
        currency: "BRL",
        description,
        occurredAt: input.occurredAt,
        source: input.source,
        status: "ACTIVE",
        externalId: input.externalId ?? null,
        fingerprint: input.fingerprint ?? null
      })
      .returning();

    if (!event) {
      throw new Error("Falha ao registrar transferência.");
    }

    const postings = await tx
      .insert(accountPostings)
      .values([
        {
          eventId: event.id,
          accountId: fromAccount.id,
          amountMinor: -input.amountMinor
        },
        {
          eventId: event.id,
          accountId: toAccount.id,
          amountMinor: input.amountMinor
        }
      ])
      .returning();

    await recordAuditLog(tx, {
      entityType: "financial_event",
      entityId: event.id,
      action: "TRANSFER_CREATED",
      actorId: input.actorUserId,
      afterState: {
        id: event.id,
        spaceId: event.spaceId,
        type: "TRANSFER",
        amountMinor: event.amountMinor,
        fromAccountId: fromAccount.id,
        toAccountId: toAccount.id,
        occurredAt: event.occurredAt
      }
    });

    return { event, postings, allocations: [] };
  });
}

export interface UpdateFinancialEventInput {
  actorUserId: string;
  eventId: string;
  amountMinor?: number;
  description?: string;
  categoryId?: string | null;
  occurredAt?: string;
  accountId?: string;
}

/**
 * T-11 (RF-07, RN-12):
 * Edição de evento financeiro preservando estado anterior e posterior em audit_logs.
 */
export async function updateFinancialEvent(
  db: FiniaDb,
  input: UpdateFinancialEventInput
): Promise<FinancialEvent> {
  if (input.amountMinor !== undefined) {
    assertSafeIntegerAmount(input.amountMinor, "amountMinor");
    if (input.amountMinor <= 0) {
      throw new ValidationError("O valor do lançamento deve ser maior que zero.");
    }
  }
  if (input.occurredAt !== undefined) {
    validateIsoDate(input.occurredAt);
  }
  if (input.description !== undefined && !input.description.trim()) {
    throw new ValidationError("A descrição do lançamento não pode ser vazia.");
  }

  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(financialEvents)
      .where(eq(financialEvents.id, input.eventId))
      .limit(1);

    if (!existing) {
      throw new NotFoundError("Lançamento não encontrado.");
    }

    await assertCanModifyEvent(tx, input.actorUserId, existing);

    if (existing.status === "CANCELLED") {
      throw new ValidationError("Não é possível editar um lançamento cancelado.");
    }

    if (input.accountId) {
      await assertCanUseAccount(tx, input.actorUserId, input.accountId);
    }

    const beforeState = {
      amountMinor: existing.amountMinor,
      description: existing.description,
      categoryId: existing.categoryId,
      occurredAt: existing.occurredAt,
      status: existing.status
    };

    const nextAmount = input.amountMinor ?? existing.amountMinor;
    const nextDescription = input.description?.trim() ?? existing.description;
    const nextCategoryId =
      input.categoryId !== undefined ? input.categoryId : existing.categoryId;
    const nextOccurredAt = input.occurredAt ?? existing.occurredAt;

    const [updated] = await tx
      .update(financialEvents)
      .set({
        amountMinor: nextAmount,
        description: nextDescription,
        categoryId: nextCategoryId,
        occurredAt: nextOccurredAt,
        updatedAt: new Date()
      })
      .where(eq(financialEvents.id, existing.id))
      .returning();

    if (!updated) {
      throw new Error("Falha ao atualizar lançamento.");
    }

    if (existing.type === "TRANSFER") {
      if (input.amountMinor !== undefined) {
        const postings = await tx
          .select()
          .from(accountPostings)
          .where(eq(accountPostings.eventId, existing.id));
        for (const p of postings) {
          const sign = p.amountMinor < 0 ? -1 : 1;
          await tx
            .update(accountPostings)
            .set({ amountMinor: sign * nextAmount })
            .where(eq(accountPostings.id, p.id));
        }
      }
    } else {
      if (input.amountMinor !== undefined || input.accountId !== undefined) {
        const [posting] = await tx
          .select()
          .from(accountPostings)
          .where(eq(accountPostings.eventId, existing.id))
          .limit(1);

        if (posting) {
          const sign = posting.amountMinor < 0 ? -1 : 1;
          await tx
            .update(accountPostings)
            .set({
              amountMinor: sign * nextAmount,
              accountId: input.accountId ?? posting.accountId
            })
            .where(eq(accountPostings.id, posting.id));
        }
      }

      if (existing.type === "EXPENSE" && input.amountMinor !== undefined) {
        await tx
          .update(expenseAllocations)
          .set({ amountMinor: nextAmount })
          .where(eq(expenseAllocations.eventId, existing.id));
      }
    }

    await recordAuditLog(tx, {
      entityType: "financial_event",
      entityId: updated.id,
      action: "EVENT_UPDATED",
      actorId: input.actorUserId,
      beforeState,
      afterState: {
        amountMinor: updated.amountMinor,
        description: updated.description,
        categoryId: updated.categoryId,
        occurredAt: updated.occurredAt,
        status: updated.status
      }
    });

    return updated;
  });
}

/**
 * T-11 (RF-07, RN-12, CT-09):
 * Soft-cancel de lançamento financeiro com preservação histórica em audit_logs.
 */
export async function cancelFinancialEvent(
  db: FiniaDb,
  input: { actorUserId: string; eventId: string; reason?: string }
): Promise<FinancialEvent> {
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(financialEvents)
      .where(eq(financialEvents.id, input.eventId))
      .limit(1);

    if (!existing) {
      throw new NotFoundError("Lançamento não encontrado.");
    }

    await assertCanModifyEvent(tx, input.actorUserId, existing);

    if (existing.status === "CANCELLED") {
      return existing;
    }

    const [cancelled] = await tx
      .update(financialEvents)
      .set({
        status: "CANCELLED",
        updatedAt: new Date()
      })
      .where(eq(financialEvents.id, existing.id))
      .returning();

    if (!cancelled) {
      throw new Error("Falha ao cancelar lançamento.");
    }

    await recordAuditLog(tx, {
      entityType: "financial_event",
      entityId: cancelled.id,
      action: "EVENT_CANCELLED",
      actorId: input.actorUserId,
      beforeState: {
        status: existing.status,
        amountMinor: existing.amountMinor,
        description: existing.description
      },
      afterState: {
        status: cancelled.status,
        reason: input.reason ?? null
      }
    });

    return cancelled;
  });
}

/**
 * Consulta segura de um lançamento específico (valida RBAC - CT-02).
 */
export async function getFinancialEventById(
  db: FiniaDb,
  input: { actorUserId: string; eventId: string }
): Promise<FinancialEvent> {
  const [event] = await db
    .select()
    .from(financialEvents)
    .where(eq(financialEvents.id, input.eventId))
    .limit(1);

  if (!event) {
    throw new NotFoundError("Lançamento não encontrado.");
  }

  await assertCanViewSpace(db, input.actorUserId, event.spaceId);
  return event;
}

/**
 * Busca lançamentos recentes ativos em um espaço para suportar edição/cancelamento por referência.
 */
export async function findRecentActiveEvents(
  db: FiniaDb,
  input: { actorUserId: string; spaceId: string; reference?: string | null; limit?: number }
): Promise<Array<FinancialEvent & { categoryName: string | null }>> {
  await assertCanViewSpace(db, input.actorUserId, input.spaceId);

  const rows = await db
    .select({
      event: financialEvents,
      categoryName: categories.name
    })
    .from(financialEvents)
    .leftJoin(categories, eq(financialEvents.categoryId, categories.id))
    .where(and(eq(financialEvents.spaceId, input.spaceId), eq(financialEvents.status, "ACTIVE")))
    .orderBy(desc(financialEvents.createdAt))
    .limit(input.limit ?? 20);

  const mapped = rows.map((r) => ({ ...r.event, categoryName: r.categoryName }));

  if (!input.reference || !input.reference.trim()) {
    return mapped;
  }

  const normRef = normalizeText(input.reference);
  const filtered = mapped.filter((e) => {
    const hay = normalizeText(`${e.description} ${e.categoryName ?? ""}`);
    return hay.includes(normRef) || normRef.includes(normalizeText(e.description));
  });

  return filtered.length > 0 ? filtered : mapped.slice(0, 5);
}
