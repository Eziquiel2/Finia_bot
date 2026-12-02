import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseConnection } from "@finia/database";
import {
  confirmImportBatch,
  decideImportRow,
  ensureUserOnboarded,
  getAccountBalance,
  getSpaceSummary,
  recordFinancialEvent,
  stageImportBatch
} from "@finia/domain";
import { parseCsvStatement, parseOfxStatement } from "@finia/integrations";
import { setupTestDb } from "../helpers/test-db.js";

const FIXTURES_DIR = path.resolve(__dirname, "../fixtures");

describe("Fase 6: Importação CSV/OFX, Staging, Deduplicação e Conciliação (T-18 a T-20)", () => {
  let conn: DatabaseConnection;

  beforeEach(async () => {
    if (conn) await conn.close();
    conn = await setupTestDb();
  });

  afterAll(async () => {
    if (conn) await conn.close();
  });

  it("T-18 / RN-17: Parsers OFX e CSV diferenciam duas compras iguais no mesmo dia e isolam linhas inválidas", () => {
    const csvDup = fs.readFileSync(
      path.join(FIXTURES_DIR, "extrato-duplicado-mesmo-dia.csv"),
      "utf8"
    );
    const parsedDup = parseCsvStatement(csvDup, "acc-1");
    expect(parsedDup.headerError).toBeNull();
    expect(parsedDup.validCount).toBe(4);
    expect(parsedDup.invalidCount).toBe(0);
    // Dois cafés/padarias de R$ 10,00 no mesmo dia recebem fingerprints distintos (RN-17)
    expect(parsedDup.rows[0]!.fingerprint).not.toBe(parsedDup.rows[1]!.fingerprint);
    expect(parsedDup.rows[2]!.amountMinor).toBe(-125050);

    const csvBad = fs.readFileSync(path.join(FIXTURES_DIR, "extrato-malformado.csv"), "utf8");
    const parsedBad = parseCsvStatement(csvBad, "acc-1");
    expect(parsedBad.validCount).toBe(2);
    expect(parsedBad.invalidCount).toBe(3);
    expect(parsedBad.rows[1]!.valid).toBe(false);
    expect(parsedBad.rows[1]!.errorReason).toMatch(/Data inválida/i);
    expect(parsedBad.rows[2]!.errorReason).toMatch(/Valor inválido/i);
    expect(parsedBad.rows[3]!.errorReason).toMatch(/Descrição ausente/i);
  });

  it("T-19 / CT-05 & RN-15: Staging não afeta saldos e reimportação de OFX marca 100% como repetidos", async () => {
    const alice = await ensureUserOnboarded(conn.db, { telegramUserId: 80001, firstName: "Alice" });
    const ofxContent = fs.readFileSync(path.join(FIXTURES_DIR, "extrato-valido.ofx"), "utf8");
    const parsed = parseOfxStatement(ofxContent, alice.defaultAccount.id);
    expect(parsed.validCount).toBe(3);

    // 1. Primeira importação em STAGING (RN-15: saldo permanece 0 até confirmação)
    const preview1 = await stageImportBatch(conn.db, {
      actorUserId: alice.user.id,
      spaceId: alice.personalSpace.id,
      accountId: alice.defaultAccount.id,
      fileName: "extrato-valido.ofx",
      format: "OFX",
      fileContent: ofxContent,
      rows: parsed.rows
    });
    expect(preview1.newRows).toHaveLength(3);
    expect(preview1.duplicateRows).toHaveLength(0);

    const balDuringStaging = await getAccountBalance(conn.db, {
      actorUserId: alice.user.id,
      accountId: alice.defaultAccount.id
    });
    expect(balDuringStaging.balanceMinor).toBe(0);

    // 2. Confirmação atômica (RN-20)
    const confirmed = await confirmImportBatch(conn.db, {
      actorUserId: alice.user.id,
      batchId: preview1.batch.id
    });
    expect(confirmed.createdCount).toBe(3);
    expect(confirmed.alreadyConfirmed).toBe(false);

    // Reenvio de confirmação do mesmo lote é idempotente (RN-18)
    const reconfirm = await confirmImportBatch(conn.db, {
      actorUserId: alice.user.id,
      batchId: preview1.batch.id
    });
    expect(reconfirm.alreadyConfirmed).toBe(true);

    // 3. CT-05: Reimportação do mesmo arquivo OFX marca 100% como DUPLICATE
    const preview2 = await stageImportBatch(conn.db, {
      actorUserId: alice.user.id,
      spaceId: alice.personalSpace.id,
      accountId: alice.defaultAccount.id,
      fileName: "extrato-valido.ofx",
      format: "OFX",
      fileContent: ofxContent,
      rows: parsed.rows
    });
    expect(preview2.newRows).toHaveLength(0);
    expect(preview2.duplicateRows).toHaveLength(3);
  });

  it("T-19 & T-20 / CT-06: Conciliação manual vs. extrato detecta candidato e vincula sem duplicar", async () => {
    const alice = await ensureUserOnboarded(conn.db, { telegramUserId: 80002, firstName: "Alice" });

    // Usuário lança "Uber 28" manualmente em 2026-03-10
    const manual = await recordFinancialEvent(conn.db, {
      actorUserId: alice.user.id,
      spaceId: alice.personalSpace.id,
      accountId: alice.defaultAccount.id,
      type: "EXPENSE",
      amountMinor: 2800,
      description: "Uber",
      occurredAt: "2026-03-10",
      source: "TELEGRAM_TEXT"
    });

    // Importa OFX que contém débito de R$ 28,00 em 2026-03-10
    const ofxContent = fs.readFileSync(path.join(FIXTURES_DIR, "extrato-valido.ofx"), "utf8");
    const parsed = parseOfxStatement(ofxContent, alice.defaultAccount.id);

    const preview = await stageImportBatch(conn.db, {
      actorUserId: alice.user.id,
      spaceId: alice.personalSpace.id,
      accountId: alice.defaultAccount.id,
      fileName: "extrato-valido.ofx",
      format: "OFX",
      fileContent: ofxContent,
      rows: parsed.rows
    });

    expect(preview.ambiguousRows).toHaveLength(1);
    expect(preview.ambiguousRows[0]!.matchedEvent.id).toBe(manual.event.id);
    expect(preview.newRows).toHaveLength(2);

    // Usuário decide vincular ao lançamento manual
    await decideImportRow(conn.db, {
      actorUserId: alice.user.id,
      rowId: preview.ambiguousRows[0]!.importRow.id,
      decision: "LINK_EXISTING"
    });

    const confirmed = await confirmImportBatch(conn.db, {
      actorUserId: alice.user.id,
      batchId: preview.batch.id
    });
    expect(confirmed.createdCount).toBe(2);
    expect(confirmed.linkedCount).toBe(1);

    // Total de despesas = R$ 28,00 (manual conciliado) + R$ 145,90 (Supermercado) = R$ 173,90 (SEM duplicação!)
    const summary = await getSpaceSummary(conn.db, {
      actorUserId: alice.user.id,
      spaceId: alice.personalSpace.id
    });
    expect(summary.totalExpenseMinor).toBe(17390);
    expect(summary.totalIncomeMinor).toBe(350000);
  });

  it("T-20 / CT-07: CSV malformado rejeita linhas inválidas na prévia e grava apenas válidas ao confirmar", async () => {
    const alice = await ensureUserOnboarded(conn.db, { telegramUserId: 80003, firstName: "Alice" });
    const csvBad = fs.readFileSync(path.join(FIXTURES_DIR, "extrato-malformado.csv"), "utf8");
    const parsed = parseCsvStatement(csvBad, alice.defaultAccount.id);

    const preview = await stageImportBatch(conn.db, {
      actorUserId: alice.user.id,
      spaceId: alice.personalSpace.id,
      accountId: alice.defaultAccount.id,
      fileName: "extrato-malformado.csv",
      format: "CSV",
      fileContent: csvBad,
      rows: parsed.rows
    });

    expect(preview.newRows).toHaveLength(2);
    expect(preview.invalidRows).toHaveLength(3);

    const confirmed = await confirmImportBatch(conn.db, {
      actorUserId: alice.user.id,
      batchId: preview.batch.id
    });
    expect(confirmed.createdCount).toBe(2);
    expect(confirmed.ignoredCount).toBe(3);

    const summary = await getSpaceSummary(conn.db, {
      actorUserId: alice.user.id,
      spaceId: alice.personalSpace.id
    });
    expect(summary.totalExpenseMinor).toBe(4590 + 3800);
  });
});
