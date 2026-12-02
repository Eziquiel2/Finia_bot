import { InlineKeyboard } from "grammy";
import type { FiniaDb } from "@finia/database";
import {
  assertCanImportStatements,
  cancelImportBatch,
  confirmImportBatch,
  decideImportRow,
  getImportBatchPreview,
  stageImportBatch,
  type ImportBatchPreview
} from "@finia/domain";
import {
  parseCsvStatement,
  parseOfxStatement,
  validateImportDocument
} from "@finia/integrations";
import { formatBrl, formatIsoDateToBr } from "@finia/shared";
import type { DocumentImportHandler, FiniaBotContext } from "./bot.js";
import type { SessionStore } from "./session.js";

export type TelegramFileDownloader = (ctx: FiniaBotContext, fileId: string) => Promise<string>;

async function defaultTelegramFileDownloader(ctx: FiniaBotContext, fileId: string): Promise<string> {
  const file = await ctx.api.getFile(fileId);
  if (!file.file_path) {
    throw new Error("Caminho do arquivo não retornado pela API do Telegram.");
  }
  const token = ctx.api.token;
  const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Falha ao baixar arquivo do Telegram (HTTP ${res.status}).`);
  }
  return res.text();
}

export function formatImportPreviewMessage(preview: ImportBatchPreview): {
  text: string;
  replyMarkup: InlineKeyboard;
} {
  const lines: string[] = [
    `📄 *Prévia de Importação (${preview.batch.format})* — \`${preview.batch.fileName}\``,
    `_(Lote em staging — nenhum saldo foi alterado ainda.)_`,
    "",
    `• *Novos:* ${preview.newRows.length} lançamentos (Líquido: ${formatBrl(preview.newTotalMinor)})`,
    `• *Repetidos (ignorados):* ${preview.duplicateRows.length} lançamentos`,
    `• *Possíveis conciliações:* ${preview.ambiguousRows.length} lançamentos`,
    `• *Inválidos:* ${preview.invalidRows.length} linhas com erro`
  ];

  if (preview.ambiguousRows.length > 0) {
    lines.push("", "*🔗 Possíveis conciliações encontradas:*");
    for (const item of preview.ambiguousRows.slice(0, 5)) {
      const statusTag =
        item.importRow.userDecision === "LINK_EXISTING"
          ? " [Vincular]"
          : item.importRow.userDecision === "APPROVE"
            ? " [Criar novo]"
            : item.importRow.userDecision === "IGNORE"
              ? " [Ignorar]"
              : " [Pendente]";
      lines.push(
        `  • Extrato: ${item.importRow.rawDescription} (${formatBrl(item.importRow.amountMinor ?? 0)} em ${formatIsoDateToBr(item.importRow.rawDate ?? "")})` +
          ` ↔ Manual: ${item.matchedEvent.description} (${formatIsoDateToBr(item.matchedEvent.occurredAt)})${statusTag}`
      );
    }
  }

  if (preview.invalidRows.length > 0) {
    lines.push("", "*⚠️ Erros detectados em linhas inválidas:*");
    for (const inv of preview.invalidRows.slice(0, 5)) {
      lines.push(`  • Linha ${inv.rowIndex}: ${inv.errorReason ?? "Formato inválido"}`);
    }
  }

  const kb = new InlineKeyboard();
  if (preview.newRows.length > 0 || preview.ambiguousRows.length > 0) {
    kb.text("✅ Confirmar Novos", `imp:confirm:${preview.batch.id}`);
  }
  if (preview.ambiguousRows.length > 0) {
    kb.text("🔗 Revisar Conciliações", `imp:review:${preview.batch.id}`);
  }
  kb.row().text("❌ Cancelar", `imp:cancel:${preview.batch.id}`);

  return { text: lines.join("\n"), replyMarkup: kb };
}

export function createDocumentImportHandler(deps: {
  db: FiniaDb;
  sessions: SessionStore;
  downloadFile?: TelegramFileDownloader;
}): DocumentImportHandler {
  const downloadFile = deps.downloadFile ?? defaultTelegramFileDownloader;

  return {
    async handleDocument(ctx: FiniaBotContext): Promise<void> {
      const doc = ctx.message?.document;
      if (!doc) return;

      const { onboarded } = ctx.finia;
      const tgId = onboarded.identity.telegramUserId;
      const activeSpaceId =
        deps.sessions.get(tgId).activeSpaceId ?? onboarded.personalSpace.id;

      // Valida RBAC antes mesmo de baixar arquivo (RN-05)
      await assertCanImportStatements(deps.db, onboarded.user.id, activeSpaceId);

      const fileName = doc.file_name ?? "extrato";
      const format = validateImportDocument({
        fileName,
        fileSize: doc.file_size,
        mimeType: doc.mime_type
      });

      const content = await downloadFile(ctx, doc.file_id);
      const accountId = onboarded.defaultAccount.id;

      const parsed =
        format === "OFX"
          ? parseOfxStatement(content, accountId)
          : parseCsvStatement(content, accountId);

      if (parsed.headerError) {
        await ctx.reply(
          `⚠️ *Erro ao validar arquivo ${fileName}:*\n${parsed.headerError}\n\nNenhum dado foi gravado no banco.`,
          { parse_mode: "Markdown" }
        );
        return;
      }

      const preview = await stageImportBatch(deps.db, {
        actorUserId: onboarded.user.id,
        spaceId: activeSpaceId,
        accountId,
        fileName,
        format,
        fileContent: content,
        rows: parsed.rows
      });

      const formatted = formatImportPreviewMessage(preview);
      await ctx.reply(formatted.text, {
        parse_mode: "Markdown",
        reply_markup: formatted.replyMarkup
      });
    },

    async handleImportCallback(ctx: FiniaBotContext, data: string): Promise<boolean> {
      const { onboarded } = ctx.finia;

      if (data.startsWith("imp:confirm:")) {
        const batchId = data.slice("imp:confirm:".length);
        const result = await confirmImportBatch(deps.db, {
          actorUserId: onboarded.user.id,
          batchId
        });
        await ctx.answerCallbackQuery({ text: "Importação confirmada!" });

        if (result.alreadyConfirmed) {
          await ctx.reply("ℹ️ Este lote já havia sido confirmado anteriormente (nenhuma duplicata gerada).");
          return true;
        }

        await ctx.reply(
          `✅ *Importação efetivada com sucesso!*\n` +
            `• Lançamentos criados: *${result.createdCount}*\n` +
            `• Conciliados com manuais: *${result.linkedCount}*\n` +
            `• Ignorados/Repetidos: *${result.ignoredCount}*`,
          { parse_mode: "Markdown" }
        );
        return true;
      }

      if (data.startsWith("imp:cancel:")) {
        const batchId = data.slice("imp:cancel:".length);
        await cancelImportBatch(deps.db, {
          actorUserId: onboarded.user.id,
          batchId
        });
        await ctx.answerCallbackQuery({ text: "Importação cancelada" });
        await ctx.reply("❌ Lote de importação cancelado. Nenhum saldo foi alterado.");
        return true;
      }

      if (data.startsWith("imp:review:")) {
        const batchId = data.slice("imp:review:".length);
        const preview = await getImportBatchPreview(deps.db, {
          actorUserId: onboarded.user.id,
          batchId
        });
        await ctx.answerCallbackQuery();

        if (preview.ambiguousRows.length === 0) {
          await ctx.reply("Não há conciliações pendentes neste lote.");
          return true;
        }

        for (const item of preview.ambiguousRows) {
          const kb = new InlineKeyboard()
            .text("🔗 Vincular ao manual", `imp:row:${item.importRow.id}:LINK_EXISTING`)
            .text("➕ Criar novo", `imp:row:${item.importRow.id}:APPROVE`)
            .row()
            .text("⏭️ Ignorar", `imp:row:${item.importRow.id}:IGNORE`);

          await ctx.reply(
            `🔎 *Possível Conciliação (Linha ${item.importRow.rowIndex})*\n` +
              `• Extrato: *${item.importRow.rawDescription}* (${formatBrl(item.importRow.amountMinor ?? 0)} em ${formatIsoDateToBr(item.importRow.rawDate ?? "")})\n` +
              `• Manual existente: *${item.matchedEvent.description}* (${formatBrl(item.matchedEvent.amountMinor)} em ${formatIsoDateToBr(item.matchedEvent.occurredAt)})\n\n` +
              `O que deseja fazer?`,
            { parse_mode: "Markdown", reply_markup: kb }
          );
        }
        return true;
      }

      if (data.startsWith("imp:row:")) {
        const rest = data.slice("imp:row:".length);
        const lastColon = rest.lastIndexOf(":");
        const rowId = rest.slice(0, lastColon);
        const decision = rest.slice(lastColon + 1) as "LINK_EXISTING" | "APPROVE" | "IGNORE";

        const updated = await decideImportRow(deps.db, {
          actorUserId: onboarded.user.id,
          rowId,
          decision
        });

        await ctx.answerCallbackQuery({ text: "Decisão registrada!" });
        const preview = await getImportBatchPreview(deps.db, {
          actorUserId: onboarded.user.id,
          batchId: updated.batchId
        });
        const formatted = formatImportPreviewMessage(preview);
        await ctx.reply(formatted.text, {
          parse_mode: "Markdown",
          reply_markup: formatted.replyMarkup
        });
        return true;
      }

      return false;
    }
  };
}
