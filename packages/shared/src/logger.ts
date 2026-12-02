import { randomUUID } from "node:crypto";
import pino, { type DestinationStream, type Logger, type LoggerOptions } from "pino";

export const REDACT_PATHS = [
  "token",
  "*.token",
  "apiKey",
  "*.apiKey",
  "api_key",
  "*.api_key",
  "password",
  "*.password",
  "secret",
  "*.secret",
  "authorization",
  "*.authorization",
  "headers.authorization",
  "req.headers.authorization",
  "DATABASE_URL",
  "*.DATABASE_URL",
  "TELEGRAM_BOT_TOKEN",
  "*.TELEGRAM_BOT_TOKEN",
  "OPENAI_API_KEY",
  "*.OPENAI_API_KEY",
  "GROQ_API_KEY",
  "*.GROQ_API_KEY"
];

const SENSITIVE_PATTERN =
  /(sk-[A-Za-z0-9_-]{10,}|gsk_[A-Za-z0-9_-]{10,}|postgres(?:ql)?:\/\/[^\s'"]+|Bearer\s+[A-Za-z0-9._-]+|\b\d{8,12}:[A-Za-z0-9_-]{20,}\b)/gi;

export function sanitizeLogString(value: string): string {
  return value.replace(SENSITIVE_PATTERN, "[REDACTED]");
}

function sanitizeValue(val: unknown): unknown {
  if (typeof val === "string") {
    return sanitizeLogString(val);
  }
  if (Array.isArray(val)) {
    return val.map(sanitizeValue);
  }
  if (val && typeof val === "object" && !(val instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (/(token|apikey|api_key|password|secret|authorization|database_url|groq_api_key)/i.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeValue(v);
      }
    }
    return out;
  }
  return val;
}

export function createCorrelationId(): string {
  return randomUUID();
}

export interface CreateLoggerOptions {
  name?: string;
  level?: string;
  destination?: DestinationStream;
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const pinoOptions: LoggerOptions = {
    name: options.name ?? "finia",
    level: options.level ?? process.env.LOG_LEVEL ?? (process.env.NODE_ENV === "test" ? "silent" : "info"),
    redact: {
      paths: REDACT_PATHS,
      censor: "[REDACTED]"
    },
    formatters: {
      level: (label) => ({ level: label }),
      log: (obj) => sanitizeValue(obj) as Record<string, unknown>
    },
    hooks: {
      logMethod(args, method) {
        const sanitizedArgs = args.map((arg) =>
          typeof arg === "string" ? sanitizeLogString(arg) : sanitizeValue(arg)
        );
        return method.apply(this, sanitizedArgs as Parameters<typeof method>);
      }
    }
  };

  return options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);
}

export const logger = createLogger();

export interface CorrelationBindings {
  correlation_id?: string;
  telegram_user_id?: string | number;
  update_id?: string | number;
  [key: string]: unknown;
}

export function withCorrelation(baseLogger: Logger, bindings: CorrelationBindings = {}): Logger {
  return baseLogger.child({
    correlation_id: bindings.correlation_id ?? createCorrelationId(),
    ...bindings
  });
}
