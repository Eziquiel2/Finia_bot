import { telegramUpdates, type FiniaDb } from "@finia/database";

/**
 * T-14 (RN-18, CT-01):
 * Garante idempotência no processamento de updates do Telegram.
 * Retorna `true` se o update_id ainda não foi processado (e o registra atomicamente),
 * ou `false` se for um reenvio duplicado (deve ser ignorado silenciosamente).
 */
export async function claimTelegramUpdate(db: FiniaDb, updateId: number): Promise<boolean> {
  const inserted = await db
    .insert(telegramUpdates)
    .values({ updateId })
    .onConflictDoNothing({ target: telegramUpdates.updateId })
    .returning({ updateId: telegramUpdates.updateId });

  return inserted.length > 0;
}
