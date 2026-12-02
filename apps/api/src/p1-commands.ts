import { type Bot, InputFile } from "grammy";
import type { FiniaDb } from "@finia/database";
import {
  evaluateBudgetAlertAfterExpense,
  getSpaceEventsForExport,
  listSpaceBudgets,
  resolveCategoryByHint,
  setCategoryBudget
} from "@finia/domain";
import { buildEventsCsvExport } from "@finia/integrations";
import { formatBrl, getMonthBoundsIso, normalizeText, parseMoneyToMinor } from "@finia/shared";
import type { FiniaBotContext, P1CommandsHandler } from "./bot.js";
import type { SessionStore } from "./session.js";

export function createP1CommandsHandler(db: FiniaDb): P1CommandsHandler {
  return {
    budgetAlerts: {
      async checkAfterExpense(params) {
        const alert = await evaluateBudgetAlertAfterExpense(db, params);
        return alert?.message ?? null;
      }
    },

    register(bot: Bot<FiniaBotContext>, sessions: SessionStore) {
      // RF-11: /orcamento [categoria] [valor]
      bot.command("orcamento", async (ctx) => {
        const { onboarded } = ctx.finia;
        const activeSpaceId =
          sessions.get(onboarded.identity.telegramUserId).activeSpaceId ??
          onboarded.personalSpace.id;

        const args = ctx.match?.trim();
        if (!args) {
          const items = await listSpaceBudgets(db, {
            actorUserId: onboarded.user.id,
            spaceId: activeSpaceId
          });

          if (items.length === 0) {
            await ctx.reply(
              "🎯 Nenhum orçamento mensal configurado neste espaço.\n\n" +
                "Para definir um teto, use: `/orcamento Alimentação 500`",
              { parse_mode: "Markdown" }
            );
            return;
          }

          const lines = items.map((item) => {
            const icon =
              item.level === "EXCEEDED_100" ? "🚨" : item.level === "WARNING_80" ? "⚠️" : "✅";
            return `${icon} *${item.categoryName}*: ${formatBrl(item.spentMinor)} / ${formatBrl(item.limitMinor)} (${item.percentUsed}%)`;
          });

          await ctx.reply(
            `🎯 *Orçamentos Mensais (${items[0]!.month}):*\n${lines.join("\n")}\n\n` +
              `Para ajustar: \`/orcamento <Categoria> <Valor>\``,
            { parse_mode: "Markdown" }
          );
          return;
        }

        const tokens = args.split(/\s+/);
        if (tokens.length < 2) {
          await ctx.reply(
            "Uso correto: `/orcamento <Categoria> <Valor>` (ex.: `/orcamento Alimentação 500`).",
            { parse_mode: "Markdown" }
          );
          return;
        }

        const rawAmount = tokens[tokens.length - 1]!;
        const limitMinor = parseMoneyToMinor(rawAmount);
        const categoryHint = tokens.slice(0, -1).join(" ");

        if (!limitMinor || limitMinor <= 0) {
          await ctx.reply("Valor de orçamento inválido. Ex.: `/orcamento Mercado 800,00`.", {
            parse_mode: "Markdown"
          });
          return;
        }

        const category = await resolveCategoryByHint(db, {
          userId: onboarded.user.id,
          spaceId: activeSpaceId,
          hint: categoryHint,
          type: "EXPENSE"
        });

        if (!category) {
          await ctx.reply(
            `Categoria "${categoryHint}" não encontrada. Categorias padrão: Alimentação, Transporte, Mercado, Moradia, Lazer, Saúde, Outros.`
          );
          return;
        }

        await setCategoryBudget(db, {
          actorUserId: onboarded.user.id,
          spaceId: activeSpaceId,
          categoryId: category.id,
          limitMinor
        });

        await ctx.reply(
          `🎯 Orçamento mensal de *${category.name}* definido para *${formatBrl(limitMinor)}*! ` +
            `Você receberá alertas automáticos ao atingir 80% e 100% do limite.`,
          { parse_mode: "Markdown" }
        );
      });

      // RF-12: /exportar [YYYY-MM]
      bot.command("exportar", async (ctx) => {
        const { onboarded } = ctx.finia;
        const activeSpaceId =
          sessions.get(onboarded.identity.telegramUserId).activeSpaceId ??
          onboarded.personalSpace.id;

        const monthArg = ctx.match?.trim();
        let periodStart: string | undefined;
        let periodEnd: string | undefined;
        let suffix = "completo";

        if (monthArg && /^\d{4}-\d{2}$/.test(monthArg)) {
          const bounds = getMonthBoundsIso(monthArg, onboarded.user.timezone);
          periodStart = bounds.start;
          periodEnd = bounds.end;
          suffix = bounds.yearMonth;
        }

        const { spaceName, rows } = await getSpaceEventsForExport(db, {
          actorUserId: onboarded.user.id,
          spaceId: activeSpaceId,
          periodStart,
          periodEnd
        });

        if (rows.length === 0) {
          await ctx.reply(
            `ℹ️ Não há lançamentos ativos em *${spaceName}* para exportar neste período.`,
            { parse_mode: "Markdown" }
          );
          return;
        }

        const csvContent = buildEventsCsvExport(rows);
        const safeSpaceSlug = normalizeText(spaceName).replace(/[^a-z0-9]+/g, "-") || "espaco";
        const fileName = `finia-${safeSpaceSlug}-${suffix}.csv`;

        await ctx.replyWithDocument(new InputFile(Buffer.from(csvContent, "utf8"), fileName), {
          caption: `📤 Exportação CSV de *${spaceName}* (${rows.length} lançamentos).`,
          parse_mode: "Markdown"
        });
      });
    }
  };
}
