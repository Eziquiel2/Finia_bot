import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  invitations,
  memberships,
  spaces,
  users,
  type FiniaDb,
  type Invitation,
  type MembershipRole,
  type Space
} from "@finia/database";
import {
  AuthorizationError,
  ConflictError,
  NotFoundError,
  ValidationError,
  normalizeText
} from "@finia/shared";
import { recordAuditLog } from "./audit.js";
import { assertCanManageMembers, assertCanViewSpace } from "./rbac.js";

export interface UserSpaceSummary {
  space: Space;
  role: MembershipRole;
}

export async function createSharedSpace(
  db: FiniaDb,
  input: { userId: string; name: string }
): Promise<Space> {
  const name = input.name.trim();
  if (name.length < 2 || name.length > 120) {
    throw new ValidationError("O nome do espaço deve ter entre 2 e 120 caracteres.");
  }

  return db.transaction(async (tx) => {
    const [space] = await tx
      .insert(spaces)
      .values({
        name,
        type: "SHARED",
        ownerId: input.userId
      })
      .returning();

    if (!space) {
      throw new Error("Falha ao criar espaço compartilhado.");
    }

    await tx.insert(memberships).values({
      spaceId: space.id,
      userId: input.userId,
      role: "ADMIN"
    });

    await recordAuditLog(tx, {
      entityType: "space",
      entityId: space.id,
      action: "SPACE_CREATED",
      actorId: input.userId,
      afterState: { name: space.name, type: space.type }
    });

    return space;
  });
}

export async function listUserSpaces(db: FiniaDb, userId: string): Promise<UserSpaceSummary[]> {
  const rows = await db
    .select({
      space: spaces,
      role: memberships.role
    })
    .from(memberships)
    .innerJoin(spaces, eq(memberships.spaceId, spaces.id))
    .where(eq(memberships.userId, userId));

  return rows;
}

export async function createSpaceInvitation(
  db: FiniaDb,
  input: { actorUserId: string; spaceId: string; expiresInHours?: number; expiresAt?: Date }
): Promise<Invitation> {
  await assertCanManageMembers(db, input.actorUserId, input.spaceId);

  const hours = input.expiresInHours ?? 48;
  const expiresAt = input.expiresAt ?? new Date(Date.now() + hours * 60 * 60 * 1000);
  const token = randomBytes(16).toString("hex");

  return db.transaction(async (tx) => {
    const [invitation] = await tx
      .insert(invitations)
      .values({
        spaceId: input.spaceId,
        token,
        createdBy: input.actorUserId,
        expiresAt
      })
      .returning();

    if (!invitation) {
      throw new Error("Falha ao criar convite.");
    }

    await recordAuditLog(tx, {
      entityType: "invitation",
      entityId: invitation.id,
      action: "INVITATION_CREATED",
      actorId: input.actorUserId,
      afterState: {
        spaceId: invitation.spaceId,
        expiresAt: invitation.expiresAt.toISOString()
      }
    });

    return invitation;
  });
}

export async function acceptSpaceInvitation(
  db: FiniaDb,
  input: { userId: string; token: string; now?: Date }
): Promise<{ space: Space; role: MembershipRole }> {
  const token = input.token.trim();
  if (!token) {
    throw new ValidationError("Token de convite inválido.");
  }

  const now = input.now ?? new Date();

  return db.transaction(async (tx) => {
    const [invitation] = await tx
      .select()
      .from(invitations)
      .where(eq(invitations.token, token))
      .limit(1);

    if (!invitation) {
      throw new NotFoundError("Convite não encontrado.");
    }
    if (invitation.revokedAt) {
      throw new ValidationError("Este convite foi revogado.");
    }
    if (invitation.usedAt) {
      throw new ValidationError("Este convite já foi utilizado.");
    }
    if (invitation.expiresAt.getTime() <= now.getTime()) {
      throw new ValidationError("Este convite está expirado.");
    }

    const [space] = await tx
      .select()
      .from(spaces)
      .where(eq(spaces.id, invitation.spaceId))
      .limit(1);

    if (!space || space.type !== "SHARED") {
      throw new NotFoundError("Espaço compartilhado não encontrado.");
    }

    const [existingMembership] = await tx
      .select()
      .from(memberships)
      .where(and(eq(memberships.spaceId, space.id), eq(memberships.userId, input.userId)))
      .limit(1);

    if (existingMembership) {
      throw new ConflictError("Você já é membro deste espaço.");
    }

    await tx.insert(memberships).values({
      spaceId: space.id,
      userId: input.userId,
      role: "MEMBER"
    });

    await tx
      .update(invitations)
      .set({
        usedAt: now,
        usedBy: input.userId
      })
      .where(eq(invitations.id, invitation.id));

    await recordAuditLog(tx, {
      entityType: "space",
      entityId: space.id,
      action: "MEMBER_JOINED",
      actorId: input.userId,
      afterState: { invitationId: invitation.id, role: "MEMBER" }
    });

    return { space, role: "MEMBER" as const };
  });
}

export async function revokeSpaceInvitation(
  db: FiniaDb,
  input: { actorUserId: string; invitationId: string }
): Promise<Invitation> {
  const [invitation] = await db
    .select()
    .from(invitations)
    .where(eq(invitations.id, input.invitationId))
    .limit(1);

  if (!invitation) {
    throw new NotFoundError("Convite não encontrado.");
  }

  await assertCanManageMembers(db, input.actorUserId, invitation.spaceId);

  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(invitations)
      .set({ revokedAt: new Date() })
      .where(eq(invitations.id, invitation.id))
      .returning();

    if (!updated) {
      throw new NotFoundError("Convite não encontrado.");
    }

    await recordAuditLog(tx, {
      entityType: "invitation",
      entityId: updated.id,
      action: "INVITATION_REVOKED",
      actorId: input.actorUserId
    });

    return updated;
  });
}

export async function removeSpaceMember(
  db: FiniaDb,
  input: { actorUserId: string; spaceId: string; targetUserId: string }
): Promise<void> {
  const access = await assertCanViewSpace(db, input.actorUserId, input.spaceId);

  if (access.space.type !== "SHARED") {
    throw new AuthorizationError("Não é possível remover membros de um espaço pessoal.");
  }

  const isSelfLeave = input.actorUserId === input.targetUserId;
  if (!isSelfLeave && access.role !== "ADMIN") {
    throw new AuthorizationError(
      "Acesso negado: apenas administradores podem remover outros membros."
    );
  }

  if (input.targetUserId === access.space.ownerId) {
    throw new ValidationError("O criador/proprietário do espaço não pode ser removido.");
  }

  await db.transaction(async (tx) => {
    const deleted = await tx
      .delete(memberships)
      .where(
        and(eq(memberships.spaceId, input.spaceId), eq(memberships.userId, input.targetUserId))
      )
      .returning();

    if (deleted.length === 0) {
      throw new NotFoundError("Membro não encontrado neste espaço.");
    }

    await recordAuditLog(tx, {
      entityType: "space",
      entityId: input.spaceId,
      action: isSelfLeave ? "MEMBER_LEFT" : "MEMBER_REMOVED",
      actorId: input.actorUserId,
      beforeState: { targetUserId: input.targetUserId, role: deleted[0]?.role }
    });
  });
}

export async function listSpaceMembers(
  db: FiniaDb,
  input: { actorUserId: string; spaceId: string }
): Promise<Array<{ userId: string; name: string; role: MembershipRole; joinedAt: Date }>> {
  await assertCanViewSpace(db, input.actorUserId, input.spaceId);

  return db
    .select({
      userId: users.id,
      name: users.name,
      role: memberships.role,
      joinedAt: memberships.joinedAt
    })
    .from(memberships)
    .innerJoin(users, eq(memberships.userId, users.id))
    .where(eq(memberships.spaceId, input.spaceId));
}

export type SpaceResolutionResult =
  | { status: "MATCHED"; space: Space; role: MembershipRole }
  | { status: "AMBIGUOUS"; candidates: UserSpaceSummary[] }
  | { status: "NOT_FOUND"; candidates: UserSpaceSummary[] };

/**
 * Resolve space_hint de forma determinística (case-insensitive, sem acentos).
 * Se houver mais de um espaço compatível, retorna AMBIGUOUS para decisão humana (CT-04).
 */
export async function resolveSpaceByHint(
  db: FiniaDb,
  userId: string,
  hint: string | null | undefined
): Promise<SpaceResolutionResult> {
  const userSpaces = await listUserSpaces(db, userId);

  if (!hint || !hint.trim()) {
    const personal = userSpaces.find((s) => s.space.type === "PERSONAL");
    if (personal) {
      return { status: "MATCHED", space: personal.space, role: personal.role };
    }
    return { status: "NOT_FOUND", candidates: userSpaces };
  }

  const normalizedHint = normalizeText(hint);

  // 1. Match exato
  const exact = userSpaces.filter((s) => normalizeText(s.space.name) === normalizedHint);
  if (exact.length === 1) {
    return { status: "MATCHED", space: exact[0]!.space, role: exact[0]!.role };
  }
  if (exact.length > 1) {
    return { status: "AMBIGUOUS", candidates: exact };
  }

  // 2. Match por palavra/substring
  const partial = userSpaces.filter((s) => {
    const normName = normalizeText(s.space.name);
    return normName.includes(normalizedHint) || normalizedHint.includes(normName);
  });

  if (partial.length === 1) {
    return { status: "MATCHED", space: partial[0]!.space, role: partial[0]!.role };
  }
  if (partial.length > 1) {
    return { status: "AMBIGUOUS", candidates: partial };
  }

  return { status: "NOT_FOUND", candidates: userSpaces };
}
