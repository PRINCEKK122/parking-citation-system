import { chargeSchema, type Charge } from "@pcs/shared";

/** A failure worth retrying with the same key: timeout, network error or gateway 5xx. */
export class RetryableGatewayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryableGatewayError";
  }
}

export type ChargeResult =
  | { kind: "charge"; charge: Charge }
  /** The gateway refused the request itself, e.g. a token it does not know. Not retryable. */
  | { kind: "refused"; error: string };

export interface GatewayClient {
  /** Charge once per key: repeating the call with the same key returns the same charge. */
  charge(key: string, token: string, amountCents: number): Promise<ChargeResult>;
  /** The charge made under this key, or null if the gateway confirms there is none. */
  findCharge(key: string): Promise<Charge | null>;
}

export function httpGatewayClient(opts: {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
}): GatewayClient {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const headers = { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" };

  async function call(path: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(new URL(path, opts.baseUrl), {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new RetryableGatewayError(`gateway unreachable: ${(err as Error).message}`);
    }
  }

  async function readCharge(res: Response): Promise<Charge> {
    const parsed = chargeSchema.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new RetryableGatewayError(`malformed charge (${res.status})`);
    return parsed.data;
  }

  return {
    async charge(key, token, amountCents) {
      const res = await call("/v1/charges", {
        method: "POST",
        headers: { ...headers, "Idempotency-Key": key },
        body: JSON.stringify({ token, amountCents, currency: "usd" }),
      });
      if (res.status >= 500) throw new RetryableGatewayError(`gateway ${res.status}`);
      if (res.status === 200 || res.status === 202 || res.status === 402) {
        return { kind: "charge", charge: await readCharge(res) };
      }
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return { kind: "refused", error: body.error ?? `http_${res.status}` };
    },

    async findCharge(key) {
      const res = await call(`/v1/charges?idempotency_key=${encodeURIComponent(key)}`, {
        headers,
      });
      if (res.status === 404) return null;
      if (!res.ok) throw new RetryableGatewayError(`gateway ${res.status}`);
      return readCharge(res);
    },
  };
}
