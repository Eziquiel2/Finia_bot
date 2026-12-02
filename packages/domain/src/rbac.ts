import { and, eq } from "drizzle-orm";
import {
  accounts,
  memberships,
  spaces,
  type Account,
  type FinancialEvent,
  type Membership,
  type MembershipRole,
  type Space
} from "@finia/database";
import { AuthorizationError, NotFoundError } from "@finia/shared";
import type { DbOrTx } from "./audit.js";

export interface SpaceAccessContext {
  space: Space;
  membership: Membership | null;
  role: MembershipRole;
  isPersonalOwner: boolean;
}

/**
 * Resolve e valida o acesso de um usuário a um espaço (RF-10, RN-03, RN-05).
 * Garante isolamento absoluto de espaços pessoais.
 */
export async function assertCanViewSpace(
  db: DbOrTx,
  userId: string,
  spaceId: string
): Promise<SpaceAccessContext> {
  const [space] = await db.select().from(spaces).where(eq(spaces.id, spaceId)).limit(1);

  if (!space) {
    // Não vaza existência/detalhes de espaços privados de terceiros
    throw new AuthorizationError("Você não tem acesso a este espaço.");
  }

  if (space.type === "PERSONAL") {
    if (space.ownerId !== userId) {
      throw new AuthorizationError("Acesso negado: espaço pessoal é estritamente privado.");
    }
    const [membership] = await db
      .select()
      .from(memberships)
      .where(and(eq(memberships.spaceId, spaceId), eq(memberships.userId, userId)))
      .limit(1);

    return {
      space,
      membership: membership ?? null,
      role: "ADMIN",
      isPersonalOwner: true
    };
  }

  const [membership] = await db
    .select()
    .from(memberships)
    .where(and(eq(memberships.spaceId, spaceId), eq(memberships.userId, userId)))
    .limit(1);

  if (!membership) {
    throw new AuthorizationError("Acesso negado: você não é membro deste espaço compartilhado.");
  }

  return {
    space,
    membership,
    role: membership.role,
    isPersonalOwner: false
  };
}

export async function assertCanCreateEvent(
  db: DbOrTx,
  userId: string,
  spaceId: string
): Promise<SpaceAccessContext> {
  return assertCanViewSpace(db, userId, spaceId);
}

/**
 * Matriz RBAC (specs.md 2.2):
 * - Editar / cancelar lançamento próprio: Sim (Pessoal, Admin, Participante)
 * - Editar / cancelar lançamento de outro membro: Sim (Admin), Não (Participante)
 */
export async function assertCanModifyEvent(
  db: DbOrTx,
  userId: string,
  event: Pick<FinancialEvent, "id" | "spaceId" | "createdBy">
): Promise<SpaceAccessContext> {
  const access = await assertCanViewSpace(db, userId, event.spaceId);

  if (event.createdBy === userId) {
    return access;
  }

  if (access.space.type === "SHARED" && access.role === "ADMIN") {
    return access;
  }

  throw new AuthorizationError(
    "Acesso negado: apenas administradores do espaço podem editar ou cancelar lançamentos de outros membros."
  );
}

/**
 * Matriz RBAC (specs.md 2.2):
 * - Importar extrato CSV/OFX: Sim (Pessoal, Shared Admin), Não (Shared Member)
 */
export async function assertCanImportStatements(
  db: DbOrTx,
  userId: string,
  spaceId: string
): Promise<SpaceAccessContext> {
  const access = await assertCanViewSpace(db, userId, spaceId);

  if (access.space.type === "PERSONAL" && access.isPersonalOwner) {
    return access;
  }

  if (access.space.type === "SHARED" && access.role === "ADMIN") {
    return access;
  }

  throw new AuthorizationError(
    "Acesso negado: apenas o proprietário ou administrador do espaço pode importar extratos."
  );
}

/**
 * Matriz RBAC (specs.md 2.2):
 * - Gerar convites e remover membros: Sim apenas para Admin de espaço compartilhado.
 */
export async function assertCanManageMembers(
  db: DbOrTx,
  userId: string,
  spaceId: string
): Promise<SpaceAccessContext> {
  const access = await assertCanViewSpace(db, userId, spaceId);

  if (access.space.type !== "SHARED") {
    throw new AuthorizationError("Espaços pessoais não suportam gerenciamento de membros.");
  }

  if (access.role !== "ADMIN") {
    throw new AuthorizationError(
      "Acesso negado: apenas administradores do espaço compartilhado podem gerenciar membros e convites."
    );
  }

  return access;
}

/**
 * Valida se um usuário pode usar/consultar uma conta financeira (RN-03, RN-14).
 * Contas pertencentes a outro usuário são estritamente inacessíveis.
 */
export async function assertCanUseAccount(
  db: DbOrTx,
  userId: string,
  accountId: string
): Promise<Account> {
  const [account] = await db.select().from(accounts).where(eq(accounts.id, accountId)).limit(1);

  if (!account) {
    throw new NotFoundError("Conta financeira não encontrada.");
  }

  if (account.userId === userId) {
    return account;
  }

  throw new AuthorizationError("Acesso negado: esta conta pertence a outro usuário.");
}
