import { createHash } from "node:crypto";

/**
 * Normaliza texto para comparação determinística (case-insensitive, sem acentos, espaços colapsados).
 */
export function normalizeText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Formata valor inteiro em centavos (amount_minor) para moeda BRL (ex.: 4250 -> "R$ 42,50").
 */
export function formatBrl(amountMinor: number): string {
  if (!Number.isSafeInteger(amountMinor)) {
    throw new Error(`amount_minor deve ser um inteiro seguro, recebido: ${amountMinor}`);
  }
  const negative = amountMinor < 0;
  const abs = Math.abs(amountMinor);
  const reais = Math.floor(abs / 100);
  const centavos = abs % 100;
  const formattedReais = reais.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const formattedCentavos = centavos.toString().padStart(2, "0");
  return `${negative ? "-" : ""}R$ ${formattedReais},${formattedCentavos}`;
}

/**
 * Converte string monetária brasileira ou internacional em inteiro de centavos (amount_minor).
 * Ex.: "1.250,50" -> 125050, "-42,50" -> -4250, "42.50" -> 4250, "R$ 100" -> 10000
 */
export function parseMoneyToMinor(raw: string): number | null {
  const cleaned = raw
    .trim()
    .replace(/^R\$\s*/i, "")
    .replace(/\s+/g, "");

  if (!cleaned) return null;

  const sign = cleaned.startsWith("-") ? -1 : 1;
  const unsigned = cleaned.replace(/^[+-]/, "");
  if (!unsigned) return null;

  // Caso 1: Formato brasileiro com vírgula decimal (ex.: 1.250,50 ou 42,5 ou 42,50)
  if (/^\d{1,3}(\.\d{3})*(,\d{1,2})?$/.test(unsigned) && unsigned.includes(",")) {
    const [intPart, decPart = ""] = unsigned.split(",");
    const reais = Number.parseInt((intPart ?? "0").replace(/\./g, ""), 10);
    const cents = Number.parseInt(decPart.padEnd(2, "0"), 10);
    return sign * (reais * 100 + cents);
  }

  // Caso 2: Vírgula decimal sem separador de milhar (ex.: 1250,50)
  if (/^\d+(,\d{1,2})$/.test(unsigned)) {
    const [intPart, decPart = ""] = unsigned.split(",");
    const reais = Number.parseInt(intPart ?? "0", 10);
    const cents = Number.parseInt(decPart.padEnd(2, "0"), 10);
    return sign * (reais * 100 + cents);
  }

  // Caso 3: Formato internacional com ponto decimal (ex.: 1,250.50 ou 1250.50 ou 42.5)
  if (/^\d{1,3}(,\d{3})*(\.\d{1,2})?$/.test(unsigned) && unsigned.includes(".")) {
    const [intPart, decPart = ""] = unsigned.split(".");
    const reais = Number.parseInt((intPart ?? "0").replace(/,/g, ""), 10);
    const cents = Number.parseInt(decPart.padEnd(2, "0"), 10);
    return sign * (reais * 100 + cents);
  }

  if (/^\d+(\.\d{1,2})$/.test(unsigned)) {
    const [intPart, decPart = ""] = unsigned.split(".");
    const reais = Number.parseInt(intPart ?? "0", 10);
    const cents = Number.parseInt(decPart.padEnd(2, "0"), 10);
    return sign * (reais * 100 + cents);
  }

  // Caso 4: Inteiro puro com ou sem separador de milhar (ex.: 42 ou 1.200)
  if (/^\d+$/.test(unsigned)) {
    const reais = Number.parseInt(unsigned, 10);
    return sign * reais * 100;
  }

  if (/^\d{1,3}(\.\d{3})+$/.test(unsigned)) {
    const reais = Number.parseInt(unsigned.replace(/\./g, ""), 10);
    return sign * reais * 100;
  }

  return null;
}

/**
 * Retorna a data atual no formato YYYY-MM-DD convertida para o fuso horário informado (RN-08).
 */
export function getTodayIsoInTimezone(
  timezone = process.env.DEFAULT_TIMEZONE ?? "America/Sao_Paulo",
  now: Date = new Date()
): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  return formatter.format(now);
}

/**
 * Adiciona ou subtrai dias de uma data ISO YYYY-MM-DD de forma determinística (UTC).
 */
export function addDaysIso(isoDate: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) {
    throw new Error(`Data ISO inválida: ${isoDate}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

/**
 * Resolve referência temporal extraída pela IA ou comando (RN-08).
 */
export function resolveDateReference(
  ref: string | null | undefined,
  timezone = process.env.DEFAULT_TIMEZONE ?? "America/Sao_Paulo",
  now: Date = new Date()
): string {
  const today = getTodayIsoInTimezone(timezone, now);
  if (!ref || !ref.trim()) {
    return today;
  }
  const normalized = normalizeText(ref);
  if (normalized === "today" || normalized === "hoje") {
    return today;
  }
  if (normalized === "yesterday" || normalized === "ontem") {
    return addDaysIso(today, -1);
  }
  if (normalized === "anteontem" || normalized === "day_before_yesterday") {
    return addDaysIso(today, -2);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    const d = parseFlexibleDateToIso(normalized);
    if (d) return d;
  }
  const parsed = parseFlexibleDateToIso(ref);
  return parsed ?? today;
}

/**
 * Converte datas DD/MM/YYYY, YYYY-MM-DD ou YYYYMMDD (OFX) para ISO YYYY-MM-DD com validação de calendário.
 */
export function parseFlexibleDateToIso(raw: string): string | null {
  const trimmed = raw.trim();
  let year: number;
  let month: number;
  let day: number;

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  const brMatch = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(trimmed);
  const ofxMatch = /^(\d{4})(\d{2})(\d{2})/.exec(trimmed);

  if (isoMatch) {
    year = Number(isoMatch[1]);
    month = Number(isoMatch[2]);
    day = Number(isoMatch[3]);
  } else if (brMatch) {
    day = Number(brMatch[1]);
    month = Number(brMatch[2]);
    year = Number(brMatch[3]);
  } else if (ofxMatch) {
    year = Number(ofxMatch[1]);
    month = Number(ofxMatch[2]);
    day = Number(ofxMatch[3]);
  } else {
    return null;
  }

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  return `${year.toString().padStart(4, "0")}-${month.toString().padStart(2, "0")}-${day.toString().padStart(2, "0")}`;
}

export function formatIsoDateToBr(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return isoDate;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

export function getMonthBoundsIso(
  yearMonth?: string,
  timezone = process.env.DEFAULT_TIMEZONE ?? "America/Sao_Paulo",
  now: Date = new Date()
): { start: string; end: string; yearMonth: string } {
  const ym = yearMonth ?? getTodayIsoInTimezone(timezone, now).slice(0, 7);
  const match = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!match) {
    throw new Error(`Ano-mês inválido: ${ym}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    yearMonth: ym,
    start: `${ym}-01`,
    end: `${ym}-${lastDay.toString().padStart(2, "0")}`
  };
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function assertSafeIntegerAmount(amountMinor: number, fieldName = "amount_minor"): void {
  if (!Number.isSafeInteger(amountMinor)) {
    throw new Error(`${fieldName} deve ser um número inteiro seguro em centavos.`);
  }
}
