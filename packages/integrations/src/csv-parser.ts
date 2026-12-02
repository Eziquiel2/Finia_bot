import {
  normalizeText,
  parseFlexibleDateToIso,
  parseMoneyToMinor,
  sha256Hex
} from "@finia/shared";
import {
  buildRowFingerprint,
  sanitizeStatementDescription,
  type ParsedStatementRow,
  type StatementParseResult
} from "./types.js";

const DATE_HEADERS = new Set(["data", "date", "dt", "data_lancamento", "data lancamento"]);
const AMOUNT_HEADERS = new Set(["valor", "amount", "value", "quantia", "valor_brl", "valor (brl)"]);
const DESC_HEADERS = new Set([
  "descricao",
  "description",
  "historico",
  "memo",
  "lancamento",
  "estabelecimento",
  "titulo"
]);
const ID_HEADERS = new Set(["id", "fitid", "external_id", "identificador"]);

function detectDelimiter(headerLine: string): ";" | "," {
  let semicolons = 0;
  let commas = 0;
  let inQuotes = false;

  for (const ch of headerLine) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch === ";") semicolons += 1;
    else if (!inQuotes && ch === ",") commas += 1;
  }

  return semicolons >= commas ? ";" : ",";
}

function splitCsvLine(line: string, delimiter: ";" | ","): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

/**
 * T-18 (RF-08, RN-16, RN-17, CT-07):
 * Parser CSV tolerante com suporte a `;` e `,`, datas DD/MM/YYYY ou YYYY-MM-DD,
 * valores monetários BR/internacional em centavos e fingerprint com índice de ocorrência.
 */
export function parseCsvStatement(content: string, accountId: string): StatementParseResult {
  const cleanedContent = content.replace(/^\uFEFF/, "");
  const rawLines = cleanedContent
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (rawLines.length < 2) {
    return {
      format: "CSV",
      rows: [],
      validCount: 0,
      invalidCount: 0,
      headerError: "Arquivo CSV vazio ou sem linhas de movimentação."
    };
  }

  const headerLine = rawLines[0]!;
  const delimiter = detectDelimiter(headerLine);
  const headers = splitCsvLine(headerLine, delimiter).map(normalizeText);

  const dateCol = headers.findIndex((h) => DATE_HEADERS.has(h));
  const amountCol = headers.findIndex((h) => AMOUNT_HEADERS.has(h));
  const descCol = headers.findIndex((h) => DESC_HEADERS.has(h));
  const idCol = headers.findIndex((h) => ID_HEADERS.has(h));

  const missingHeaders: string[] = [];
  if (dateCol === -1) missingHeaders.push("data");
  if (amountCol === -1) missingHeaders.push("valor");
  if (descCol === -1) missingHeaders.push("descricao");

  if (missingHeaders.length > 0) {
    return {
      format: "CSV",
      rows: [],
      validCount: 0,
      invalidCount: 0,
      headerError: `Colunas obrigatórias ausentes no cabeçalho CSV: ${missingHeaders.join(", ")}.`
    };
  }

  const rows: ParsedStatementRow[] = [];
  const occurrenceCounter = new Map<string, number>();

  for (let i = 1; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    const cols = splitCsvLine(line, delimiter);
    const rowIndex = i; // 1-based data row index (line i+1 in file)

    const rawDateCell = cols[dateCol] ?? "";
    const rawAmountCell = cols[amountCol] ?? "";
    const rawDescCell = cols[descCol] ?? "";
    const rawIdCell = idCol >= 0 ? cols[idCol] ?? "" : "";

    const description = sanitizeStatementDescription(rawDescCell);
    const rawDate = rawDateCell ? parseFlexibleDateToIso(rawDateCell) : null;
    const amountMinor = rawAmountCell ? parseMoneyToMinor(rawAmountCell) : null;
    const externalId = rawIdCell.trim() ? rawIdCell.trim().slice(0, 255) : null;

    const errors: string[] = [];
    if (cols.length < Math.max(dateCol, amountCol, descCol) + 1) {
      errors.push("Número insuficiente de colunas na linha");
    }
    if (!rawDate) errors.push(`Data inválida ("${rawDateCell}")`);
    if (amountMinor === null || amountMinor === 0) {
      errors.push(`Valor inválido ("${rawAmountCell}")`);
    }
    if (!description) errors.push("Descrição ausente");

    if (errors.length > 0) {
      rows.push({
        rowIndex,
        externalId,
        fingerprint: sha256Hex(`${accountId}|INVALID|${rowIndex}|${line}`),
        rawDate,
        amountMinor,
        rawDescription: description || "(Linha inválida)",
        valid: false,
        errorReason: errors.join("; ")
      });
      continue;
    }

    const baseKey = `${rawDate}|${amountMinor}|${normalizeText(description)}`;
    const seq = (occurrenceCounter.get(baseKey) ?? 0) + 1;
    occurrenceCounter.set(baseKey, seq);

    const fingerprint = buildRowFingerprint({
      accountId,
      date: rawDate!,
      amountMinor: amountMinor!,
      description,
      occurrenceSeq: seq
    });

    rows.push({
      rowIndex,
      externalId,
      fingerprint,
      rawDate: rawDate!,
      amountMinor: amountMinor!,
      rawDescription: description,
      valid: true,
      errorReason: null
    });
  }

  const validCount = rows.filter((r) => r.valid).length;
  return {
    format: "CSV",
    rows,
    validCount,
    invalidCount: rows.length - validCount,
    headerError: null
  };
}
