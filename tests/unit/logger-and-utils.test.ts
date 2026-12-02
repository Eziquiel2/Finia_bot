import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  createCorrelationId,
  createLogger,
  formatBrl,
  normalizeText,
  parseFlexibleDateToIso,
  parseMoneyToMinor,
  withCorrelation
} from "@finia/shared";

describe("T-03: Logger Estruturado e Utilitários Base", () => {
  it("emite logs JSON com correlation_id e sanitiza segredos", () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString("utf8"));
        cb();
      }
    });

    const log = createLogger({ name: "finia-test", level: "info", destination: stream });
    const reqLog = withCorrelation(log, {
      correlation_id: createCorrelationId(),
      telegram_user_id: "123456",
      update_id: 99
    });

    reqLog.info(
      {
        token: "123456789:AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPP",
        apiKey: "gsk_secret_key_1234567890",
        password: "super-secret-password",
        nested: { DATABASE_URL: "postgresql://user:pass@localhost:5432/finia" }
      },
      "Teste com chave gsk_secret_key_1234567890 e token 123456789:AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPP"
    );

    expect(lines.length).toBe(1);
    const raw = lines[0]!;
    expect(raw).not.toContain("AABBCCDDEEFF");
    expect(raw).not.toContain("gsk_secret_key_1234567890");
    expect(raw).not.toContain("super-secret-password");
    expect(raw).not.toContain("user:pass");

    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed.correlation_id).toBeTypeOf("string");
    expect(parsed.telegram_user_id).toBe("123456");
    expect(parsed.update_id).toBe(99);
    expect(parsed.token).toBe("[REDACTED]");
    expect(parsed.apiKey).toBe("[REDACTED]");
    expect(parsed.password).toBe("[REDACTED]");
  });

  it("manipula valores monetários em centavos e datas corretamente", () => {
    expect(formatBrl(4250)).toBe("R$ 42,50");
    expect(formatBrl(-125050)).toBe("-R$ 1.250,50");
    expect(parseMoneyToMinor("1.250,50")).toBe(125050);
    expect(parseMoneyToMinor("-42,50")).toBe(-4250);
    expect(parseMoneyToMinor("R$ 42")).toBe(4200);
    expect(parseMoneyToMinor("42.50")).toBe(4250);
    expect(parseMoneyToMinor("invalido")).toBeNull();
    expect(normalizeText("Alimentação   Básica")).toBe("alimentacao basica");
    expect(parseFlexibleDateToIso("15/03/2026")).toBe("2026-03-15");
    expect(parseFlexibleDateToIso("20260315120000[-3:BRT]")).toBe("2026-03-15");
    expect(parseFlexibleDateToIso("31/02/2026")).toBeNull();
  });
});
