import { ValidationError } from "@finia/shared";

export const MAX_IMPORT_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB (design.md 5.1)

const ALLOWED_MIME_TYPES = new Set([
  "text/csv",
  "application/csv",
  "application/vnd.ms-excel",
  "text/plain",
  "application/x-ofx",
  "application/ofx",
  "application/octet-stream",
  "text/xml",
  "application/xml"
]);

export function validateImportDocument(params: {
  fileName: string;
  fileSize?: number;
  mimeType?: string;
}): "CSV" | "OFX" {
  const lowerName = params.fileName.trim().toLowerCase();
  let format: "CSV" | "OFX";

  if (lowerName.endsWith(".csv")) {
    format = "CSV";
  } else if (lowerName.endsWith(".ofx")) {
    format = "OFX";
  } else {
    throw new ValidationError(
      "Formato de arquivo não suportado. Envie um extrato em formato .csv ou .ofx."
    );
  }

  if (params.fileSize !== undefined && params.fileSize > MAX_IMPORT_FILE_SIZE_BYTES) {
    throw new ValidationError("Arquivo excede o limite máximo de 5 MB para importação.");
  }

  if (params.mimeType && !ALLOWED_MIME_TYPES.has(params.mimeType.toLowerCase())) {
    throw new ValidationError(`Tipo MIME não suportado para extrato: ${params.mimeType}`);
  }

  return format;
}
