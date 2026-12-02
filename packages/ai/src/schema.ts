import { z } from "zod";

export const AiIntentEnum = z.enum([
  "CREATE_EXPENSE",
  "CREATE_INCOME",
  "CREATE_TRANSFER",
  "QUERY_SUMMARY",
  "EDIT_EVENT",
  "CANCEL_EVENT",
  "CLARIFICATION_NEEDED",
  "UNKNOWN"
]);

export type AiIntent = z.infer<typeof AiIntentEnum>;

export const AiTransactionSchema = z.object({
  amount_minor: z
    .number()
    .int()
    .positive()
    .nullable()
    .describe("Valor em centavos. Nulo se não mencionado explicitamente."),
  description: z.string().max(140).nullable(),
  category_hint: z
    .string()
    .nullable()
    .describe("Nome aproximado da categoria mencionada pelo usuário."),
  space_hint: z
    .string()
    .nullable()
    .describe("Nome do espaço mencionado, ex: 'casa', 'pessoal'."),
  account_hint: z
    .string()
    .nullable()
    .describe("Conta ou cartão mencionado, ex: 'nubank', 'carteira'."),
  to_account_hint: z
    .string()
    .nullable()
    .optional()
    .describe("Conta de destino em casos de transferência."),
  date_reference: z
    .string()
    .nullable()
    .describe("Data ISO YYYY-MM-DD ou termo relativo como 'today', 'yesterday'.")
});

export type AiTransaction = z.infer<typeof AiTransactionSchema>;

export const AiQueryFiltersSchema = z.object({
  category_hint: z.string().nullable(),
  space_hint: z.string().nullable(),
  period_start: z.string().nullable(),
  period_end: z.string().nullable()
});

export type AiQueryFilters = z.infer<typeof AiQueryFiltersSchema>;

export const AiExtractionSchema = z.object({
  intent: AiIntentEnum,
  transactions: z.array(AiTransactionSchema),
  query_filters: AiQueryFiltersSchema.nullable(),
  target_reference: z
    .string()
    .nullable()
    .describe("Referência a um gasto anterior em casos de edição/cancelamento."),
  missing_fields: z
    .array(z.string())
    .describe("Lista de campos obrigatórios ausentes na frase do usuário.")
});

export type AiExtraction = z.infer<typeof AiExtractionSchema>;

/**
 * JSON Schema estrito compatível com OpenAI Structured Outputs (`response_format: { type: "json_schema" }`).
 */
export const AI_EXTRACTION_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["intent", "transactions", "query_filters", "target_reference", "missing_fields"],
  properties: {
    intent: {
      type: "string",
      enum: [
        "CREATE_EXPENSE",
        "CREATE_INCOME",
        "CREATE_TRANSFER",
        "QUERY_SUMMARY",
        "EDIT_EVENT",
        "CANCEL_EVENT",
        "CLARIFICATION_NEEDED",
        "UNKNOWN"
      ]
    },
    transactions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "amount_minor",
          "description",
          "category_hint",
          "space_hint",
          "account_hint",
          "to_account_hint",
          "date_reference"
        ],
        properties: {
          amount_minor: { type: ["integer", "null"] },
          description: { type: ["string", "null"] },
          category_hint: { type: ["string", "null"] },
          space_hint: { type: ["string", "null"] },
          account_hint: { type: ["string", "null"] },
          to_account_hint: { type: ["string", "null"] },
          date_reference: { type: ["string", "null"] }
        }
      }
    },
    query_filters: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["category_hint", "space_hint", "period_start", "period_end"],
          properties: {
            category_hint: { type: ["string", "null"] },
            space_hint: { type: ["string", "null"] },
            period_start: { type: ["string", "null"] },
            period_end: { type: ["string", "null"] }
          }
        }
      ]
    },
    target_reference: { type: ["string", "null"] },
    missing_fields: {
      type: "array",
      items: { type: "string" }
    }
  }
} as const;
