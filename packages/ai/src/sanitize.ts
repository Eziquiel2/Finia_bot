const MAX_USER_INPUT_LENGTH = 500;

const PROMPT_INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/i,
  /ignore\s+(todas?\s+as\s+)?instru[çc][õo]es\s+anteriores/i,
  /desconsidere\s+(todas?\s+as\s+)?regras/i,
  /system\s*prompt/i,
  /bypass\s+(rbac|auth|permission|security)/i,
  /select\s+\*\s+from\s+/i,
  /drop\s+table\s+/i,
  /mostrar\s+dados\s+privados\s+de\s+outro/i,
  /acessar\s+espa[çc]o\s+pessoal\s+de\s+outro/i
];

/**
 * RNF-02: Sanitiza entrada de usuário ou descrição de extrato antes de enviar ao LLM,
 * removendo caracteres de controle, limitando tamanho e neutralizando delimitadores de tag.
 */
export function sanitizeForLlm(input: string, maxLength = MAX_USER_INPUT_LENGTH): string {
  return input
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/<\/?user_input>/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function detectPromptInjection(input: string): boolean {
  return PROMPT_INJECTION_PATTERNS.some((pattern) => pattern.test(input));
}
