import { and, eq } from "drizzle-orm";
import {
  accounts,
  memberships,
  spaces,
  telegramIdentities,
  users,
  type Account,
  type FiniaDb,
  type Space,
  type TelegramIdentity,
  type User
} from "@finia/database";
import { ValidationError } from "@finia/shared";
import { recordAuditLog } from "./audit.js";

export interface TelegramProfileInput {
  telegramUserId: number;
  firstName?: string | null;
  lastName?: string | null;
  username?: string | null;
  timezone?: string;
}

export interface OnboardedUserResult {
  user: User;
  identity: TelegramIdentity;
  personalSpace: Space;
  defaultAccount: Account;
  isNewUser: boolean;
}

function buildDisplayName(profile: TelegramProfileInput): string {
  const parts = [profile.firstName?.trim(), profile.lastName?.trim()].filter(Boolean);
  if (parts.length > 0) {
    return parts.join(" ").slice(0, 140);
  }
  if (profile.username?.trim()) {
    return profile.username.trim().slice(0, 140);
  }
  return `Usuário ${profile.telegramUserId}`;
}

/**
 * RF-01, RF-02, RN-01:
 * Garante que o usuário identificado pelo telegram_user_id imutável esteja cadastrado,
 * com espaço pessoal e conta padrão (Carteira) criados atomicamente no primeiro contato.
 */
export async function ensureUserOnboarded(
  db: FiniaDb,
  profile: TelegramProfileInput
): Promise<OnboardedUserResult> {
  if (!Number.isSafeInteger(profile.telegramUserId) || profile.telegramUserId <= 0) {
    throw new ValidationError("telegramUserId inválido.");
  }

  const existing = await findExistingOnboarded(db, profile.telegramUserId);
  if (existing) {
    // Atualiza apenas metadados opcionais (username/firstName), nunca altera o vínculo telegram_user_id
    const nextUsername = profile.username ?? existing.identity.username;
    const nextFirstName = profile.firstName ?? existing.identity.firstName;
    if (
      nextUsername !== existing.identity.username ||
      nextFirstName !== existing.identity.firstName
    ) {
      const [updatedIdentity] = await db
        .update(telegramIdentities)
        .set({
          username: nextUsername,
          firstName: nextFirstName
        })
        .where(eq(telegramIdentities.telegramUserId, profile.telegramUserId))
        .returning();
      if (updatedIdentity) {
        existing.identity = updatedIdentity;
      }
    }
    return { ...existing, isNewUser: false };
  }

  const timezone = profile.timezone ?? process.env.DEFAULT_TIMEZONE ?? "America/Sao_Paulo";
  const displayName = buildDisplayName(profile);

  try {
    return await db.transaction(async (tx) => {
      const [user] = await tx
        .insert(users)
        .values({
          name: displayName,
          timezone
        })
        .returning();

      if (!user) {
        throw new Error("Falha ao criar usuário durante onboarding.");
      }

      const [identity] = await tx
        .insert(telegramIdentities)
        .values({
          telegramUserId: profile.telegramUserId,
          userId: user.id,
          username: profile.username ?? null,
          firstName: profile.firstName ?? null
        })
        .returning();

      if (!identity) {
        throw new Error("Falha ao criar identidade Telegram durante onboarding.");
      }

      const [personalSpace] = await tx
        .insert(spaces)
        .values({
          name: "Pessoal",
          type: "PERSONAL",
          ownerId: user.id
        })
        .returning();

      if (!personalSpace) {
        throw new Error("Falha ao criar espaço pessoal durante onboarding.");
      }

      await tx.insert(memberships).values({
        spaceId: personalSpace.id,
        userId: user.id,
        role: "ADMIN"
      });

      const [defaultAccount] = await tx
        .insert(accounts)
        .values({
          userId: user.id,
          spaceId: personalSpace.id,
          name: "Carteira",
          type: "WALLET",
          initialBalanceMinor: null,
          isDefault: true
        })
        .returning();

      if (!defaultAccount) {
        throw new Error("Falha ao criar conta padrão durante onboarding.");
      }

      await recordAuditLog(tx, {
        entityType: "user",
        entityId: user.id,
        action: "ONBOARDED",
        actorId: user.id,
        afterState: {
          telegramUserId: profile.telegramUserId,
          personalSpaceId: personalSpace.id,
          defaultAccountId: defaultAccount.id
        }
      });

      return {
        user,
        identity,
        personalSpace,
        defaultAccount,
        isNewUser: true
      };
    });
  } catch (err) {
    // Idempotência sob concorrência: se outro request criou simultaneamente, apenas busca
    const retried = await findExistingOnboarded(db, profile.telegramUserId);
    if (retried) {
      return { ...retried, isNewUser: false };
    }
    throw err;
  }
}

async function findExistingOnboarded(
  db: FiniaDb,
  telegramUserId: number
): Promise<Omit<OnboardedUserResult, "isNewUser"> | null> {
  const [identity] = await db
    .select()
    .from(telegramIdentities)
    .where(eq(telegramIdentities.telegramUserId, telegramUserId))
    .limit(1);

  if (!identity) return null;

  const [user] = await db.select().from(users).where(eq(users.id, identity.userId)).limit(1);
  if (!user) return null;

  const [personalSpace] = await db
    .select()
    .from(spaces)
    .where(and(eq(spaces.ownerId, user.id), eq(spaces.type, "PERSONAL")))
    .limit(1);

  if (!personalSpace) return null;

  const userAccounts = await db.select().from(accounts).where(eq(accounts.userId, user.id));
  const defaultAccount = userAccounts.find((a) => a.isDefault) ?? userAccounts[0];
  if (!defaultAccount) return null;

  return {
    user,
    identity,
    personalSpace,
    defaultAccount
  };
}
