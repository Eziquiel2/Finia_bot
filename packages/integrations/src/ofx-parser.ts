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

function extractOfxTag(block: string, tagName: string): string | null {
  // Suporta XML (<TAG>valor</TAG>) e SGML (<TAG>valor\n)
  const xmlRegex = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, "i");
  const xmlMatch = xmlRegex.exec(block);
  if (xmlMatch?.[1] !== undefined) {
    return xmlMatch[1].trim();
  }

  const sgmlRegex = new RegExp(`<${tagName}>([^<\\r\\n]+)`, "i");
  const sgmlMatch = sgmlRegex.exec(block);
  if (sgmlMatch?.[1] !== undefined) {
    return sgmlMatch[1].trim();
  }

  return null;
}

/**
 * T-18 (RF-08, RN-16, RN-17):
 * Parser OFX (SGML 1.x e XML 2.x) extraindo <STMTTRN>: <FITID>, <DTPOSTED>, <TRNAMT>, <MEMO>/<NAME>.
 * Blocos corrompidos são marcados como inválidos sem abortar o restante do lote.
 */
export function parseOfxStatement(content: string, accountId: string): StatementParseResult {
  const rows: ParsedStatementRow[] = [];
  const occurrenceCounter = new Map<string, number>();

  const blockRegex = /<STMTTRN>([\s\S]*?)(?:<\/STMTTRN>|(?=<STMTTRN>)|(?=<\/BANKTRANLIST>)|$)/gi;
  let match: RegExpExecArray | null;
  let index = 0;

  while ((match = blockRegex.exec(content)) !== null) {
    const block = match[1] ?? "";
    if (!block.trim()) continue;
    index += 1;

    const fitIdRaw = extractOfxTag(block, "FITID");
    const dtPostedRaw = extractOfxTag(block, "DTPOSTED");
    const trnAmtRaw = extractOfxTag(block, "TRNAMT");
    const memoRaw = extractOfxTag(block, "MEMO");
    const nameRaw = extractOfxTag(block, "NAME");

    const description = sanitizeStatementDescription(memoRaw || nameRaw || "");
    const rawDate = dtPostedRaw ? parseFlexibleDateToIso(dtPostedRaw) : null;
    const amountMinor = trnAmtRaw ? parseMoneyToMinor(trnAmtRaw) : null;
    const externalId = fitIdRaw ? fitIdRaw.trim().slice(0, 255) : null;

    const errors: string[] = [];
    if (!rawDate) errors.push("Data (<DTPOSTED>) ausente ou inválida");
    if (amountMinor === null || amountMinor === 0) errors.push("Valor (<TRNAMT>) ausente ou inválido");
    if (!description) errors.push("Descrição (<MEMO>/<NAME>) ausente");

    if (errors.length > 0) {
      rows.push({
        rowIndex: index,
        externalId,
        fingerprint: sha256Hex(`${accountId}|INVALID|${index}|${block.slice(0, 80)}`),
        rawDate,
        amountMinor,
        rawDescription: description || "(Sem descrição)",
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
      rowIndex: index,
      externalId,
      fingerprint,
      rawDate: rawDate!,
      amountMinor: amountMinor!,
      rawDescription: description,
      valid: true,
      errorReason: null
    });
  }

  if (rows.length === 0) {
    return {
      format: "OFX",
      rows: [],
      validCount: 0,
      invalidCount: 0,
      headerError: "Nenhuma transação <STMTTRN> encontrada no arquivo OFX."
    };
  }

  const validCount = rows.filter((r) => r.valid).length;
  return {
    format: "OFX",
    rows,
    validCount,
    invalidCount: rows.length - validCount,
    headerError: null
  };
}
