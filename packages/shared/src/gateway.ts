import { z } from "zod";

/**
 * The simulated gateway's test cards. The browser sends the card to the gateway, which
 * returns a token; card numbers never reach the API (midterm Section 4).
 */
export const testCardOutcomes = ["succeeds", "declined", "gateway_error", "slow"] as const;
export type TestCardOutcome = (typeof testCardOutcomes)[number];

export const TEST_CARDS: ReadonlyArray<{
  number: string;
  outcome: TestCardOutcome;
  label: string;
}> = [
  { number: "4242424242424242", outcome: "succeeds", label: "Payment succeeds" },
  { number: "4000000000000002", outcome: "declined", label: "Card is declined" },
  { number: "4000000000000119", outcome: "gateway_error", label: "Gateway error" },
  { number: "4000000000000077", outcome: "slow", label: "Succeeds after a long wait" },
];

/** POST {gateway}/v1/tokens */
export const tokenizeRequestSchema = z.object({
  number: z.string().regex(/^\d{12,19}$/),
  expMonth: z.number().int().min(1).max(12),
  expYear: z.number().int().min(2000).max(2100),
  cvc: z.string().regex(/^\d{3,4}$/),
});
export type TokenizeRequest = z.infer<typeof tokenizeRequestSchema>;

export const tokenizeResponseSchema = z.object({ token: z.string().min(1) });
export type TokenizeResponse = z.infer<typeof tokenizeResponseSchema>;

/** 400 from the gateway when it will not issue a token, e.g. a number that is not a test card. */
export const tokenizeErrorSchema = z.object({
  error: z.enum(["invalid_card", "expired_card"]),
});
export type TokenizeError = z.infer<typeof tokenizeErrorSchema>;

// ---------- Server to gateway (API and worker only) ----------

/** POST {gateway}/v1/charges, with the payment id as the Idempotency-Key header. */
export const chargeRequestSchema = z.object({
  token: z.string().min(1).max(200),
  amountCents: z.number().int().positive(),
  currency: z.literal("usd").default("usd"),
  description: z.string().max(200).optional(),
});
export type ChargeRequest = z.input<typeof chargeRequestSchema>;

export const chargeStatuses = ["pending", "succeeded", "failed"] as const;
export const chargeStatusSchema = z.enum(chargeStatuses);
export type ChargeStatus = z.infer<typeof chargeStatusSchema>;

/**
 * A charge in the gateway's ledger. One per Idempotency-Key, ever: repeating a request with
 * the same key returns this same charge. `pending` settles later and is reported by webhook.
 */
export const chargeSchema = z.object({
  id: z.string().startsWith("ch_"),
  idempotencyKey: z.string().min(1),
  amountCents: z.number().int().positive(),
  status: chargeStatusSchema,
  failureCode: z.enum(["card_declined"]).nullable(),
  createdAt: z.iso.datetime(),
});
export type Charge = z.infer<typeof chargeSchema>;

export const webhookEventTypes = ["charge.pending", "charge.succeeded", "charge.failed"] as const;

/** POST {api}/api/webhooks/gateway, signed with the Gateway-Signature header. */
export const webhookEventSchema = z.object({
  id: z.string().startsWith("evt_"),
  type: z.enum(webhookEventTypes),
  created: z.number().int(),
  data: chargeSchema,
});
export type WebhookEvent = z.infer<typeof webhookEventSchema>;

export const WEBHOOK_SIGNATURE_HEADER = "Gateway-Signature";
