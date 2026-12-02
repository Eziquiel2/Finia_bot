import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseConnection } from "@finia/database";
import {
  assertCanImportStatements,
  assertCanManageMembers,
  assertCanModifyEvent,
  assertCanUseAccount,
  assertCanViewSpace,
  acceptSpaceInvitation,
  createAccount,
  createCustomCategory,
  createSharedSpace,
  createSpaceInvitation,
  ensureUserOnboarded,
  listCategories,
  listUserAccounts,
  listUserSpaces,
  removeSpaceMember,
  resolveCategoryByHint,
  resolveSpaceByHint
} from "@finia/domain";
import { AuthorizationError, ValidationError } from "@finia/shared";
import { setupTestDb } from "../helpers/test-db.js";

describe("Fase 3: Identidade, Espaços Compartilhados, RBAC, Contas e Categorias (T-06 a T-09)", () => {
  let conn: DatabaseConnection;

  beforeEach(async () => {
    if (conn) await conn.close();
    conn = await setupTestDb();
  });

  afterAll(async () => {
    if (conn) await conn.close();
  });

  it("T-06: Onboarding cria usuário, espaço pessoal e conta Carteira de forma idempotente", async () => {
    const first = await ensureUserOnboarded(conn.db, {
      telegramUserId: 10001,
      firstName: "Ana",
      username: "ana_finia"
    });

    expect(first.isNewUser).toBe(true);
    expect(first.personalSpace.type).toBe("PERSONAL");
    expect(first.defaultAccount.name).toBe("Carteira");
    expect(first.defaultAccount.initialBalanceMinor).toBeNull();

    // Segundo acesso com @username alterado mantém o mesmo user_id (RN-01)
    const second = await ensureUserOnboarded(conn.db, {
      telegramUserId: 10001,
      firstName: "Ana",
      username: "ana_novo_handle"
    });

    expect(second.isNewUser).toBe(false);
    expect(second.user.id).toBe(first.user.id);
    expect(second.personalSpace.id).toBe(first.personalSpace.id);
    expect(second.identity.username).toBe("ana_novo_handle");
  });

  it("T-07: Espaços compartilhados, convites expirados/usados e revogação imediata de membros", async () => {
    const alice = await ensureUserOnboarded(conn.db, { telegramUserId: 20001, firstName: "Alice" });
    const bob = await ensureUserOnboarded(conn.db, { telegramUserId: 20002, firstName: "Bob" });
    const carol = await ensureUserOnboarded(conn.db, { telegramUserId: 20003, firstName: "Carol" });

    const casa = await createSharedSpace(conn.db, { userId: alice.user.id, name: "Casa" });

    // Convite expirado é rejeitado
    const expiredInvite = await createSpaceInvitation(conn.db, {
      actorUserId: alice.user.id,
      spaceId: casa.id,
      expiresAt: new Date(Date.now() - 10_000)
    });
    await expect(
      acceptSpaceInvitation(conn.db, { userId: bob.user.id, token: expiredInvite.token })
    ).rejects.toThrow(ValidationError);

    // Convite válido aceito por Bob
    const validInvite = await createSpaceInvitation(conn.db, {
      actorUserId: alice.user.id,
      spaceId: casa.id
    });
    const joined = await acceptSpaceInvitation(conn.db, {
      userId: bob.user.id,
      token: validInvite.token
    });
    expect(joined.space.id).toBe(casa.id);
    expect(joined.role).toBe("MEMBER");

    // Reutilização do mesmo convite por Carol é rejeitada
    await expect(
      acceptSpaceInvitation(conn.db, { userId: carol.user.id, token: validInvite.token })
    ).rejects.toThrow(ValidationError);

    // Remoção de Bob revoga acesso imediatamente (RN-04)
    await removeSpaceMember(conn.db, {
      actorUserId: alice.user.id,
      spaceId: casa.id,
      targetUserId: bob.user.id
    });
    await expect(assertCanViewSpace(conn.db, bob.user.id, casa.id)).rejects.toThrow(
      AuthorizationError
    );

    const bobSpaces = await listUserSpaces(conn.db, bob.user.id);
    expect(bobSpaces.map((s) => s.space.id)).not.toContain(casa.id);
  });

  it("T-08 / CT-02: Isolamento total de espaço pessoal e matriz RBAC em espaço compartilhado", async () => {
    const alice = await ensureUserOnboarded(conn.db, { telegramUserId: 30001, firstName: "Alice" });
    const bob = await ensureUserOnboarded(conn.db, { telegramUserId: 30002, firstName: "Bob" });

    const casa = await createSharedSpace(conn.db, { userId: alice.user.id, name: "Casa" });
    const invite = await createSpaceInvitation(conn.db, {
      actorUserId: alice.user.id,
      spaceId: casa.id
    });
    await acceptSpaceInvitation(conn.db, { userId: bob.user.id, token: invite.token });

    // CT-02: Bob NÃO pode acessar espaço pessoal nem conta pessoal de Alice
    await expect(
      assertCanViewSpace(conn.db, bob.user.id, alice.personalSpace.id)
    ).rejects.toThrow(AuthorizationError);
    await expect(
      assertCanUseAccount(conn.db, bob.user.id, alice.defaultAccount.id)
    ).rejects.toThrow(AuthorizationError);

    // Matriz RBAC: Bob (MEMBER) pode visualizar espaço compartilhado e modificar evento próprio
    await expect(assertCanViewSpace(conn.db, bob.user.id, casa.id)).resolves.toBeTruthy();
    await expect(
      assertCanModifyEvent(conn.db, bob.user.id, {
        id: "00000000-0000-0000-0000-000000000001",
        spaceId: casa.id,
        createdBy: bob.user.id
      })
    ).resolves.toBeTruthy();

    // Matriz RBAC: Bob (MEMBER) NÃO pode modificar evento de Alice, nem importar extrato, nem gerenciar membros
    await expect(
      assertCanModifyEvent(conn.db, bob.user.id, {
        id: "00000000-0000-0000-0000-000000000002",
        spaceId: casa.id,
        createdBy: alice.user.id
      })
    ).rejects.toThrow(AuthorizationError);

    await expect(assertCanImportStatements(conn.db, bob.user.id, casa.id)).rejects.toThrow(
      AuthorizationError
    );
    await expect(assertCanManageMembers(conn.db, bob.user.id, casa.id)).rejects.toThrow(
      AuthorizationError
    );

    // Matriz RBAC: Alice (ADMIN) pode modificar evento de Bob, importar extratos e gerenciar membros
    await expect(
      assertCanModifyEvent(conn.db, alice.user.id, {
        id: "00000000-0000-0000-0000-000000000001",
        spaceId: casa.id,
        createdBy: bob.user.id
      })
    ).resolves.toBeTruthy();
    await expect(assertCanImportStatements(conn.db, alice.user.id, casa.id)).resolves.toBeTruthy();
    await expect(assertCanManageMembers(conn.db, alice.user.id, casa.id)).resolves.toBeTruthy();
  });

  it("T-09: Gestão de contas, categorias globais/personalizadas e resolução de ambiguidade", async () => {
    const alice = await ensureUserOnboarded(conn.db, { telegramUserId: 40001, firstName: "Alice" });
    const nubank = await createAccount(conn.db, {
      userId: alice.user.id,
      name: "Nubank",
      type: "CHECKING",
      initialBalanceMinor: 150000
    });
    const itau = await createAccount(conn.db, {
      userId: alice.user.id,
      name: "Itaú",
      type: "SAVINGS"
    });

    const accounts = await listUserAccounts(conn.db, alice.user.id);
    expect(accounts.map((a) => a.name)).toEqual(expect.arrayContaining(["Carteira", "Nubank", "Itaú"]));
    expect(nubank.initialBalanceMinor).toBe(150000);
    expect(itau.initialBalanceMinor).toBeNull();

    await createCustomCategory(conn.db, {
      userId: alice.user.id,
      spaceId: alice.personalSpace.id,
      name: "Pets",
      type: "EXPENSE"
    });

    const cats = await listCategories(conn.db, {
      userId: alice.user.id,
      spaceId: alice.personalSpace.id,
      type: "EXPENSE"
    });
    expect(cats.some((c) => c.name === "Alimentação")).toBe(true);
    expect(cats.some((c) => c.name === "Pets")).toBe(true);

    const resolvedFood = await resolveCategoryByHint(conn.db, {
      userId: alice.user.id,
      spaceId: alice.personalSpace.id,
      hint: "almoço",
      type: "EXPENSE"
    });
    expect(resolvedFood?.name).toBe("Alimentação");

    // Dois espaços compatíveis com "casa" -> AMBIGUOUS
    await createSharedSpace(conn.db, { userId: alice.user.id, name: "Casa Praia" });
    await createSharedSpace(conn.db, { userId: alice.user.id, name: "Casa SP" });
    const amb = await resolveSpaceByHint(conn.db, alice.user.id, "casa");
    expect(amb.status).toBe("AMBIGUOUS");
  });
});
