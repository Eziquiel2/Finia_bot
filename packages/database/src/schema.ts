import {
  bigint,
  boolean,
  char,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar
} from "drizzle-orm/pg-core";

// ============================================================
// Enums
// ============================================================

export const spaceTypeEnum = pgEnum("space_type", ["PERSONAL", "SHARED"]);
export const membershipRoleEnum = pgEnum("membership_role", ["ADMIN", "MEMBER"]);
export const accountTypeEnum = pgEnum("account_type", [
  "CHECKING",
  "WALLET",
  "CREDIT_CARD",
  "SAVINGS"
]);
export const categoryTypeEnum = pgEnum("category_type", ["EXPENSE", "INCOME"]);
export const financialEventTypeEnum = pgEnum("financial_event_type", [
  "EXPENSE",
  "INCOME",
  "TRANSFER",
  "ADJUSTMENT"
]);
export const eventSourceEnum = pgEnum("event_source", [
  "TELEGRAM_TEXT",
  "CSV_IMPORT",
  "OFX_IMPORT",
  "MANUAL_EDIT"
]);
export const eventStatusEnum = pgEnum("event_status", ["ACTIVE", "CANCELLED"]);
export const importFormatEnum = pgEnum("import_format", ["CSV", "OFX"]);
export const importBatchStatusEnum = pgEnum("import_batch_status", [
  "STAGING",
  "CONFIRMED",
  "CANCELLED"
]);
export const importRowClassificationEnum = pgEnum("import_row_classification", [
  "NEW",
  "DUPLICATE",
  "AMBIGUOUS",
  "INVALID"
]);
export const importRowDecisionEnum = pgEnum("import_row_decision", [
  "APPROVE",
  "IGNORE",
  "LINK_EXISTING",
  "PENDING"
]);
export const reconciliationMatchTypeEnum = pgEnum("reconciliation_match_type", [
  "EXACT_EXTERNAL_ID",
  "USER_CONFIRMED_MANUAL"
]);

// ============================================================
// Identity & Spaces
// ============================================================

export const users = pgTable("users", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: varchar("name", { length: 140 }).notNull(),
  timezone: varchar("timezone", { length: 64 }).notNull().default("America/Sao_Paulo"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
});

export const telegramIdentities = pgTable(
  "telegram_identities",
  {
    telegramUserId: bigint("telegram_user_id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    username: varchar("username", { length: 120 }),
    firstName: varchar("first_name", { length: 140 }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [uniqueIndex("telegram_identities_user_id_uidx").on(table.userId)]
);

export const spaces = pgTable(
  "spaces",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: varchar("name", { length: 120 }).notNull(),
    type: spaceTypeEnum("type").notNull(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [index("spaces_owner_id_idx").on(table.ownerId)]
);

export const memberships = pgTable(
  "memberships",
  {
    spaceId: uuid("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: membershipRoleEnum("role").notNull(),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    primaryKey({ columns: [table.spaceId, table.userId] }),
    index("memberships_user_id_idx").on(table.userId)
  ]
);

export const invitations = pgTable(
  "invitations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    spaceId: uuid("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    token: varchar("token", { length: 128 }).notNull().unique(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    usedBy: uuid("used_by").references(() => users.id, { onDelete: "set null" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [index("invitations_space_id_idx").on(table.spaceId)]
);

// ============================================================
// Accounts & Categories
// ============================================================

export const accounts = pgTable(
  "accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    spaceId: uuid("space_id").references(() => spaces.id, { onDelete: "set null" }),
    name: varchar("name", { length: 120 }).notNull(),
    type: accountTypeEnum("type").notNull(),
    initialBalanceMinor: bigint("initial_balance_minor", { mode: "number" }),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    index("accounts_user_id_idx").on(table.userId),
    index("accounts_space_id_idx").on(table.spaceId)
  ]
);

export const categories = pgTable(
  "categories",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    spaceId: uuid("space_id").references(() => spaces.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 100 }).notNull(),
    type: categoryTypeEnum("type").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    index("categories_space_id_idx").on(table.spaceId),
    uniqueIndex("categories_space_name_type_uidx").on(table.spaceId, table.name, table.type)
  ]
);

// ============================================================
// Financial Ledger (Double-entry inspired postings & allocations)
// ============================================================

export const financialEvents = pgTable(
  "financial_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    spaceId: uuid("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    categoryId: uuid("category_id").references(() => categories.id, { onDelete: "set null" }),
    type: financialEventTypeEnum("type").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: char("currency", { length: 3 }).notNull().default("BRL"),
    description: text("description").notNull(),
    occurredAt: date("occurred_at", { mode: "string" }).notNull(),
    source: eventSourceEnum("source").notNull(),
    status: eventStatusEnum("status").notNull().default("ACTIVE"),
    externalId: varchar("external_id", { length: 255 }),
    fingerprint: varchar("fingerprint", { length: 128 }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    index("financial_events_space_occurred_idx").on(table.spaceId, table.occurredAt),
    index("financial_events_space_status_idx").on(table.spaceId, table.status),
    index("financial_events_external_id_idx").on(table.externalId),
    index("financial_events_fingerprint_idx").on(table.fingerprint)
  ]
);

export const accountPostings = pgTable(
  "account_postings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => financialEvents.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "restrict" }),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    index("account_postings_account_id_idx").on(table.accountId),
    index("account_postings_event_id_idx").on(table.eventId)
  ]
);

export const expenseAllocations = pgTable(
  "expense_allocations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => financialEvents.id, { onDelete: "cascade" }),
    spaceId: uuid("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    index("expense_allocations_space_id_idx").on(table.spaceId),
    index("expense_allocations_event_id_idx").on(table.eventId)
  ]
);

// ============================================================
// Imports, Staging & Reconciliation
// ============================================================

export const importBatches = pgTable(
  "import_batches",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    spaceId: uuid("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "restrict" }),
    uploadedBy: uuid("uploaded_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    fileName: varchar("file_name", { length: 255 }).notNull(),
    fileHash: varchar("file_hash", { length: 128 }).notNull(),
    format: importFormatEnum("format").notNull(),
    status: importBatchStatusEnum("status").notNull().default("STAGING"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true })
  },
  (table) => [
    index("import_batches_space_id_idx").on(table.spaceId),
    index("import_batches_account_id_idx").on(table.accountId),
    index("import_batches_status_idx").on(table.status)
  ]
);

export const importRows = pgTable(
  "import_rows",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    batchId: uuid("batch_id")
      .notNull()
      .references(() => importBatches.id, { onDelete: "cascade" }),
    rowIndex: integer("row_index").notNull(),
    externalId: varchar("external_id", { length: 255 }),
    fingerprint: varchar("fingerprint", { length: 128 }).notNull(),
    rawDate: date("raw_date", { mode: "string" }),
    amountMinor: bigint("amount_minor", { mode: "number" }),
    rawDescription: text("raw_description").notNull(),
    errorReason: text("error_reason"),
    classification: importRowClassificationEnum("classification").notNull(),
    userDecision: importRowDecisionEnum("user_decision").notNull().default("PENDING"),
    matchedEventId: uuid("matched_event_id").references(() => financialEvents.id, {
      onDelete: "set null"
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [index("import_rows_batch_id_idx").on(table.batchId)]
);

export const reconciliationMatches = pgTable(
  "reconciliation_matches",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => financialEvents.id, { onDelete: "cascade" }),
    importRowId: uuid("import_row_id")
      .notNull()
      .references(() => importRows.id, { onDelete: "cascade" }),
    matchType: reconciliationMatchTypeEnum("match_type").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    uniqueIndex("reconciliation_matches_import_row_uidx").on(table.importRowId),
    index("reconciliation_matches_event_id_idx").on(table.eventId)
  ]
);

// ============================================================
// Budgets (P1 - RF-11)
// ============================================================

export const budgets = pgTable(
  "budgets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    spaceId: uuid("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    categoryId: uuid("category_id")
      .notNull()
      .references(() => categories.id, { onDelete: "cascade" }),
    limitMinor: bigint("limit_minor", { mode: "number" }).notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [uniqueIndex("budgets_space_category_uidx").on(table.spaceId, table.categoryId)]
);

// ============================================================
// Idempotency & Audit Logs
// ============================================================

export const telegramUpdates = pgTable("telegram_updates", {
  updateId: bigint("update_id", { mode: "number" }).primaryKey(),
  processedAt: timestamp("processed_at", { withTimezone: true }).notNull().defaultNow()
});

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    entityType: varchar("entity_type", { length: 80 }).notNull(),
    entityId: uuid("entity_id").notNull(),
    action: varchar("action", { length: 80 }).notNull(),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    beforeState: jsonb("before_state"),
    afterState: jsonb("after_state"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    index("audit_logs_entity_idx").on(table.entityType, table.entityId),
    index("audit_logs_actor_id_idx").on(table.actorId)
  ]
);

// ============================================================
// Inferred TypeScript Types
// ============================================================

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type TelegramIdentity = typeof telegramIdentities.$inferSelect;
export type Space = typeof spaces.$inferSelect;
export type SpaceType = Space["type"];
export type Membership = typeof memberships.$inferSelect;
export type MembershipRole = Membership["role"];
export type Invitation = typeof invitations.$inferSelect;
export type Account = typeof accounts.$inferSelect;
export type AccountType = Account["type"];
export type Category = typeof categories.$inferSelect;
export type CategoryType = Category["type"];
export type FinancialEvent = typeof financialEvents.$inferSelect;
export type FinancialEventType = FinancialEvent["type"];
export type EventSource = FinancialEvent["source"];
export type EventStatus = FinancialEvent["status"];
export type AccountPosting = typeof accountPostings.$inferSelect;
export type ExpenseAllocation = typeof expenseAllocations.$inferSelect;
export type ImportBatch = typeof importBatches.$inferSelect;
export type ImportFormat = ImportBatch["format"];
export type ImportBatchStatus = ImportBatch["status"];
export type ImportRow = typeof importRows.$inferSelect;
export type ImportRowClassification = ImportRow["classification"];
export type ImportRowDecision = ImportRow["userDecision"];
export type ReconciliationMatch = typeof reconciliationMatches.$inferSelect;
export type Budget = typeof budgets.$inferSelect;
export type TelegramUpdate = typeof telegramUpdates.$inferSelect;
export type AuditLog = typeof auditLogs.$inferSelect;
