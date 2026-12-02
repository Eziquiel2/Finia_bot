import { and, eq, gte, lt, lte } from "drizzle-orm";
import {
  accountPostings,
  expenseAllocations,
  financialEvents,
  importBatches,
  importRows,
  reconciliationMatches,
  type FinancialEvent,
  type FiniaDb,
  type ImportBatch,
  type ImportFormat,
  type ImportRow,
  type ImportRowClassification,
  type ImportRowDecision
} from "@finia/database";
import { NotFoundError, ValidationError, addDaysIso, sha256Hex } from "@finia/shared";
import { recordAuditLog } from "./audit.js";
import { resolveCategoryByHint } from "./categories.js";
import { assertCanImportStatements, assertCanUseAccount } from "./rbac.js";

export interface StageRowInput {
  rowIndex: number;
  externalId: string | null;
  fingerprint: string;
  rawDate: string | null;
  amountMinor: number | null; // negativo = despesa, positivo = receita
  rawDescription: string;
  valid: boolean;
  errorReason: string | null;
}

export interface StageImportBatchInput {
  actorUserId: string;
  spaceId: string;
  accountId: string;
  fileName: string;
  format: ImportFormat;
  fileContent: string;
  rows: StageRowInput[];
}

export interface AmbiguousCandidateInfo {
  importRow: ImportRow;
  matchedEvent: FinancialEvent;
}

export interface ImportBatchPreview {
  batch: ImportBatch;
  rows: ImportRow[];
  newRows: ImportRow[];
  duplicateRows: ImportRow[];
  ambiguousRows: AmbiguousCandidateInfo[];
  invalidRows: ImportRow[];
  newTotalMinor: number;
}

/**
 * T-19 (RF-08, RF-09, RN-15, RN-16, RN-19, CT-05, CT-06, CT-07):
 * Salva lote em status STAGING (sem afetar saldos ou relatórios) e classifica cada linha:
 * - INVALID: falha de parsing/validação
 * - DUPLICATE: FITID ou fingerprint já presente em evento ativo da mesma conta
 * - AMBIGUOUS: lançamento manual (TELEGRAM_TEXT) não conciliado na mesma conta/espaço com mesmo valor e data ±2 dias
 * - NEW: demais linhas válidas
 */
export async function stageImportBatch(
  db: FiniaDb,
  input: StageImportBatchInput
): Promise<ImportBatchPreview> {
  await assertCanImportStatements(db, input.actorUserId, input.spaceId);
  await assertCanUseAccount(db, input.actorUserId, input.accountId);

  const fileHash = sha256Hex(input.fileContent);

  // Carrega chaves existentes na conta para deduplicação exata (Regra 1)
  const existingEventsForAccount = await db
    .select({
      event: financialEvents
    })
    .from(financialEvents)
    .innerJoin(accountPostings, eq(accountPostings.eventId, financialEvents.id))
    .where(
      and(
        eq(accountPostings.accountId, input.accountId),
        eq(financialEvents.status, "ACTIVE")
      )
    );

  const existingExternalIds = new Set<string>();
  const existingFingerprints = new Set<string>();
  for (const row of existingEventsForAccount) {
    if (row.event.externalId) existingExternalIds.add(row.event.externalId);
    if (row.event.fingerprint) existingFingerprints.add(row.event.fingerprint);
  }

  // Carrega eventos já conciliados para não sugerir o mesmo lançamento manual duas vezes
  const reconciledRows = await db
    .select({ eventId: reconciliationMatches.eventId })
    .from(reconciliationMatches);
  const alreadyReconciledEventIds = new Set<string>(reconciledRows.map((r) => r.eventId));

  // Lançamentos manuais candidatos na mesma conta e espaço (Regra 2 - RN-19)
  const manualCandidates = existingEventsForAccount
    .map((r) => r.event)
    .filter(
      (ev) =>
        ev.spaceId === input.spaceId &&
        ev.source === "TELEGRAM_TEXT" &&
        (ev.type === "EXPENSE" || ev.type === "INCOME") &&
        !alreadyReconciledEventIds.has(ev.id)
    );

  const claimedCandidateIds = new Set<string>();
  const seenExternalIdsInBatch = new Set<string>();
  const seenFingerprintsInBatch = new Set<string>();

  const batchAndRows = await db.transaction(async (tx) => {
    const [batch] = await tx
      .insert(importBatches)
      .values({
        spaceId: input.spaceId,
        accountId: input.accountId,
        uploadedBy: input.actorUserId,
        fileName: input.fileName.slice(0, 255),
        fileHash,
        format: input.format,
        status: "STAGING"
      })
      .returning();

    if (!batch) {
      throw new Error("Falha ao criar lote de importação em staging.");
    }

    const insertedRows: ImportRow[] = [];

    for (const row of input.rows) {
      let classification: ImportRowClassification;
      let userDecision: ImportRowDecision;
      let matchedEventId: string | null = null;

      if (!row.valid || row.rawDate === null || row.amountMinor === null) {
        classification = "INVALID";
        userDecision = "IGNORE";
      } else {
        const isExactDuplicate =
          (row.externalId !== null &&
            (existingExternalIds.has(row.externalId) || seenExternalIdsInBatch.has(row.externalId))) ||
          existingFingerprints.has(row.fingerprint) ||
          seenFingerprintsInBatch.has(row.fingerprint);

        if (isExactDuplicate) {
          classification = "DUPLICATE";
          userDecision = "IGNORE";
        } else {
          // Regra 2 (RN-19 / CT-06): busca lançamento manual com mesmo amount_minor absoluto e data ±2 dias
          const expectedType = row.amountMinor < 0 ? "EXPENSE" : "INCOME";
          const absAmount = Math.abs(row.amountMinor);
          const minDate = addDaysIso(row.rawDate, -2);
          const maxDate = addDaysIso(row.rawDate, 2);

          const candidate = manualCandidates.find(
            (ev) =>
              !claimedCandidateIds.has(ev.id) &&
              ev.type === expectedType &&
              ev.amountMinor === absAmount &&
              ev.occurredAt >= minDate &&
              ev.occurredAt <= maxDate
          );

          if (candidate) {
            claimedCandidateIds.add(candidate.id);
            classification = "AMBIGUOUS";
            userDecision = "PENDING";
            matchedEventId = candidate.id;
          } else {
            classification = "NEW";
            userDecision = "APPROVE";
          }
        }

        if (row.externalId) seenExternalIdsInBatch.add(row.externalId);
        seenFingerprintsInBatch.add(row.fingerprint);
      }

      const [savedRow] = await tx
        .insert(importRows)
        .values({
          batchId: batch.id,
          rowIndex: row.rowIndex,
          externalId: row.externalId,
          fingerprint: row.fingerprint,
          rawDate: row.rawDate,
          amountMinor: row.amountMinor,
          rawDescription: row.rawDescription,
          errorReason: row.errorReason,
          classification,
          userDecision,
          matchedEventId
        })
        .returning();

      if (savedRow) {
        insertedRows.push(savedRow);
      }
    }

    await recordAuditLog(tx, {
      entityType: "import_batch",
      entityId: batch.id,
      action: "IMPORT_BATCH_STAGED",
      actorId: input.actorUserId,
      afterState: {
        fileName: batch.fileName,
        format: batch.format,
        totalRows: insertedRows.length
      }
    });

    return { batch, insertedRows };
  });

  return buildPreviewFromRows(db, batchAndRows.batch, batchAndRows.insertedRows);
}

export async function getImportBatchPreview(
  db: FiniaDb,
  input: { actorUserId: string; batchId: string }
): Promise<ImportBatchPreview> {
  const [batch] = await db
    .select()
    .from(importBatches)
    .where(eq(importBatches.id, input.batchId))
    .limit(1);

  if (!batch) {
    throw new NotFoundError("Lote de importação não encontrado.");
  }

  await assertCanImportStatements(db, input.actorUserId, batch.spaceId);

  const rows = await db
    .select()
    .from(importRows)
    .where(eq(importRows.batchId, batch.id));

  return buildPreviewFromRows(db, batch, rows);
}

async function buildPreviewFromRows(
  db: FiniaDb,
  batch: ImportBatch,
  rows: ImportRow[]
): Promise<ImportBatchPreview> {
  const sortedRows = [...rows].sort((a, b) => a.rowIndex - b.rowIndex);
  const newRows = sortedRows.filter((r) => r.classification === "NEW");
  const duplicateRows = sortedRows.filter((r) => r.classification === "DUPLICATE");
  const invalidRows = sortedRows.filter((r) => r.classification === "INVALID");
  const rawAmbiguous = sortedRows.filter((r) => r.classification === "AMBIGUOUS");

  const ambiguousRows: AmbiguousCandidateInfo[] = [];
  for (const r of rawAmbiguous) {
    if (!r.matchedEventId) continue;
    const [matchedEvent] = await db
      .select()
      .from(financialEvents)
      .where(eq(financialEvents.id, r.matchedEventId))
      .limit(1);
    if (matchedEvent) {
      ambiguousRows.push({ importRow: r, matchedEvent });
    }
  }

  const newTotalMinor = newRows.reduce((acc, r) => acc + (r.amountMinor ?? 0), 0);

  return {
    batch,
    rows: sortedRows,
    newRows,
    duplicateRows,
    ambiguousRows,
    invalidRows,
    newTotalMinor
  };
}

export async function decideImportRow(
  db: FiniaDb,
  input: {
    actorUserId: string;
    rowId: string;
    decision: "APPROVE" | "IGNORE" | "LINK_EXISTING";
  }
): Promise<ImportRow> {
  const [row] = await db
    .select()
    .from(importRows)
    .where(eq(importRows.id, input.rowId))
    .limit(1);

  if (!row) {
    throw new NotFoundError("Linha de importação não encontrada.");
  }

  const [batch] = await db
    .select()
    .from(importBatches)
    .where(eq(importBatches.id, row.batchId))
    .limit(1);

  if (!batch) {
    throw new NotFoundError("Lote de importação não encontrado.");
  }

  await assertCanImportStatements(db, input.actorUserId, batch.spaceId);

  if (batch.status !== "STAGING") {
    throw new ValidationError("Este lote já foi finalizado e não pode mais ser alterado.");
  }

  if (input.decision === "LINK_EXISTING" && !row.matchedEventId) {
    throw new ValidationError("Esta linha não possui lançamento manual candidato para vínculo.");
  }

  const [updated] = await db
    .update(importRows)
    .set({ userDecision: input.decision })
    .where(eq(importRows.id, row.id))
    .returning();

  if (!updated) {
    throw new Error("Falha ao salvar decisão da linha de importação.");
  }
  return updated;
}

export interface ConfirmImportBatchResult {
  batch: ImportBatch;
  alreadyConfirmed: boolean;
  createdCount: number;
  linkedCount: number;
  ignoredCount: number;
}

/**
 * T-20 (RN-18, RN-20):
 * Efetivação atômica de lote de importação em transação SQL única.
 * Reenviar confirmação de lote já confirmado é idempotente (não gera duplicatas).
 */
export async function confirmImportBatch(
  db: FiniaDb,
  input: { actorUserId: string; batchId: string }
): Promise<ConfirmImportBatchResult> {
  const [batch] = await db
    .select()
    .from(importBatches)
    .where(eq(importBatches.id, input.batchId))
    .limit(1);

  if (!batch) {
    throw new NotFoundError("Lote de importação não encontrado.");
  }

  await assertCanImportStatements(db, input.actorUserId, batch.spaceId);
  await assertCanUseAccount(db, input.actorUserId, batch.accountId);

  // RN-18: Idempotência caso lote já tenha sido confirmado
  if (batch.status === "CONFIRMED") {
    return {
      batch,
      alreadyConfirmed: true,
      createdCount: 0,
      linkedCount: 0,
      ignoredCount: 0
    };
  }

  if (batch.status === "CANCELLED") {
    throw new ValidationError("Este lote foi cancelado e não pode ser confirmado.");
  }

  const rows = await db
    .select()
    .from(importRows)
    .where(eq(importRows.batchId, batch.id));

  // Pré-resolve categorias fora da transação (somente leitura)
  const resolvedCategoryMap = new Map<string, string | null>();
  for (const row of rows) {
    if (row.userDecision === "APPROVE" && row.amountMinor !== null) {
      const catType = row.amountMinor < 0 ? "EXPENSE" : "INCOME";
      const cat = await resolveCategoryByHint(db, {
        userId: input.actorUserId,
        spaceId: batch.spaceId,
        description: row.rawDescription,
        type: catType
      });
      resolvedCategoryMap.set(row.id, cat?.id ?? null);
    }
  }

  return db.transaction(async (tx) => {
    // Revalida status com trava implícita via update condicional atômico
    const [confirmedBatch] = await tx
      .update(importBatches)
      .set({
        status: "CONFIRMED",
        confirmedAt: new Date()
      })
      .where(and(eq(importBatches.id, batch.id), eq(importBatches.status, "STAGING")))
      .returning();

    if (!confirmedBatch) {
      const [current] = await tx
        .select()
        .from(importBatches)
        .where(eq(importBatches.id, batch.id))
        .limit(1);
      return {
        batch: current ?? batch,
        alreadyConfirmed: true,
        createdCount: 0,
        linkedCount: 0,
        ignoredCount: 0
      };
    }

    let createdCount = 0;
    let linkedCount = 0;
    let ignoredCount = 0;

    const eventSource = batch.format === "OFX" ? "OFX_IMPORT" : "CSV_IMPORT";

    for (const row of rows) {
      if (row.userDecision === "APPROVE" && row.rawDate && row.amountMinor !== null) {
        const isExpense = row.amountMinor < 0;
        const absAmount = Math.abs(row.amountMinor);

        const [ev] = await tx
          .insert(financialEvents)
          .values({
            spaceId: batch.spaceId,
            createdBy: input.actorUserId,
            categoryId: resolvedCategoryMap.get(row.id) ?? null,
            type: isExpense ? "EXPENSE" : "INCOME",
            amountMinor: absAmount,
            currency: "BRL",
            description: row.rawDescription,
            occurredAt: row.rawDate,
            source: eventSource,
            status: "ACTIVE",
            externalId: row.externalId,
            fingerprint: row.fingerprint
          })
          .returning();

        if (!ev) {
          throw new Error("Falha ao efetivar linha de importação.");
        }

        await tx.insert(accountPostings).values({
          eventId: ev.id,
          accountId: batch.accountId,
          amountMinor: row.amountMinor
        });

        if (isExpense) {
          await tx.insert(expenseAllocations).values({
            eventId: ev.id,
            spaceId: batch.spaceId,
            amountMinor: absAmount
          });
        }

        if (row.externalId) {
          await tx.insert(reconciliationMatches).values({
            eventId: ev.id,
            importRowId: row.id,
            matchType: "EXACT_EXTERNAL_ID"
          });
        }

        createdCount += 1;
      } else if (row.userDecision === "LINK_EXISTING" && row.matchedEventId) {
        await tx.insert(reconciliationMatches).values({
          eventId: row.matchedEventId,
          importRowId: row.id,
          matchType: "USER_CONFIRMED_MANUAL"
        });

        // Grava externalId/fingerprint no evento manual conciliado para impedir duplicação em reimportações futuras
        await tx
          .update(financialEvents)
          .set({
            externalId: row.externalId ?? undefined,
            fingerprint: row.fingerprint,
            updatedAt: new Date()
          })
          .where(eq(financialEvents.id, row.matchedEventId));

        linkedCount += 1;
      } else {
        ignoredCount += 1;
      }
    }

    await recordAuditLog(tx, {
      entityType: "import_batch",
      entityId: confirmedBatch.id,
      action: "IMPORT_BATCH_CONFIRMED",
      actorId: input.actorUserId,
      beforeState: { status: "STAGING" },
      afterState: {
        status: "CONFIRMED",
        createdCount,
        linkedCount,
        ignoredCount
      }
    });

    return {
      batch: confirmedBatch,
      alreadyConfirmed: false,
      createdCount,
      linkedCount,
      ignoredCount
    };
  });
}

export async function cancelImportBatch(
  db: FiniaDb,
  input: { actorUserId: string; batchId: string }
): Promise<ImportBatch> {
  const [batch] = await db
    .select()
    .from(importBatches)
    .where(eq(importBatches.id, input.batchId))
    .limit(1);

  if (!batch) {
    throw new NotFoundError("Lote de importação não encontrado.");
  }

  await assertCanImportStatements(db, input.actorUserId, batch.spaceId);

  if (batch.status === "CONFIRMED") {
    throw new ValidationError("Não é possível cancelar um lote já confirmado.");
  }

  return db.transaction(async (tx) => {
    const [cancelled] = await tx
      .update(importBatches)
      .set({ status: "CANCELLED" })
      .where(eq(importBatches.id, batch.id))
      .returning();

    if (!cancelled) {
      throw new Error("Falha ao cancelar lote de importação.");
    }

    await recordAuditLog(tx, {
      entityType: "import_batch",
      entityId: cancelled.id,
      action: "IMPORT_BATCH_CANCELLED",
      actorId: input.actorUserId,
      beforeState: { status: batch.status },
      afterState: { status: "CANCELLED" }
    });

    return cancelled;
  });
}

/**
 * Worker (design.md 1.1): limpa lotes de staging expirados sem afetar lançamentos confirmados.
 */
export async function cleanupExpiredStagingBatches(
  db: FiniaDb,
  maxAgeHours = 24
): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeHours * 60 * 60 * 1000);
  const updated = await db
    .update(importBatches)
    .set({ status: "CANCELLED" })
    .where(and(eq(importBatches.status, "STAGING"), lt(importBatches.createdAt, cutoff)))
    .returning({ id: importBatches.id });

  return updated.length;
}
