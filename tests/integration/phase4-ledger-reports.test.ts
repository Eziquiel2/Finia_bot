import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseConnection } from "@finia/database";
import {
  acceptSpaceInvitation,
  cancelFinancialEvent,
  createAccount,
  createSharedSpace,
  createSpaceInvitation,
  ensureUserOnboarded,
  getAccountBalance,
  getFinancialEventById,
  getSpaceSummary,
  recordFinancialEvent,
  recordTransfer,
  resolveCategoryByHint,
  updateFinancialEvent
} from "@finia/domain";
import { AuthorizationError } from "@finia/shared";
import { setupTestDb } from "../helpers/test-db.js";

describe("Fase 4: Núcleo Financeiro, Auditoria, Transferências e Relatórios (T-10 a T-13)", () => {
  let conn: DatabaseConnection;

  beforeEach(async () => {
    if (conn) await conn.close();
    conn = await setupTestDb();
  });

  afterAll(async () => {
    if (conn) await conn.close();
  });

  it("T-10 / RN-14: Compra paga com conta privada no espaço compartilhado não duplica gasto pessoal", async () => {
    const alice = await ensureUserOnboarded(conn.db, { telegramUserId: 50001, firstName: "Alice" });
    const nubank = await createAccount(conn.db, {
      userId: alice.user.id,
      name: "Nubank",
      type: "CHECKING",
      initialBalanceMinor: 100000 // R$ 1.000,00
    });
    const casa = await createSharedSpace(conn.db, { userId: alice.user.id, name: "Casa" });
    const catMercado = await resolveCategoryByHint(conn.db, {
      userId: alice.user.id,
      spaceId: casa.id,
      hint: "mercado",
      type: "EXPENSE"
    });

    const recorded = await recordFinancialEvent(conn.db, {
      actorUserId: alice.user.id,
      spaceId: casa.id,
      accountId: nubank.id,
      type: "EXPENSE",
      amountMinor: 15000, // R$ 150,00
      description: "Mercado da semana",
      occurredAt: "2026-03-10",
      categoryId: catMercado?.id ?? null,
      source: "TELEGRAM_TEXT"
    });

    expect(recorded.postings).toHaveLength(1);
    expect(recorded.postings[0]?.amountMinor).toBe(-15000);
    expect(recorded.allocations).toHaveLength(1);
    expect(recorded.allocations[0]?.spaceId).toBe(casa.id);

    // Conta Nubank de Alice foi debitada para R$ 850,00
    const balance = await getAccountBalance(conn.db, {
      actorUserId: alice.user.id,
      accountId: nubank.id
    });
    expect(balance.balanceMinor).toBe(85000);
    expect(balance.isEstimated).toBe(false);

    // Espaço Casa tem R$ 150,00 de despesa; Espaço Pessoal de Alice tem R$ 0,00 (sem duplicidade!)
    const casaSummary = await getSpaceSummary(conn.db, {
      actorUserId: alice.user.id,
      spaceId: casa.id
    });
    const personalSummary = await getSpaceSummary(conn.db, {
      actorUserId: alice.user.id,
      spaceId: alice.personalSpace.id
    });
    expect(casaSummary.totalExpenseMinor).toBe(15000);
    expect(personalSummary.totalExpenseMinor).toBe(0);
  });

  it("T-11 / CT-09: Edição e cancelamento com audit_logs recalculam saldos e totais", async () => {
    const alice = await ensureUserOnboarded(conn.db, { telegramUserId: 50002, firstName: "Alice" });
    const bob = await ensureUserOnboarded(conn.db, { telegramUserId: 50003, firstName: "Bob" });
    const casa = await createSharedSpace(conn.db, { userId: alice.user.id, name: "Casa" });
    const inv = await createSpaceInvitation(conn.db, { actorUserId: alice.user.id, spaceId: casa.id });
    await acceptSpaceInvitation(conn.db, { userId: bob.user.id, token: inv.token });

    const { event } = await recordFinancialEvent(conn.db, {
      actorUserId: alice.user.id,
      spaceId: casa.id,
      accountId: alice.defaultAccount.id,
      type: "EXPENSE",
      amountMinor: 4200,
      description: "Almoço",
      occurredAt: "2026-03-11",
      source: "TELEGRAM_TEXT"
    });

    // Bob (MEMBER) não pode cancelar lançamento de Alice
    await expect(
      cancelFinancialEvent(conn.db, { actorUserId: bob.user.id, eventId: event.id })
    ).rejects.toThrow(AuthorizationError);

    // Alice edita valor de R$ 42,00 para R$ 55,00
    const updated = await updateFinancialEvent(conn.db, {
      actorUserId: alice.user.id,
      eventId: event.id,
      amountMinor: 5500,
      description: "Almoço executivo"
    });
    expect(updated.amountMinor).toBe(5500);

    let summary = await getSpaceSummary(conn.db, {
      actorUserId: alice.user.id,
      spaceId: casa.id
    });
    expect(summary.totalExpenseMinor).toBe(5500);

    // Alice cancela lançamento
    const cancelled = await cancelFinancialEvent(conn.db, {
      actorUserId: alice.user.id,
      eventId: event.id,
      reason: "Desfeito pelo usuário"
    });
    expect(cancelled.status).toBe("CANCELLED");

    summary = await getSpaceSummary(conn.db, {
      actorUserId: alice.user.id,
      spaceId: casa.id
    });
    expect(summary.totalExpenseMinor).toBe(0);

    const bal = await getAccountBalance(conn.db, {
      actorUserId: alice.user.id,
      accountId: alice.defaultAccount.id
    });
    expect(bal.balanceMinor).toBe(0);

    // Verifica trilha de auditoria (EVENT_CREATED, EVENT_UPDATED, EVENT_CANCELLED)
    const auditRes = await conn.pool.query(
      `SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at ASC`,
      [event.id]
    );
    expect(auditRes.rows.map((r: { action: string }) => r.action)).toEqual([
      "EVENT_CREATED",
      "EVENT_UPDATED",
      "EVENT_CANCELLED"
    ]);
  });

  it("T-12 / CT-08: Transferência entre contas altera saldos mas não infla despesas nem receitas", async () => {
    const alice = await ensureUserOnboarded(conn.db, { telegramUserId: 50004, firstName: "Alice" });
    const cc = await createAccount(conn.db, {
      userId: alice.user.id,
      name: "Conta Corrente",
      type: "CHECKING",
      initialBalanceMinor: 200000 // R$ 2.000,00
    });
    const poupanca = await createAccount(conn.db, {
      userId: alice.user.id,
      name: "Poupança",
      type: "SAVINGS",
      initialBalanceMinor: 50000 // R$ 500,00
    });

    await recordTransfer(conn.db, {
      actorUserId: alice.user.id,
      spaceId: alice.personalSpace.id,
      fromAccountId: cc.id,
      toAccountId: poupanca.id,
      amountMinor: 50000, // R$ 500,00
      occurredAt: "2026-03-12",
      source: "TELEGRAM_TEXT"
    });

    const balCc = await getAccountBalance(conn.db, { actorUserId: alice.user.id, accountId: cc.id });
    const balPoup = await getAccountBalance(conn.db, {
      actorUserId: alice.user.id,
      accountId: poupanca.id
    });
    expect(balCc.balanceMinor).toBe(150000);
    expect(balPoup.balanceMinor).toBe(100000);

    const summary = await getSpaceSummary(conn.db, {
      actorUserId: alice.user.id,
      spaceId: alice.personalSpace.id,
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31"
    });
    expect(summary.totalExpenseMinor).toBe(0);
    expect(summary.totalIncomeMinor).toBe(0);
  });

  it("T-13 / CT-10: Saldo sem initial_balance_minor retorna flag isEstimated e aviso explícito", async () => {
    const alice = await ensureUserOnboarded(conn.db, { telegramUserId: 50005, firstName: "Alice" });
    const bob = await ensureUserOnboarded(conn.db, { telegramUserId: 50006, firstName: "Bob" });

    const { event } = await recordFinancialEvent(conn.db, {
      actorUserId: alice.user.id,
      spaceId: alice.personalSpace.id,
      accountId: alice.defaultAccount.id,
      type: "INCOME",
      amountMinor: 200000,
      description: "Salário",
      occurredAt: "2026-03-05",
      source: "TELEGRAM_TEXT"
    });

    await recordFinancialEvent(conn.db, {
      actorUserId: alice.user.id,
      spaceId: alice.personalSpace.id,
      accountId: alice.defaultAccount.id,
      type: "EXPENSE",
      amountMinor: 4200,
      description: "Almoço",
      occurredAt: "2026-03-06",
      source: "TELEGRAM_TEXT"
    });

    // CT-02 reforço: Bob não acessa evento privado por ID
    await expect(
      getFinancialEventById(conn.db, { actorUserId: bob.user.id, eventId: event.id })
    ).rejects.toThrow(AuthorizationError);

    const bal = await getAccountBalance(conn.db, {
      actorUserId: alice.user.id,
      accountId: alice.defaultAccount.id
    });
    expect(bal.balanceMinor).toBe(195800);
    expect(bal.isEstimated).toBe(true);
    expect(bal.estimatedNotice).toMatch(/estimado/i);
  });
});
