export interface TransactionDraft {
  type: "EXPENSE" | "INCOME";
  amountMinor: number | null;
  description: string | null;
  categoryHint: string | null;
  spaceId: string | null;
  spaceHint: string | null;
  accountId: string | null;
  accountHint: string | null;
  occurredAt: string;
}

export type PendingFlow =
  | { type: "AWAITING_SPACE_NAME" }
  | { type: "AWAITING_INVITE_TOKEN" }
  | { type: "AWAITING_ACCOUNT_CREATE" }
  | { type: "AWAITING_EDIT_AMOUNT"; eventId: string }
  | {
      type: "PENDING_TRANSACTION_DRAFT";
      draft: TransactionDraft;
      awaiting: "amount" | "description" | "space" | "account";
    }
  | {
      type: "AWAITING_IMPORT_TARGET";
      fileName: string;
      format: "CSV" | "OFX";
      content: string;
      spaceId?: string;
    };

export interface UserSessionState {
  activeSpaceId: string | null;
  pendingFlow: PendingFlow | null;
  updatedAt: number;
}

export class SessionStore {
  private readonly store = new Map<number, UserSessionState>();
  private readonly ttlMs: number;

  constructor(ttlMs = 30 * 60 * 1000) {
    this.ttlMs = ttlMs;
  }

  get(telegramUserId: number): UserSessionState {
    const existing = this.store.get(telegramUserId);
    if (!existing) {
      const fresh: UserSessionState = {
        activeSpaceId: null,
        pendingFlow: null,
        updatedAt: Date.now()
      };
      this.store.set(telegramUserId, fresh);
      return fresh;
    }

    if (existing.pendingFlow && Date.now() - existing.updatedAt > this.ttlMs) {
      existing.pendingFlow = null;
    }
    return existing;
  }

  setActiveSpace(telegramUserId: number, spaceId: string): void {
    const session = this.get(telegramUserId);
    session.activeSpaceId = spaceId;
    session.updatedAt = Date.now();
  }

  setPendingFlow(telegramUserId: number, flow: PendingFlow | null): void {
    const session = this.get(telegramUserId);
    session.pendingFlow = flow;
    session.updatedAt = Date.now();
  }

  clear(telegramUserId: number): void {
    this.store.delete(telegramUserId);
  }
}
