import { formatIsoDateToBr } from "@finia/shared";

export interface ExportableEventRow {
  occurredAt: string;
  type: string;
  description: string;
  categoryName: string | null;
  amountMinor: number;
  source: string;
  status: string;
}

function escapeCsvCell(value: string): string {
  if (/[;"\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function formatMinorDecimalBr(amountMinor: number): string {
  const negative = amountMinor < 0;
  const abs = Math.abs(amountMinor);
  const reais = Math.floor(abs / 100);
  const cents = (abs % 100).toString().padStart(2, "0");
  return `${negative ? "-" : ""}${reais},${cents}`;
}

/**
 * RF-12: Gera arquivo CSV (UTF-8 com BOM, separador ';') pronto para Excel/Sheets.
 */
export function buildEventsCsvExport(events: ExportableEventRow[]): string {
  const header = ["Data", "Tipo", "Descrição", "Categoria", "Valor (BRL)", "Origem", "Status"].join(
    ";"
  );

  const lines = events.map((ev) => {
    const signedMinor = ev.type === "EXPENSE" ? -Math.abs(ev.amountMinor) : ev.amountMinor;
    return [
      formatIsoDateToBr(ev.occurredAt),
      ev.type,
      escapeCsvCell(ev.description),
      escapeCsvCell(ev.categoryName ?? "Sem categoria"),
      formatMinorDecimalBr(signedMinor),
      ev.source,
      ev.status
    ].join(";");
  });

  return `\uFEFF${[header, ...lines].join("\r\n")}\r\n`;
}
