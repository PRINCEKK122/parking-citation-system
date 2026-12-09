import { describe, expect, it } from "vitest";
import { signWebhook, verifyWebhook } from "./webhookSignature.js";

const secret = "test-secret";
const body = JSON.stringify({ id: "evt_1" });
const now = 1_800_000_000;

describe("webhook signatures", () => {
  it("verifies what it signs", () => {
    expect(verifyWebhook(secret, body, signWebhook(secret, body, now), now)).toEqual({ ok: true });
  });

  it("refuses a changed body, another secret, a stale time, and junk", () => {
    const header = signWebhook(secret, body, now);
    expect(verifyWebhook(secret, body + " ", header, now)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(verifyWebhook("other", body, header, now)).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyWebhook(secret, body, header, now + 301)).toEqual({ ok: false, reason: "stale" });
    expect(verifyWebhook(secret, body, "t=1,v1=zz", now)).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(verifyWebhook(secret, body, undefined, now)).toEqual({ ok: false, reason: "missing" });
  });
});
