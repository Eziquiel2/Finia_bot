import { Bot, type Context, InlineKeyboard } from "grammy";
import type { FiniaDb } from "@finia/database";
import {
  acceptSpaceInvitation,
  cancelFinancialEvent,
  createAccount,
  createSharedSpace,
  createSpaceInvitation,
  ensureUserOnboarded,
  getSpaceSummary,
  listUserAccountBalances,
  listUserSpaces,
  updateFinancialEvent,
  type OnboardedUserResult
} from "@finia/domain";
import type { SemanticExtractor } from "@finia/ai";
import {
  DomainError,
  formatBrl,
  formatIsoDateToBr,
  getMonthBoundsIso,
  logger as defaultLogger,
  parseMoneyToMinor,
  withCorrelation
} from "@finia/shared";
import { claimTelegramUpdate } from "./idempotency.js";
import {
  finalizeOrAskDraft,
  handleNaturalLanguageMessage,
  handlePendingDraftTextInput,
  type BudgetAlertHook
} from "./orchestrator.js";
import { SessionStore } from "./session.js";

export interface FiniaContextFlavor {
  finia: {
    onboarded: OnboardedUserResult;
    log: ReturnType<typeof withCorrelation>;
  };
}

export type FiniaBotContext = Context & FiniaContextFlavor;

export interface DocumentImportHandler {
  handleDocument(ctx: FiniaBotContext): Promise<void>;
  handleImportCallback(ctx: FiniaBotContext, data: string): Promise<boolean>;
}

export interface P1CommandsHandler {
  register(bot: Bot<FiniaBotContext>, sessions: SessionStore): void;
  budgetAlerts?: BudgetAlertHook;
}

export interface CreateFiniaBotOptions {
  token: string;
  db: FiniaDb;
  extractor: SemanticExtractor;
  sessions?: SessionStore;
  documentImport?: DocumentImportHandler;
  p1Commands?: P1CommandsHandler;
}

export function createFiniaBot(options: CreateFiniaBotOptions): {
  bot: Bot<FiniaBotContext>;
  sessions: SessionStore;
} {
  const sessions = options.sessions ?? new SessionStore();
  const bot = new Bot<FiniaBotContext>(options.token);

  const orchDeps = {
    db: options.db,
    extractor: options.extractor,
    sessions,
    budgetAlerts: options.p1Commands?.budgetAlerts
  };

  // Middleware 1 (T-14 / RN-18 / CT-01): Idempotência por update_id
  bot.use(async (ctx, next) => {
    const updateId = ctx.update?.update_id;
    if (typeof updateId === "number") {
      const claimed = await claimTelegramUpdate(options.db, updateId);
      if (!claimed) {
        defaultLogger.debug({ update_id: updateId }, "Update duplicado ignorado (RN-18).");
        return;
      }
    }
    await next();
  });

  // Middleware 2 (RN-01 / RF-01 / RF-02): Apenas chat privado + autenticação/onboarding automático
  bot.use(async (ctx, next) => {
    if (ctx.chat && ctx.chat.type !== "private") {
      await ctx.reply(
        "🔒 Por privacidade, o FINIA opera apenas em conversas privadas. Me chame no privado!"
      );
      return;
    }

    const from = ctx.from;
    if (!from) {
      return;
    }

    const log = withCorrelation(defaultLogger, {
      telegram_user_id: from.id,
      update_id: ctx.update.update_id
    });

    const onboarded = await ensureUserOnboarded(options.db, {
      telegramUserId: from.id,
      firstName: from.first_name,
      lastName: from.last_name,
      username: from.username
    });

    ctx.finia = { onboarded, log };
    await next();
  });

  // /start (suporta deep-link de convite: /start <token>)
  bot.command("start", async (ctx) => {
    const { onboarded } = ctx.finia;
    const payload = ctx.match?.trim();

    if (payload) {
      try {
        const joined = await acceptSpaceInvitation(options.db, {
          userId: onboarded.user.id,
          token: payload
        });
        sessions.setActiveSpace(onboarded.identity.telegramUserId, joined.space.id);
        await ctx.reply(
          `✅ Convite aceito! Você ingressou no espaço compartilhado *${joined.space.name}* como Participante.`,
          { parse_mode: "Markdown" }
        );
        return;
      } catch (err) {
        const msg = err instanceof DomainError ? err.message : "Não foi possível aceitar o convite.";
        await ctx.reply(`⚠️ ${msg}`);
        return;
      }
    }

    await ctx.reply(
      `👋 Olá, *${onboarded.user.name}*! Bem-vindo ao *FINIA*, seu assistente financeiro.\n\n` +
        `Seu espaço privado (*${onboarded.personalSpace.name}*) e sua conta padrão (*${onboarded.defaultAccount.name}*) já estão prontos.\n\n` +
        `Experimente enviar:\n` +
        `• _"Gastei 42 no almoço"_\n` +
        `• _"Recebi 2000 de salário"_\n` +
        `• _"Quanto gastei este mês?"_\n` +
        `• _"Qual meu saldo atual?"_\n\n` +
        `Ou use /ajuda para ver todos os comandos.`,
      { parse_mode: "Markdown" }
    );
  });

  // /ajuda
  bot.command("ajuda", async (ctx) => {
    await ctx.reply(
      `📘 *Comandos do FINIA:*\n` +
        `• /start — Boas-vindas e status da conta\n` +
        `• /espacos — Gerenciar espaços pessoais e compartilhados\n` +
        `• /novoespaco <nome> — Criar espaço compartilhado\n` +
        `• /convite <token> — Aceitar convite de espaço compartilhado\n` +
        `• /contas — Ver saldos e cadastrar contas financeiras\n` +
        `• /novaconta <nome> [saldo] — Criar conta financeira\n` +
        `• /resumo — Ver resumo mensal do espaço ativo\n` +
        `• /orcamento — Configurar limites mensais por categoria\n` +
        `• /exportar — Exportar lançamentos do espaço em CSV\n\n` +
        `📎 Você também pode enviar arquivos *.csv* ou *.ofx* para importar extratos com prévia e conciliação.`,
      { parse_mode: "Markdown" }
    );
  });

  // /espacos
  bot.command("espacos", async (ctx) => {
    const { onboarded } = ctx.finia;
    const tgId = onboarded.identity.telegramUserId;
    const activeId = sessions.get(tgId).activeSpaceId ?? onboarded.personalSpace.id;
    const userSpaces = await listUserSpaces(options.db, onboarded.user.id);

    const kb = new InlineKeyboard();
    const lines: string[] = [];

    for (const item of userSpaces) {
      const marker = item.space.id === activeId ? "✅ " : "";
      const roleLabel =
        item.space.type === "PERSONAL"
          ? "Pessoal"
          : item.role === "ADMIN"
            ? "Compartilhado (Admin)"
            : "Compartilhado (Participante)";
      lines.push(`• ${marker}*${item.space.name}* — ${roleLabel}`);

      kb.text(`Usar ${item.space.name}`, `space:select:${item.space.id}`);
      if (item.space.type === "SHARED" && item.role === "ADMIN") {
        kb.text(`🔗 Convidar`, `space:invite:${item.space.id}`);
      }
      kb.row();
    }

    kb.text("➕ Novo Espaço Compartilhado", "space:create")
      .row()
      .text("🎟️ Aceitar Convite", "space:join");

    await ctx.reply(`📁 *Seus espaços:*\n${lines.join("\n")}`, {
      parse_mode: "Markdown",
      reply_markup: kb
    });
  });

  // /novoespaco <nome>
  bot.command("novoespaco", async (ctx) => {
    const { onboarded } = ctx.finia;
    const name = ctx.match?.trim();
    if (!name) {
      sessions.setPendingFlow(onboarded.identity.telegramUserId, { type: "AWAITING_SPACE_NAME" });
      await ctx.reply("Qual será o nome do novo espaço compartilhado? (ex.: Casa, Viagem)");
      return;
    }
    const created = await createSharedSpace(options.db, { userId: onboarded.user.id, name });
    sessions.setActiveSpace(onboarded.identity.telegramUserId, created.id);
    const kb = new InlineKeyboard().text("🔗 Gerar Convite", `space:invite:${created.id}`);
    await ctx.reply(
      `✅ Espaço compartilhado *${created.name}* criado e definido como ativo! Você é o Administrador.`,
      { parse_mode: "Markdown", reply_markup: kb }
    );
  });

  // /convite <token>
  bot.command("convite", async (ctx) => {
    const { onboarded } = ctx.finia;
    const token = ctx.match?.trim();
    if (!token) {
      sessions.setPendingFlow(onboarded.identity.telegramUserId, { type: "AWAITING_INVITE_TOKEN" });
      await ctx.reply("Envie o código (token) do convite para ingressar no espaço compartilhado.");
      return;
    }
    const joined = await acceptSpaceInvitation(options.db, {
      userId: onboarded.user.id,
      token
    });
    sessions.setActiveSpace(onboarded.identity.telegramUserId, joined.space.id);
    await ctx.reply(
      `✅ Você ingressou no espaço compartilhado *${joined.space.name}* como Participante!`,
      { parse_mode: "Markdown" }
    );
  });

  // /contas
  bot.command("contas", async (ctx) => {
    const { onboarded } = ctx.finia;
    const balances = await listUserAccountBalances(options.db, onboarded.user.id);
    const lines = balances.map((b) => {
      const est = b.isEstimated ? " ⚠️ _(estimado)_" : "";
      return `• *${b.account.name}* (${b.account.type}): ${formatBrl(b.balanceMinor)}${est}`;
    });
    const kb = new InlineKeyboard().text("➕ Nova Conta", "account:create");
    await ctx.reply(`💳 *Suas contas:*\n${lines.join("\n")}`, {
      parse_mode: "Markdown",
      reply_markup: kb
    });
  });

  // /novaconta <nome> [saldo]
  bot.command("novaconta", async (ctx) => {
    const { onboarded } = ctx.finia;
    const raw = ctx.match?.trim();
    if (!raw) {
      sessions.setPendingFlow(onboarded.identity.telegramUserId, { type: "AWAITING_ACCOUNT_CREATE" });
      await ctx.reply(
        "Envie o nome da conta e opcionalmente o saldo inicial. Ex.: `Nubank 1500,00` ou apenas `Itaú`.",
        { parse_mode: "Markdown" }
      );
      return;
    }
    const created = await parseAndCreateAccount(options.db, onboarded.user.id, raw);
    await ctx.reply(
      `✅ Conta *${created.name}* criada!` +
        (created.initialBalanceMinor !== null
          ? ` Saldo inicial: ${formatBrl(created.initialBalanceMinor)}.`
          : " _(Sem saldo inicial declarado — saldo será estimado.)_"),
      { parse_mode: "Markdown" }
    );
  });

  // /resumo
  bot.command("resumo", async (ctx) => {
    const { onboarded } = ctx.finia;
    const activeSpaceId =
      sessions.get(onboarded.identity.telegramUserId).activeSpaceId ?? onboarded.personalSpace.id;
    const bounds = getMonthBoundsIso(undefined, onboarded.user.timezone);
    const summary = await getSpaceSummary(options.db, {
      actorUserId: onboarded.user.id,
      spaceId: activeSpaceId,
      periodStart: bounds.start,
      periodEnd: bounds.end
    });

    const catLines = summary.byCategory.map(
      (c) => `  • ${c.categoryName}: *${formatBrl(c.totalMinor)}* (${c.count}x)`
    );

    await ctx.reply(
      `📊 *Resumo Mensal — ${summary.spaceName}*\n` +
        `Período: ${formatIsoDateToBr(bounds.start)} a ${formatIsoDateToBr(bounds.end)}\n` +
        `• Despesas: *${formatBrl(summary.totalExpenseMinor)}*\n` +
        `• Receitas: *${formatBrl(summary.totalIncomeMinor)}*\n` +
        `• Resultado: *${formatBrl(summary.netMinor)}*` +
        (catLines.length > 0 ? `\n\n*Categorias:*\n${catLines.join("\n")}` : "\n\nSem lançamentos neste mês."),
      { parse_mode: "Markdown" }
    );
  });

  // Registra comandos P1 (Phase 7: /orcamento, /exportar) se fornecidos
  if (options.p1Commands) {
    options.p1Commands.register(bot, sessions);
  }

  // Documentos (.csv / .ofx) (Phase 6)
  bot.on("message:document", async (ctx) => {
    if (options.documentImport) {
      await options.documentImport.handleDocument(ctx);
    } else {
      await ctx.reply("Importação de documentos ainda não habilitada nesta instância.");
    }
  });

  // Callbacks de botões inline
  bot.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data;
    const { onboarded } = ctx.finia;
    const tgId = onboarded.identity.telegramUserId;

    if (options.documentImport && data.startsWith("imp:")) {
      const handled = await options.documentImport.handleImportCallback(ctx, data);
      if (handled) return;
    }

    if (data.startsWith("undo:")) {
      const eventId = data.slice("undo:".length);
      const cancelled = await cancelFinancialEvent(options.db, {
        actorUserId: onboarded.user.id,
        eventId,
        reason: "Desfeito via botão inline no Telegram"
      });
      await ctx.answerCallbackQuery({ text: "Lançamento desfeito!" });
      await ctx.reply(
        `↩️ Lançamento *${cancelled.description}* (${formatBrl(cancelled.amountMinor)}) foi cancelado e registrado na auditoria.`,
        { parse_mode: "Markdown" }
      );
      return;
    }

    if (data.startsWith("edit:")) {
      const eventId = data.slice("edit:".length);
      sessions.setPendingFlow(tgId, { type: "AWAITING_EDIT_AMOUNT", eventId });
      await ctx.answerCallbackQuery();
      await ctx.reply("Informe o novo valor para este lançamento (ex.: 55,00):");
      return;
    }

    if (data.startsWith("space:select:")) {
      const spaceId = data.slice("space:select:".length);
      const userSpaces = await listUserSpaces(options.db, onboarded.user.id);
      const target = userSpaces.find((s) => s.space.id === spaceId);
      if (!target) {
        await ctx.answerCallbackQuery({ text: "Espaço não autorizado." });
        return;
      }
      sessions.setActiveSpace(tgId, target.space.id);
      await ctx.answerCallbackQuery({ text: `Espaço ativo: ${target.space.name}` });
      await ctx.reply(`✅ Espaço ativo alterado para *${target.space.name}*.`, {
        parse_mode: "Markdown"
      });
      return;
    }

    if (data.startsWith("space:invite:")) {
      const spaceId = data.slice("space:invite:".length);
      const inv = await createSpaceInvitation(options.db, {
        actorUserId: onboarded.user.id,
        spaceId
      });
      await ctx.answerCallbackQuery({ text: "Convite gerado!" });
      await ctx.reply(
        `🔗 *Convite gerado!* (válido por 48h, uso único)\n\n` +
          `Envie o código abaixo para a pessoa convidada usar com \`/convite ${inv.token}\`:\n` +
          `\`${inv.token}\``,
        { parse_mode: "Markdown" }
      );
      return;
    }

    if (data === "space:create") {
      sessions.setPendingFlow(tgId, { type: "AWAITING_SPACE_NAME" });
      await ctx.answerCallbackQuery();
      await ctx.reply("Qual será o nome do novo espaço compartilhado?");
      return;
    }

    if (data === "space:join") {
      sessions.setPendingFlow(tgId, { type: "AWAITING_INVITE_TOKEN" });
      await ctx.answerCallbackQuery();
      await ctx.reply("Cole aqui o token do convite recebido:");
      return;
    }

    if (data === "account:create") {
      sessions.setPendingFlow(tgId, { type: "AWAITING_ACCOUNT_CREATE" });
      await ctx.answerCallbackQuery();
      await ctx.reply("Envie o nome da conta e opcionalmente o saldo inicial (ex.: Nubank 1000,00):");
      return;
    }

    if (data === "draft:cancel") {
      sessions.setPendingFlow(tgId, null);
      await ctx.answerCallbackQuery({ text: "Cancelado" });
      await ctx.reply("❌ Operação cancelada. Nenhum lançamento foi gravado.");
      return;
    }

    if (data.startsWith("draft:space:")) {
      const spaceId = data.slice("draft:space:".length);
      const pending = sessions.get(tgId).pendingFlow;
      if (pending?.type !== "PENDING_TRANSACTION_DRAFT") {
        await ctx.answerCallbackQuery({ text: "Sessão expirada." });
        return;
      }
      await ctx.answerCallbackQuery();
      const reply = await finalizeOrAskDraft(orchDeps, onboarded, {
        ...pending.draft,
        spaceId
      });
      await ctx.reply(reply.text, {
        parse_mode: "Markdown",
        reply_markup: reply.replyMarkup
      });
      return;
    }

    if (data.startsWith("draft:account:")) {
      const accountId = data.slice("draft:account:".length);
      const pending = sessions.get(tgId).pendingFlow;
      if (pending?.type !== "PENDING_TRANSACTION_DRAFT") {
        await ctx.answerCallbackQuery({ text: "Sessão expirada." });
        return;
      }
      await ctx.answerCallbackQuery();
      const reply = await finalizeOrAskDraft(orchDeps, onboarded, {
        ...pending.draft,
        accountId
      });
      await ctx.reply(reply.text, {
        parse_mode: "Markdown",
        reply_markup: reply.replyMarkup
      });
      return;
    }

    await ctx.answerCallbackQuery();
  });

  // Mensagens de texto livre (fluxos pendentes ou IA)
  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim();
    if (!text || text.startsWith("/")) return;

    const { onboarded } = ctx.finia;
    const tgId = onboarded.identity.telegramUserId;
    const pending = sessions.get(tgId).pendingFlow;

    if (pending) {
      if (pending.type === "AWAITING_SPACE_NAME") {
        const created = await createSharedSpace(options.db, {
          userId: onboarded.user.id,
          name: text
        });
        sessions.setActiveSpace(tgId, created.id);
        sessions.setPendingFlow(tgId, null);
        const kb = new InlineKeyboard().text("🔗 Gerar Convite", `space:invite:${created.id}`);
        await ctx.reply(`✅ Espaço *${created.name}* criado e definido como ativo!`, {
          parse_mode: "Markdown",
          reply_markup: kb
        });
        return;
      }

      if (pending.type === "AWAITING_INVITE_TOKEN") {
        const joined = await acceptSpaceInvitation(options.db, {
          userId: onboarded.user.id,
          token: text
        });
        sessions.setActiveSpace(tgId, joined.space.id);
        sessions.setPendingFlow(tgId, null);
        await ctx.reply(`✅ Você entrou no espaço *${joined.space.name}*!`, {
          parse_mode: "Markdown"
        });
        return;
      }

      if (pending.type === "AWAITING_ACCOUNT_CREATE") {
        const created = await parseAndCreateAccount(options.db, onboarded.user.id, text);
        sessions.setPendingFlow(tgId, null);
        await ctx.reply(`✅ Conta *${created.name}* criada com sucesso!`, {
          parse_mode: "Markdown"
        });
        return;
      }

      if (pending.type === "AWAITING_EDIT_AMOUNT") {
        const newAmount = parseMoneyToMinor(text);
        if (!newAmount || newAmount <= 0) {
          await ctx.reply("Valor inválido. Informe um número positivo (ex.: 55,00).");
          return;
        }
        const updated = await updateFinancialEvent(options.db, {
          actorUserId: onboarded.user.id,
          eventId: pending.eventId,
          amountMinor: newAmount
        });
        sessions.setPendingFlow(tgId, null);
        await ctx.reply(
          `✏️ Lançamento *${updated.description}* atualizado para *${formatBrl(updated.amountMinor)}*!`,
          { parse_mode: "Markdown" }
        );
        return;
      }

      if (pending.type === "PENDING_TRANSACTION_DRAFT") {
        const draftReply = await handlePendingDraftTextInput(orchDeps, onboarded, text);
        if (draftReply) {
          await ctx.reply(draftReply.text, {
            parse_mode: "Markdown",
            reply_markup: draftReply.replyMarkup
          });
          return;
        }
      }
    }

    const reply = await handleNaturalLanguageMessage(orchDeps, onboarded, text);
    await ctx.reply(reply.text, {
      parse_mode: "Markdown",
      reply_markup: reply.replyMarkup
    });
  });

  // Error boundary global do bot
  bot.catch(async (err) => {
    const ctx = err.ctx;
    const error = err.error;
    const log = ctx.finia?.log ?? defaultLogger;
    log.error({ err: error }, "Erro ao processar update do Telegram.");

    if (error instanceof DomainError) {
      await ctx.reply(`⚠️ ${error.message}`).catch(() => undefined);
    } else {
      await ctx
        .reply("⚠️ Ocorreu um erro inesperado ao processar sua solicitação. Tente novamente.")
        .catch(() => undefined);
    }
  });

  return { bot, sessions };
}

async function parseAndCreateAccount(db: FiniaDb, userId: string, raw: string) {
  const parts = raw.trim().split(/\s+/);
  let initialBalanceMinor: number | null = null;
  let name = raw.trim();

  if (parts.length >= 2) {
    const lastPart = parts[parts.length - 1]!;
    const parsed = parseMoneyToMinor(lastPart);
    if (parsed !== null) {
      initialBalanceMinor = parsed;
      name = parts.slice(0, -1).join(" ");
    }
  }

  return createAccount(db, {
    userId,
    name,
    type: "CHECKING",
    initialBalanceMinor
  });
}
