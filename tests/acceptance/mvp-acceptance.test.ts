import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseConnection } from "@finia/database";
import { RuleBasedSemanticExtractor } from "@finia/ai";
import {
  SessionStore,
  createDocumentImportHandler,
  createFiniaBot,
  createP1CommandsHandler
} from "@finia/api";
import {
  createAccount,
  createSharedSpace,
  ensureUserOnboarded,
  getAccountBalance,
  getFinancialEventById,
  getSpaceSummary,
  recordFinancialEvent
} from "@finia/domain";
import { AuthorizationError } from "@finia/shared";
import { runWorkerMaintenanceCycle } from "@finia/worker";
import { setupTestDb } from "../helpers/test-db.js";

const FIXTURES_DIR = path.resolve(__dirname, "../fixtures");

interface OutgoingCall {
  method: string;
  payload: Record<string, unknown>;
}

function createFullBotHarness(
  db: DatabaseConnection["db"],
  mockFiles: Map<string, string> = new Map()
) {
  const extractor = new RuleBasedSemanticExtractor();
  const sessions = new SessionStore();
  const documentImport = createDocumentImportHandler({
    db,
    sessions,
    downloadFile: async (_ctx, fileId) => {
      const content = mockFiles.get(fileId);
      if (content === undefined) throw new Error(`Fixture fileId não encontrado: ${fileId}`);
      return content;
    }
  });
  const p1Commands = createP1CommandsHandler(db);

  const { bot } = createFiniaBot({
    token: "123456:ACCEPTANCE_TOKEN",
    db,
    extractor,
    sessions,
    documentImport,
    p1Commands
  });

  bot.botInfo = {
    id: 888888,
    is_bot: true,
    first_name: "FINIA",
    username: "finia_mvp_bot",
    can_join_groups: false,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false
  };

  const calls: OutgoingCall[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: true } as never;
  });

  let nextUpdateId = 90000;
  let nextMessageId = 1;

  async function sendText(
    userId: number,
    text: string,
    opts: { updateId?: number; firstName?: string } = {}
  ) {
    const updateId = opts.updateId ?? nextUpdateId++;
    const entities = text.startsWith("/")
      ? [{ offset: 0, length: text.split(/\s+/)[0]!.length, type: "bot_command" as const }]
      : undefined;

    await bot.handleUpdate({
      update_id: updateId,
      message: {
        message_id: nextMessageId++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: "private", first_name: opts.firstName ?? "Usuário" },
        from: { id: userId, is_bot: false, first_name: opts.firstName ?? "Usuário" },
        text,
        entities
      }
    });
  }

  async function sendDocument(
    userId: number,
    params: { fileId: string; fileName: string; content: string; mimeType?: string }
  ) {
    mockFiles.set(params.fileId, params.content);
    const updateId = nextUpdateId++;
    await bot.handleUpdate({
      update_id: updateId,
      message: {
        message_id: nextMessageId++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: "private", first_name: "Usuário" },
        from: { id: userId, is_bot: false, first_name: "Usuário" },
        document: {
          file_id: params.fileId,
          file_unique_id: `uniq_${params.fileId}`,
          file_name: params.fileName,
          mime_type: params.mimeType ?? "text/plain",
          file_size: Buffer.byteLength(params.content, "utf8")
        }
      }
    });
  }

  async function clickButton(userId: number, data: string) {
    const updateId = nextUpdateId++;
    await bot.handleUpdate({
      update_id: updateId,
      callback_query: {
        id: `cb_${updateId}`,
        from: { id: userId, is_bot: false, first_name: "Usuário" },
        chat_instance: `chat_${userId}`,
        data,
        message: {
          message_id: nextMessageId++,
          date: Math.floor(Date.now() / 1000),
          chat: { id: userId, type: "private", first_name: "Usuário" },
          text: "Mensagem anterior"
        }
      }
    });
  }

  return { bot, sessions, calls, sendText, sendDocument, clickButton };
}

describe("T-22: Matriz Completa de Casos de Teste de Aceitação (CT-01 a CT-10) + P1 (RF-11, RF-12)", () => {
  let conn: DatabaseConnection;

  beforeEach(async () => {
    if (conn) await conn.close();
    conn = await setupTestDb();
  });

  afterAll(async () => {
    if (conn) await conn.close();
  });

  it("CT-01: Idempotência de Webhook/Polling — mesmo update_id entregue duas vezes persiste apenas 1 evento", async () => {
    const harness = createFullBotHarness(conn.db);
    await harness.sendText(1001, "Gastei 42 no almoço", { updateId: 424242, firstName: "Ana" });
    const responsesAfterFirst = harness.calls.length;

    // Segunda entrega com exatamente o mesmo update_id
    await harness.sendText(1001, "Gastei 42 no almoço", { updateId: 424242, firstName: "Ana" });
    expect(harness.calls.length).toBe(responsesAfterFirst);

    const res = await conn.pool.query("SELECT count(*)::int AS total FROM financial_events");
    expect(res.rows[0]?.total).toBe(1);
  });

  it("CT-02: Isolamento de Espaço Privado — Usuário B bloqueado ao consultar espaço ou ID de lançamento de A", async () => {
    const userA = await ensureUserOnboarded(conn.db, { telegramUserId: 1002, firstName: "Alice" });
    const userB = await ensureUserOnboarded(conn.db, { telegramUserId: 1003, firstName: "Bob" });

    const { event } = await recordFinancialEvent(conn.db, {
      actorUserId: userA.user.id,
      spaceId: userA.personalSpace.id,
      accountId: userA.defaultAccount.id,
      type: "EXPENSE",
      amountMinor: 9900,
      description: "Segredo privado de Alice",
      occurredAt: "2026-03-10",
      source: "TELEGRAM_TEXT"
    });

    await expect(
      getSpaceSummary(conn.db, { actorUserId: userB.user.id, spaceId: userA.personalSpace.id })
    ).rejects.toThrow(AuthorizationError);

    await expect(
      getFinancialEventById(conn.db, { actorUserId: userB.user.id, eventId: event.id })
    ).rejects.toThrow(AuthorizationError);
  });

  it("CT-03: Registro Natural Simples — 'Gastei 42 no almoço' extrai 4200 centavos, Alimentação e oferece Desfazer", async () => {
    const harness = createFullBotHarness(conn.db);
    await harness.sendText(1004, "Gastei 42 no almoço", { firstName: "Carlos" });

    const lastReply = harness.calls.at(-1)!;
    const text = String(lastReply.payload.text);
    expect(text).toContain("R$ 42,00");
    expect(text).toContain("Alimentação");

    const kb = lastReply.payload.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    expect(kb.inline_keyboard[0]!.some((b) => b.text.includes("Desfazer"))).toBe(true);

    const evRow = await conn.pool.query(
      "SELECT amount_minor, type, status FROM financial_events LIMIT 1"
    );
    expect(Number(evRow.rows[0].amount_minor)).toBe(4200);
    expect(evRow.rows[0].type).toBe("EXPENSE");
    expect(evRow.rows[0].status).toBe("ACTIVE");
  });

  it("CT-04: Tratamento de Ambiguidade — 'Gastei 40' sem descrição e dois espaços compatíveis não gravam antes de esclarecer", async () => {
    const harness = createFullBotHarness(conn.db);

    // Parte A: Descrição ausente
    await harness.sendText(1005, "Gastei 40", { firstName: "Duda" });
    expect(String(harness.calls.at(-1)?.payload.text)).toMatch(/faltou informar/i);

    const countBeforeClarification = await conn.pool.query(
      "SELECT count(*)::int AS total FROM financial_events"
    );
    expect(countBeforeClarification.rows[0]?.total).toBe(0);

    // Parte B: Dois espaços compatíveis
    const onboarded = await ensureUserOnboarded(conn.db, { telegramUserId: 1005 });
    const casaA = await createSharedSpace(conn.db, { userId: onboarded.user.id, name: "Casa Praia" });
    await createSharedSpace(conn.db, { userId: onboarded.user.id, name: "Casa SP" });
    harness.sessions.setPendingFlow(1005, null);

    await harness.sendText(1005, "Gastei 65 no mercado da casa");
    expect(String(harness.calls.at(-1)?.payload.text)).toMatch(/Em qual espaço/i);

    const countStillZero = await conn.pool.query(
      "SELECT count(*)::int AS total FROM financial_events"
    );
    expect(countStillZero.rows[0]?.total).toBe(0);

    await harness.clickButton(1005, `draft:space:${casaA.id}`);
    const countAfterChoice = await conn.pool.query(
      "SELECT count(*)::int AS total FROM financial_events"
    );
    expect(countAfterChoice.rows[0]?.total).toBe(1);
  });

  it("CT-05: Reimportação de Arquivo OFX — 100% marcados como repetidos na prévia sem duplicar", async () => {
    const harness = createFullBotHarness(conn.db);
    const ofxContent = fs.readFileSync(path.join(FIXTURES_DIR, "extrato-valido.ofx"), "utf8");

    // 1ª importação via documento Telegram
    await harness.sendDocument(1006, {
      fileId: "ofx_1",
      fileName: "extrato.ofx",
      content: ofxContent,
      mimeType: "application/x-ofx"
    });
    const firstPreview = harness.calls.at(-1)!;
    expect(String(firstPreview.payload.text)).toContain("*Novos:* 3 lançamentos");

    const confirmCb = (
      firstPreview.payload.reply_markup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data;
    await harness.clickButton(1006, confirmCb);

    // 2ª importação do mesmo arquivo OFX
    await harness.sendDocument(1006, {
      fileId: "ofx_2",
      fileName: "extrato.ofx",
      content: ofxContent,
      mimeType: "application/x-ofx"
    });
    const secondPreviewText = String(harness.calls.at(-1)?.payload.text);
    expect(secondPreviewText).toContain("*Novos:* 0 lançamentos");
    expect(secondPreviewText).toContain("*Repetidos (ignorados):* 3 lançamentos");
  });

  it("CT-06: Conciliação Manual vs. Extrato — 'Uber 28' manual + débito R$ 28,00 no OFX sugere conciliação e vincula sem duplicar", async () => {
    const harness = createFullBotHarness(conn.db);
    const user = await ensureUserOnboarded(conn.db, { telegramUserId: 1007, firstName: "Eva" });
    await recordFinancialEvent(conn.db, {
      actorUserId: user.user.id,
      spaceId: user.personalSpace.id,
      accountId: user.defaultAccount.id,
      type: "EXPENSE",
      amountMinor: 2800,
      description: "Uber",
      occurredAt: "2026-03-10",
      source: "TELEGRAM_TEXT"
    });

    const ofxContent = fs.readFileSync(path.join(FIXTURES_DIR, "extrato-valido.ofx"), "utf8");
    await harness.sendDocument(1007, {
      fileId: "ofx_concil",
      fileName: "extrato.ofx",
      content: ofxContent
    });

    const previewCall = harness.calls.at(-1)!;
    expect(String(previewCall.payload.text)).toContain("*Possíveis conciliações:* 1 lançamentos");

    const reviewCb = (
      previewCall.payload.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      }
    ).inline_keyboard[0]!.find((b) => b.callback_data.startsWith("imp:review:"))!.callback_data;

    await harness.clickButton(1007, reviewCb);
    const reviewMsg = harness.calls.at(-1)!;
    const linkCb = (
      reviewMsg.payload.reply_markup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data;
    expect(linkCb).toMatch(/:LINK_EXISTING$/);

    await harness.clickButton(1007, linkCb);
    const updatedPreview = harness.calls.at(-1)!;
    const confirmCb = (
      updatedPreview.payload.reply_markup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data;
    await harness.clickButton(1007, confirmCb);

    const summary = await getSpaceSummary(conn.db, {
      actorUserId: user.user.id,
      spaceId: user.personalSpace.id
    });
    // R$ 28,00 (manual conciliado) + R$ 145,90 (Supermercado) = R$ 173,90
    expect(summary.totalExpenseMinor).toBe(17390);
  });

  it("CT-07: Validação de Arquivo Malformado — rejeita linhas inválidas com relatório claro e preserva integridade do banco", async () => {
    const harness = createFullBotHarness(conn.db);

    // 1. CSV sem colunas obrigatórias
    await harness.sendDocument(1008, {
      fileId: "csv_no_headers",
      fileName: "quebrado.csv",
      content: "ColunaA;ColunaB\n1;2\n"
    });
    expect(String(harness.calls.at(-1)?.payload.text)).toMatch(/Colunas obrigatórias ausentes/i);

    // 2. CSV com algumas linhas inválidas e algumas válidas
    const malformedCsv = fs.readFileSync(
      path.join(FIXTURES_DIR, "extrato-malformado.csv"),
      "utf8"
    );
    await harness.sendDocument(1008, {
      fileId: "csv_partial",
      fileName: "extrato-malformado.csv",
      content: malformedCsv
    });

    const previewText = String(harness.calls.at(-1)?.payload.text);
    expect(previewText).toContain("*Novos:* 2 lançamentos");
    expect(previewText).toContain("*Inválidos:* 3 linhas com erro");
    expect(previewText).toMatch(/Erros detectados/i);

    // Enquanto em staging, banco financeiro permanece intocado
    const activeEvents = await conn.pool.query(
      "SELECT count(*)::int AS total FROM financial_events"
    );
    expect(activeEvents.rows[0]?.total).toBe(0);
  });

  it("CT-08: Transferência entre Contas — R$ 500,00 altera saldos das contas sem alterar despesas/receitas do mês", async () => {
    const harness = createFullBotHarness(conn.db);
    const user = await ensureUserOnboarded(conn.db, { telegramUserId: 1009, firstName: "Fabio" });
    const cc = await createAccount(conn.db, {
      userId: user.user.id,
      name: "Conta Corrente",
      type: "CHECKING",
      initialBalanceMinor: 100000
    });
    const poup = await createAccount(conn.db, {
      userId: user.user.id,
      name: "Poupança",
      type: "SAVINGS",
      initialBalanceMinor: 20000
    });

    await harness.sendText(1009, "Transferi 500 da Conta Corrente para Poupança");
    expect(String(harness.calls.at(-1)?.payload.text)).toMatch(/Transferência registrada/i);

    const balCc = await getAccountBalance(conn.db, { actorUserId: user.user.id, accountId: cc.id });
    const balPoup = await getAccountBalance(conn.db, {
      actorUserId: user.user.id,
      accountId: poup.id
    });
    expect(balCc.balanceMinor).toBe(50000);
    expect(balPoup.balanceMinor).toBe(70000);

    const summary = await getSpaceSummary(conn.db, {
      actorUserId: user.user.id,
      spaceId: user.personalSpace.id
    });
    expect(summary.totalExpenseMinor).toBe(0);
    expect(summary.totalIncomeMinor).toBe(0);
  });

  it("CT-09: Cancelamento com Auditoria — botão Desfazer muda status para CANCELLED, recalcula totais e grava audit_logs", async () => {
    const harness = createFullBotHarness(conn.db);
    await harness.sendText(1010, "Gastei 85 no mercado", { firstName: "Gabi" });

    const createdCall = harness.calls.at(-1)!;
    const undoCb = (
      createdCall.payload.reply_markup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![1]!.callback_data;
    const eventId = undoCb.slice("undo:".length);

    await harness.clickButton(1010, undoCb);
    expect(String(harness.calls.at(-1)?.payload.text)).toMatch(/cancelado/i);

    const evRes = await conn.pool.query("SELECT status FROM financial_events WHERE id = $1", [
      eventId
    ]);
    expect(evRes.rows[0]?.status).toBe("CANCELLED");

    const auditRes = await conn.pool.query(
      "SELECT action FROM audit_logs WHERE entity_id = $1 AND action = 'EVENT_CANCELLED'",
      [eventId]
    );
    expect(auditRes.rows).toHaveLength(1);
  });

  it("CT-10: Consulta de Saldo Incompleto — 'Qual meu saldo atual?' sinaliza explicitamente que saldo é estimado", async () => {
    const harness = createFullBotHarness(conn.db);
    await harness.sendText(1011, "Recebi 1000 de salário", { firstName: "Hugo" });
    await harness.sendText(1011, "Gastei 150 no mercado");
    await harness.sendText(1011, "Qual meu saldo atual?");

    const replyText = String(harness.calls.at(-1)?.payload.text);
    expect(replyText).toContain("R$ 850,00");
    expect(replyText).toMatch(/saldo estimado/i);
  });

  it("T-21 (P1 — RF-11 & RF-12) e Worker: Alertas de orçamento 80%/100%, /exportar CSV e ciclo do Worker", async () => {
    const harness = createFullBotHarness(conn.db);

    // Define orçamento mensal de R$ 100,00 para Alimentação
    await harness.sendText(1012, "/orcamento Alimentação 100", { firstName: "Iris" });
    expect(String(harness.calls.at(-1)?.payload.text)).toMatch(/R\$ 100,00/);

    // Gasta R$ 85,00 (85% -> dispara alerta 80%+)
    await harness.sendText(1012, "Gastei 85 no almoço");
    expect(String(harness.calls.at(-1)?.payload.text)).toMatch(/Alerta de Orçamento \(80%\+\)/i);

    // Gasta mais R$ 25,00 (110% -> dispara alerta 100%+)
    await harness.sendText(1012, "Gastei 25 no lanche");
    expect(String(harness.calls.at(-1)?.payload.text)).toMatch(/Alerta de Orçamento \(100%\+\)/i);

    // Exporta lançamentos em CSV via /exportar
    await harness.sendText(1012, "/exportar");
    const docCall = harness.calls.at(-1)!;
    expect(docCall.method).toBe("sendDocument");
    expect(String(docCall.payload.caption)).toMatch(/Exportação CSV/i);

    // Worker executa ciclo de manutenção sem erros
    const cycle = await runWorkerMaintenanceCycle(conn.db);
    expect(cycle.expiredBatchesCancelled).toBe(0);
  });
});
