import pino, { type Logger } from "pino";
import type { ApiConfig } from "./config.js";

/**
 * Structured JSON logs. Anything that could identify a payer or a card is redacted, even
 * though card numbers should never reach the API in the first place.
 */
export function createLogger(config: Pick<ApiConfig, "LOG_LEVEL" | "NODE_ENV">): Logger {
  return pino({
    level: config.NODE_ENV === "test" ? "silent" : config.LOG_LEVEL,
    base: { service: "api" },
    redact: {
      paths: [
        "req.headers.cookie",
        "req.headers.authorization",
        'req.headers["x-csrf-token"]',
        'res.headers["set-cookie"]',
        "*.password",
        "*.token",
        "*.payer",
      ],
      censor: "[redacted]",
    },
  });
}
