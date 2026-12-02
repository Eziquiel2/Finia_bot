import { eq } from "drizzle-orm";
import { accounts, type Account, type AccountType, type FiniaDb } from "@finia/database";
import { ValidationError, assertSafeIntegerAmount, normalizeText } from "@finia/shared";
import { recordAuditLog } from "./audit.js";
import { assertCanViewSpace } from "./rbac.js";

export interface CreateAccountInput {
  userId: string;
  name: string;
  type: AccountType;
  spaceId?: string | null;
  initialBalanceMinor?: number | null;
  isDefault?: boolean;
}

export async function createAccount(db: FiniaDb, input: CreateAccountInput): Promise<Account> {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 120) {
    throw new ValidationError("O nome da conta deve ter entre 1 e 120 caracteres.");
  }

  if (input.initialBalanceMinor !== undefined && input.initialBalanceMinor !== null) {
    assertSafeIntegerAmount(input.initialBalanceMinor, "initialBalanceMinor");
  }

  if (input.spaceId) {
    await assertCanViewSpace(db, input.userId, input.spaceId);
  }

  return db.transaction(async (tx) => {
    if (input.isDefault) {
      await tx.update(accounts).set({ isDefault: false }).where(eq(accounts.userId, input.userId));
    }

    const [created] = await tx
      .insert(accounts)
      .values({
        userId: input.userId,
        spaceId: input.spaceId ?? null,
        name,
        type: input.type,
        initialBalanceMinor: input.initialBalanceMinor ?? null,
        isDefault: input.isDefault ?? false
      })
      .returning();

    if (!created) {
      throw new Error("Falha ao criar conta financeira.");
    }

    await recordAuditLog(tx, {
      entityType: "account",
      entityId: created.id,
      action: "ACCOUNT_CREATED",
      actorId: input.userId,
      afterState: {
        name: created.name,
        type: created.type,
        initialBalanceMinor: created.initialBalanceMinor
      }
    });

    return created;
  });
}

export async function listUserAccounts(db: FiniaDb, userId: string): Promise<Account[]> {
  return db.select().from(accounts).where(eq(accounts.userId, userId));
}

export type AccountResolutionResult =
  | { status: "MATCHED"; account: Account }
  | { status: "AMBIGUOUS"; candidates: Account[] }
  | { status: "NOT_FOUND"; candidates: Account[] };

export async function resolveAccountByHint(
  db: FiniaDb,
  userId: string,
  hint: string | null | undefined
): Promise<AccountResolutionResult> {
  const userAccounts = await listUserAccounts(db, userId);

  if (userAccounts.length === 0) {
    return { status: "NOT_FOUND", candidates: [] };
  }

  if (!hint || !hint.trim()) {
    const def = userAccounts.find((a) => a.isDefault);
    if (def) {
      return { status: "MATCHED", account: def };
    }
    if (userAccounts.length === 1) {
      return { status: "MATCHED", account: userAccounts[0]! };
    }
    return { status: "AMBIGUOUS", candidates: userAccounts };
  }

  const normalizedHint = normalizeText(hint);

  const exact = userAccounts.filter((a) => normalizeText(a.name) === normalizedHint);
  if (exact.length === 1) {
    return { status: "MATCHED", account: exact[0]! };
  }
  if (exact.length > 1) {
    return { status: "AMBIGUOUS", candidates: exact };
  }

  const partial = userAccounts.filter((a) => {
    const normName = normalizeText(a.name);
    return normName.includes(normalizedHint) || normalizedHint.includes(normName);
  });
  if (partial.length === 1) {
    return { status: "MATCHED", account: partial[0]! };
  }
  if (partial.length > 1) {
    return { status: "AMBIGUOUS", candidates: partial };
  }

  return { status: "NOT_FOUND", candidates: userAccounts };
}
