import { normalizeText, sha256Hex } from "@finia/shared";

export interface ParsedStatementRow {
  rowIndex: number;
  externalId: string | null;
  fingerprint: string;
  rawDate: string | null;
  amountMinor: number | null; // negativo = despesa/saída, positivo = receita/entrada
  rawDescription: string;
  valid: boolean;
  errorReason: string | null;
}

export interface StatementParseResult {
  format: "CSV" | "OFX";
  rows: ParsedStatementRow[];
  validCount: number;
  invalidCount: number;
  headerError: string | null;
}

/**
 * RN-16 e RN-17:
 * Gera hash SHA-256 contextual incluindo occurrenceSeq para impedir colisão entre
 * duas compras legítimas idênticas no mesmo dia (ex.: dois cafés de R$ 10,00).
 */
export function buildRowFingerprint(params: {
  accountId: string;
  date: string;
  amountMinor: number;
  description: string;
  occurrenceSeq: number;
}): string {
  const normDesc = normalizeText(params.description);
  const payload = `${params.accountId}|${params.date}|${params.amountMinor}|${normDesc}|${params.occurrenceSeq}`;
  return sha256Hex(payload);
}

export function sanitizeStatementDescription(raw: string): string {
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/<\/?user_input>/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}
