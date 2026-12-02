import { InlineKeyboard } from "grammy";
import type { FiniaDb } from "@finia/database";
import {
  cancelFinancialEvent,
  findRecentActiveEvents,
  getSpaceSummary,
  listCategories,
  listUserAccountBalances,
  listUserAccounts,
  listUserSpaces,
  recordFinancialEvent,
  recordTransfer,
  resolveAccountByHint,
  resolveCategoryByHint,
  resolveSpaceByHint,
  type OnboardedUserResult
} from "@finia/domain";
import type { SemanticExtractor } from "@finia/ai";
import {
  formatBrl,
  formatIsoDateToBr,
  getMonthBoundsIso,
  parseMoneyToMinor,
  resolveDateReference
} from "@finia/shared";
import type { SessionStore, TransactionDraft } from "./session.js";

export interface BotReplyPayload {
  text: string;
  replyMarkup?: InlineKeyboard;
}

export interface BudgetAlertHook {
  checkAfterExpense(params: {
    actorUserId: string;
    spaceId: string;
    categoryId: string | null;
    occurredAt: string;
  }): Promise<string | null>;
}

export interface OrchestratorDeps {
  db: FiniaDb;
  extractor: SemanticExtractor;
  sessions: SessionStore;
  budgetAlerts?: BudgetAlertHook;
}

export async function finalizeOrAskDraft(
  deps: OrchestratorDeps,
  onboarded: OnboardedUserResult,
  draft: TransactionDraft
): Promise<BotReplyPayload> {
  const tgId = onboarded.identity.telegramUserId;

  // 1. Valor obrigatório (RN-09 / CT-04)
  if (!draft.amountMinor || draft.amountMinor <= 0) {
    deps.sessions.setPendingFlow(tgId, {
      type: "PENDING_TRANSACTION_DRAFT",
      draft,
      awaiting: "amount"
    });
    return {
      text: "Qual foi o valor desse lançamento? (ex.: 42,50)",
      replyMarkup: new InlineKeyboard().text("❌ Cancelar", "draft:cancel")
    };
  }

  // 2. Descrição/categoria obrigatória (CT-04: "Gastei 40" não grava antes de perguntar)
  if (!draft.description || !draft.description.trim()) {
    deps.sessions.setPendingFlow(tgId, {
      type: "PENDING_TRANSACTION_DRAFT",
      draft,
      awaiting: "description"
    });
    return {
      text: `Entendi o valor de *${formatBrl(draft.amountMinor)}*, mas faltou informar o que foi (descrição/categoria). Com o que foi esse lançamento?`,
      replyMarkup: new InlineKeyboard().text("❌ Cancelar", "draft:cancel")
    };
  }

  // 3. Resolução determinística do espaço (CT-04: ambiguidade entre espaços compatíveis)
  let resolvedSpaceId = draft.spaceId;
  let resolvedSpaceName = "";

  if (!resolvedSpaceId) {
    const session = deps.sessions.get(tgId);
    if (draft.spaceHint) {
      const spaceRes = await resolveSpaceByHint(deps.db, onboarded.user.id, draft.spaceHint);
      if (spaceRes.status === "MATCHED") {
        resolvedSpaceId = spaceRes.space.id;
        resolvedSpaceName = spaceRes.space.name;
      } else {
        const candidates = spaceRes.candidates;
        const kb = new InlineKeyboard();
        for (const c of candidates) {
          kb.text(`📁 ${c.space.name}`, `draft:space:${c.space.id}`).row();
        }
        kb.text("❌ Cancelar", "draft:cancel");

        deps.sessions.setPendingFlow(tgId, {
          type: "PENDING_TRANSACTION_DRAFT",
          draft,
          awaiting: "space"
        });
        return {
          text: `Encontrei mais de uma opção ou não identifiquei exatamente o espaço "${draft.spaceHint}". Em qual espaço deseja registrar *${draft.description}* (${formatBrl(draft.amountMinor)})?`,
          replyMarkup: kb
        };
      }
    } else if (session.activeSpaceId) {
      const spaces = await listUserSpaces(deps.db, onboarded.user.id);
      const active = spaces.find((s) => s.space.id === session.activeSpaceId);
      if (active) {
        resolvedSpaceId = active.space.id;
        resolvedSpaceName = active.space.name;
      }
    }

    if (!resolvedSpaceId) {
      resolvedSpaceId = onboarded.personalSpace.id;
      resolvedSpaceName = onboarded.personalSpace.name;
    }
  } else {
    const spaces = await listUserSpaces(deps.db, onboarded.user.id);
    resolvedSpaceName =
      spaces.find((s) => s.space.id === resolvedSpaceId)?.space.name ?? "Espaço";
  }

  // 4. Resolução determinística da conta
  let resolvedAccountId = draft.accountId;
  let resolvedAccountName = "";

  if (!resolvedAccountId) {
    const accRes = await resolveAccountByHint(deps.db, onboarded.user.id, draft.accountHint);
    if (accRes.status === "MATCHED") {
      resolvedAccountId = accRes.account.id;
      resolvedAccountName = accRes.account.name;
    } else if (accRes.candidates.length > 0) {
      const kb = new InlineKeyboard();
      for (const acc of accRes.candidates) {
        kb.text(`💳 ${acc.name}`, `draft:account:${acc.id}`).row();
      }
      kb.text("❌ Cancelar", "draft:cancel");
      deps.sessions.setPendingFlow(tgId, {
        type: "PENDING_TRANSACTION_DRAFT",
        draft: { ...draft, spaceId: resolvedSpaceId },
        awaiting: "account"
      });
      return {
        text: "Qual conta deseja utilizar para este lançamento?",
        replyMarkup: kb
      };
    } else {
      resolvedAccountId = onboarded.defaultAccount.id;
      resolvedAccountName = onboarded.defaultAccount.name;
    }
  } else {
    const accs = await listUserAccounts(deps.db, onboarded.user.id);
    resolvedAccountName = accs.find((a) => a.id === resolvedAccountId)?.name ?? "Conta";
  }

  // 5. Categoria sugerida (determinística)
  const category = await resolveCategoryByHint(deps.db, {
    userId: onboarded.user.id,
    spaceId: resolvedSpaceId,
    hint: draft.categoryHint,
    description: draft.description,
    type: draft.type
  });

  // 6. Persistência ACID no domínio
  const recorded = await recordFinancialEvent(deps.db, {
    actorUserId: onboarded.user.id,
    spaceId: resolvedSpaceId,
    accountId: resolvedAccountId,
    type: draft.type,
    amountMinor: draft.amountMinor,
    description: draft.description,
    occurredAt: draft.occurredAt,
    categoryId: category?.id ?? null,
    source: "TELEGRAM_TEXT"
  });

  deps.sessions.setPendingFlow(tgId, null);

  let alertNotice = "";
  if (draft.type === "EXPENSE" && deps.budgetAlerts) {
    const alert = await deps.budgetAlerts.checkAfterExpense({
      actorUserId: onboarded.user.id,
      spaceId: resolvedSpaceId,
      categoryId: category?.id ?? null,
      occurredAt: draft.occurredAt
    });
    if (alert) {
      alertNotice = `\n\n${alert}`;
    }
  }

  const label = draft.type === "EXPENSE" ? "Despesa registrada" : "Receita registrada";
  const emoji = draft.type === "EXPENSE" ? "💸" : "💰";
  const kb = new InlineKeyboard()
    .text("✏️ Editar", `edit:${recorded.event.id}`)
    .text("↩️ Desfazer", `undo:${recorded.event.id}`);

  return {
    text:
      `${emoji} *${label}!*\n` +
      `• Descrição: ${recorded.event.description}\n` +
      `• Valor: *${formatBrl(recorded.event.amountMinor)}*\n` +
      `• Categoria: ${category?.name ?? "Sem categoria"}\n` +
      `• Espaço: ${resolvedSpaceName}\n` +
      `• Conta: ${resolvedAccountName}\n` +
      `• Data: ${formatIsoDateToBr(recorded.event.occurredAt)}` +
      alertNotice,
    replyMarkup: kb
  };
}

export async function handlePendingDraftTextInput(
  deps: OrchestratorDeps,
  onboarded: OnboardedUserResult,
  text: string
): Promise<BotReplyPayload | null> {
  const tgId = onboarded.identity.telegramUserId;
  const session = deps.sessions.get(tgId);
  if (!session.pendingFlow || session.pendingFlow.type !== "PENDING_TRANSACTION_DRAFT") {
    return null;
  }

  const { draft, awaiting } = session.pendingFlow;

  if (awaiting === "amount") {
    const parsed = parseMoneyToMinor(text);
    if (!parsed || parsed <= 0) {
      return {
        text: "Não consegui entender o valor. Informe um número positivo (ex.: 42,50).",
        replyMarkup: new InlineKeyboard().text("❌ Cancelar", "draft:cancel")
      };
    }
    return finalizeOrAskDraft(deps, onboarded, { ...draft, amountMinor: parsed });
  }

  if (awaiting === "description") {
    const cleaned = text.trim();
    if (cleaned.length < 2) {
      return {
        text: "Informe uma descrição curta (ex.: Almoço, Mercado, Uber).",
        replyMarkup: new InlineKeyboard().text("❌ Cancelar", "draft:cancel")
      };
    }
    return finalizeOrAskDraft(deps, onboarded, {
      ...draft,
      description: cleaned.slice(0, 140),
      categoryHint: draft.categoryHint ?? cleaned
    });
  }

  return null;
}

export async function handleNaturalLanguageMessage(
  deps: OrchestratorDeps,
  onboarded: OnboardedUserResult,
  text: string
): Promise<BotReplyPayload> {
  const tgId = onboarded.identity.telegramUserId;
  const userSpaces = await listUserSpaces(deps.db, onboarded.user.id);
  const userAccounts = await listUserAccounts(deps.db, onboarded.user.id);
  const activeSpaceId = deps.sessions.get(tgId).activeSpaceId ?? onboarded.personalSpace.id;
  const availableCategories = await listCategories(deps.db, {
    userId: onboarded.user.id,
    spaceId: activeSpaceId
  });

  const extraction = await deps.extractor.extract(text, {
    timezone: onboarded.user.timezone,
    availableSpaces: userSpaces.map((s) => s.space.name),
    availableAccounts: userAccounts.map((a) => a.name),
    availableCategories: availableCategories.map((c) => c.name)
  });

  if (!extraction.ok) {
    return { text: extraction.fallbackMessage };
  }

  const data = extraction.data;

  if (data.intent === "CREATE_EXPENSE" || data.intent === "CREATE_INCOME") {
    const tx = data.transactions[0];
    const draft: TransactionDraft = {
      type: data.intent === "CREATE_EXPENSE" ? "EXPENSE" : "INCOME",
      amountMinor: tx?.amount_minor ?? null,
      description: tx?.description ?? null,
      categoryHint: tx?.category_hint ?? null,
      spaceId: null,
      spaceHint: tx?.space_hint ?? null,
      accountId: null,
      accountHint: tx?.account_hint ?? null,
      occurredAt: resolveDateReference(tx?.date_reference, onboarded.user.timezone)
    };

    return finalizeOrAskDraft(deps, onboarded, draft);
  }

  if (data.intent === "CREATE_TRANSFER") {
    const tx = data.transactions[0];
    if (!tx?.amount_minor || !tx.account_hint || !tx.to_account_hint) {
      return {
        text: "Para registrar uma transferência, informe valor, conta de origem e conta de destino. Ex.: *Transferi 500 da Conta Corrente para Poupança*."
      };
    }

    const fromRes = await resolveAccountByHint(deps.db, onboarded.user.id, tx.account_hint);
    const toRes = await resolveAccountByHint(deps.db, onboarded.user.id, tx.to_account_hint);

    if (fromRes.status !== "MATCHED" || toRes.status !== "MATCHED") {
      return {
        text: "Não consegui identificar claramente as contas de origem e destino. Use /contas para ver os nomes cadastrados."
      };
    }

    const occurredAt = resolveDateReference(tx.date_reference, onboarded.user.timezone);
    const recorded = await recordTransfer(deps.db, {
      actorUserId: onboarded.user.id,
      spaceId: activeSpaceId,
      fromAccountId: fromRes.account.id,
      toAccountId: toRes.account.id,
      amountMinor: tx.amount_minor,
      occurredAt,
      source: "TELEGRAM_TEXT"
    });

    const kb = new InlineKeyboard().text("↩️ Desfazer", `undo:${recorded.event.id}`);
    return {
      text:
        `🔁 *Transferência registrada!*\n` +
        `• Origem: ${fromRes.account.name}\n` +
        `• Destino: ${toRes.account.name}\n` +
        `• Valor: *${formatBrl(recorded.event.amountMinor)}*\n` +
        `• Data: ${formatIsoDateToBr(recorded.event.occurredAt)}\n` +
        `_(Transferências ajustam saldos das contas sem alterar totais de despesas/receitas.)_`,
      replyMarkup: kb
    };
  }

  if (data.intent === "QUERY_SUMMARY") {
    // CT-10: Consulta de saldo atual
    if (data.target_reference === "saldo" || /\bsaldo\b/i.test(text)) {
      const balances = await listUserAccountBalances(deps.db, onboarded.user.id);
      const lines = balances.map((b) => {
        const est = b.isEstimated ? " ⚠️ _(saldo estimado)_" : "";
        return `• *${b.account.name}*: ${formatBrl(b.balanceMinor)}${est}`;
      });
      const hasEstimated = balances.some((b) => b.isEstimated);
      const footer = hasEstimated
        ? "\n\n⚠️ _Contas sem saldo inicial declarado exibem saldo estimado/parcial com base apenas nas movimentações registradas._"
        : "";
      return {
        text: `💳 *Saldos das suas contas:*\n${lines.join("\n")}${footer}`
      };
    }

    // Consulta de resumo/gastos por período/categoria/espaço
    let targetSpaceId = activeSpaceId;
    if (data.query_filters?.space_hint) {
      const spRes = await resolveSpaceByHint(
        deps.db,
        onboarded.user.id,
        data.query_filters.space_hint
      );
      if (spRes.status === "MATCHED") {
        targetSpaceId = spRes.space.id;
      }
    }

    let categoryId: string | undefined;
    if (data.query_filters?.category_hint) {
      const cat = await resolveCategoryByHint(deps.db, {
        userId: onboarded.user.id,
        spaceId: targetSpaceId,
        hint: data.query_filters.category_hint,
        type: "EXPENSE"
      });
      if (cat) categoryId = cat.id;
    }

    const monthBounds = getMonthBoundsIso(undefined, onboarded.user.timezone);
    const periodStart = data.query_filters?.period_start ?? monthBounds.start;
    const periodEnd = data.query_filters?.period_end ?? monthBounds.end;

    const summary = await getSpaceSummary(deps.db, {
      actorUserId: onboarded.user.id,
      spaceId: targetSpaceId,
      periodStart,
      periodEnd,
      categoryId
    });

    const catLines = summary.byCategory.map(
      (c) =>
        `  • ${c.categoryName} (${c.type === "EXPENSE" ? "Despesa" : "Receita"}): *${formatBrl(c.totalMinor)}* (${c.count}x)`
    );

    return {
      text:
        `📊 *Resumo — ${summary.spaceName}*\n` +
        `Período: ${formatIsoDateToBr(periodStart)} a ${formatIsoDateToBr(periodEnd)}\n` +
        `• Despesas: *${formatBrl(summary.totalExpenseMinor)}*\n` +
        `• Receitas: *${formatBrl(summary.totalIncomeMinor)}*\n` +
        `• Saldo do período: *${formatBrl(summary.netMinor)}*` +
        (catLines.length > 0 ? `\n\n*Por categoria:*\n${catLines.join("\n")}` : "\n\nNenhum lançamento ativo no período.")
    };
  }

  if (data.intent === "CANCEL_EVENT") {
    const recent = await findRecentActiveEvents(deps.db, {
      actorUserId: onboarded.user.id,
      spaceId: activeSpaceId,
      reference: data.target_reference,
      limit: 5
    });
    if (recent.length === 0) {
      return { text: "Não encontrei lançamentos ativos recentes para cancelar." };
    }
    if (recent.length === 1) {
      const target = recent[0]!;
      const cancelled = await cancelFinancialEvent(deps.db, {
        actorUserId: onboarded.user.id,
        eventId: target.id,
        reason: "Cancelado via mensagem no Telegram"
      });
      return {
        text: `↩️ Lançamento *${cancelled.description}* (${formatBrl(cancelled.amountMinor)}) cancelado com sucesso e registrado no histórico de auditoria.`
      };
    }

    const kb = new InlineKeyboard();
    for (const ev of recent.slice(0, 5)) {
      kb.text(`↩️ ${ev.description} (${formatBrl(ev.amountMinor)})`, `undo:${ev.id}`).row();
    }
    return {
      text: "Qual lançamento você deseja cancelar?",
      replyMarkup: kb
    };
  }

  if (data.intent === "EDIT_EVENT") {
    const recent = await findRecentActiveEvents(deps.db, {
      actorUserId: onboarded.user.id,
      spaceId: activeSpaceId,
      reference: data.target_reference,
      limit: 5
    });
    if (recent.length === 0) {
      return { text: "Não encontrei lançamentos ativos recentes para editar." };
    }
    const kb = new InlineKeyboard();
    for (const ev of recent.slice(0, 5)) {
      kb.text(`✏️ ${ev.description} (${formatBrl(ev.amountMinor)})`, `edit:${ev.id}`).row();
    }
    return {
      text: "Qual lançamento você deseja editar?",
      replyMarkup: kb
    };
  }

  return {
    text:
      "Não consegui identificar uma ação financeira nessa mensagem. " +
      "Você pode tentar frases como *\"Gastei 42 no almoço\"*, *\"Quanto gastei no mercado este mês?\"* ou usar /ajuda."
  };
}
