import { z } from "zod";
import {
  IDEMPOTENCY_KEY_HEADER,
  apiErrorSchema,
  checkoutCitationSchema,
  lookupResponseSchema,
  newSavedVehicleSchema,
  paymentAcceptedSchema,
  paymentHistoryItemSchema,
  paymentRequestSchema,
  paymentStatusSchema,
  registerRequestSchema,
  savedVehicleSchema,
  sessionResponseSchema,
  signInRequestSchema,
  staffCitationSchema,
  staffPaymentRequestSchema,
  staffPaymentResponseSchema,
  stateCodeSchema,
  voidPaymentRequestSchema,
  voidPaymentResponseSchema,
  webhookEventSchema,
} from "@pcs/shared";
import { POLICY } from "../auth/policy.js";

/**
 * The OpenAPI document, generated from the same Zod schemas the API validates with and from
 * the policy table, so the docs cannot drift from the code. Served at /docs/openapi.json.
 */

type Schema = z.ZodType;
const json = (s: Schema, io: "input" | "output" = "output") =>
  z.toJSONSchema(s, { io, unrepresentable: "any", target: "draft-2020-12" });

const body = (s: Schema) => ({
  required: true,
  content: { "application/json": { schema: json(s, "input") } },
});
const ok = (description: string, s?: Schema) => ({
  description,
  ...(s ? { content: { "application/json": { schema: json(s) } } } : {}),
});
const error = (description: string) => ({
  description,
  content: { "application/json": { schema: json(apiErrorSchema) } },
});
const idParam = (what: string) => ({
  name: "id",
  in: "path",
  required: true,
  description: `The ${what} id (UUID).`,
  schema: { type: "string", format: "uuid" },
});

interface Operation {
  tag: string;
  summary: string;
  description?: string;
  parameters?: object[];
  requestBody?: object;
  responses: Record<string, object>;
}

/** What each route in the policy table does. A test checks every policy row is documented. */
export const OPERATIONS: Record<string, Operation> = {
  "GET /api/lookup": {
    tag: "Lookup",
    summary: "Look up citations by ticket number, plate + state, or VIN (F1)",
    description:
      "Returns one of five outcomes. Try ABC1234 + MO (found), A8C1234 + MO (near_match), " +
      "XYZ789 + IL (no_open_citations), QQQ999 + MO (unknown_identifier), " +
      "1HGCM82643A004352 (invalid_format, 422). Limited to 10 a minute and 100 a day per client.",
    parameters: [
      { name: "q", in: "query", required: true, schema: { type: "string" }, example: "ABC1234" },
      { name: "state", in: "query", required: false, schema: json(stateCodeSchema), example: "MO" },
    ],
    responses: {
      200: ok("found, near_match, no_open_citations or unknown_identifier", lookupResponseSchema),
      400: error("Missing query or unknown state"),
      422: ok("invalid_format, with the reason", lookupResponseSchema),
      429: error("Rate limited; see Retry-After"),
    },
  },
  "GET /api/citations/:id": {
    tag: "Payments",
    summary: "One citation for checkout: the fee now, and whether it can be paid",
    description: "Demo citation ids: 5c0d7e1a-3b2f-4d6a-8e90-000000000001 (T00012345, $55).",
    parameters: [idParam("citation")],
    responses: { 200: ok("The citation", checkoutCitationSchema), 404: error("No such citation") },
  },
  "POST /api/payments": {
    tag: "Payments",
    summary: "Start an online payment (F2): exactly once per Idempotency-Key",
    description:
      "Get a token first from the gateway: POST /gateway/v1/tokens on the deployed site " +
      "(http://localhost:4100/v1/tokens in development) with " +
      '{"number":"4242424242424242","expMonth":12,"expYear":2030,"cvc":"123"}. ' +
      "The same key and body replays the same payment; the same key with another body is 422.",
    parameters: [
      {
        name: IDEMPOTENCY_KEY_HEADER,
        in: "header",
        required: true,
        description: "A new UUID per checkout attempt.",
        schema: { type: "string", format: "uuid" },
      },
    ],
    requestBody: body(paymentRequestSchema),
    responses: {
      202: ok("Accepted; poll GET /api/payments/{id}", paymentAcceptedSchema),
      400: error("Missing key or invalid body"),
      404: error("No such citation"),
      409: error(
        "citation_not_payable, or amount_changed (details.amountCents has the new amount)",
      ),
      422: error("idempotency_key_reused"),
    },
  },
  "GET /api/payments/:id": {
    tag: "Payments",
    summary: "Payment status; a receipt once succeeded",
    parameters: [idParam("payment")],
    responses: { 200: ok("Status", paymentStatusSchema), 404: error("No such payment") },
  },
  "POST /api/auth/sign-in": {
    tag: "Auth",
    summary:
      "Sign in (resident@example.com / resident-pass-123, staff@example.com / staff-pass-1234)",
    requestBody: body(signInRequestSchema),
    responses: {
      200: ok("Signed in; sets the pcs_sid session cookie", sessionResponseSchema),
      401: error("Wrong email or password"),
      429: error("More than 10 attempts a minute"),
    },
  },
  "POST /api/auth/register": {
    tag: "Auth",
    summary: "Create a resident account and sign in",
    requestBody: body(registerRequestSchema),
    responses: {
      201: ok("Registered", sessionResponseSchema),
      400: error("Invalid email or a password under 12 characters"),
      409: error("email_taken"),
    },
  },
  "POST /api/auth/sign-out": {
    tag: "Auth",
    summary: "Sign out",
    responses: { 204: ok("Signed out") },
  },
  "GET /api/auth/me": {
    tag: "Auth",
    summary: "The signed-in user",
    responses: { 200: ok("Signed in", sessionResponseSchema), 401: error("Not signed in") },
  },
  "GET /api/auth/csrf": {
    tag: "Auth",
    summary: "Set the pcs_csrf cookie (echo it in X-CSRF-Token on POST/DELETE)",
    responses: { 204: ok("Cookie set") },
  },
  "GET /api/me/vehicles": {
    tag: "Resident",
    summary: "The resident's saved vehicles",
    responses: { 200: ok("Saved vehicles", z.array(savedVehicleSchema)) },
  },
  "POST /api/me/vehicles": {
    tag: "Resident",
    summary: "Save a vehicle for one-tap lookup",
    requestBody: body(newSavedVehicleSchema),
    responses: {
      201: ok("Saved", savedVehicleSchema),
      400: error("Not a valid plate, VIN or ticket"),
    },
  },
  "DELETE /api/me/vehicles/:id": {
    tag: "Resident",
    summary: "Remove one of the resident's saved vehicles",
    parameters: [idParam("saved vehicle")],
    responses: { 204: ok("Removed"), 404: error("Not found, or someone else's") },
  },
  "GET /api/me/payments": {
    tag: "Resident",
    summary: "The resident's payment history",
    responses: { 200: ok("Payments, newest first", z.array(paymentHistoryItemSchema)) },
  },
  "GET /api/staff/citations": {
    tag: "Staff",
    summary: "Find a citation by ticket number, with every payment (F3)",
    parameters: [
      {
        name: "ticketNo",
        in: "query",
        required: true,
        schema: { type: "string" },
        example: "T00012345",
      },
    ],
    responses: { 200: ok("The citation", staffCitationSchema), 404: error("No such ticket") },
  },
  "POST /api/staff/payments": {
    tag: "Staff",
    summary: "Record a mailed check or walk-in payment (US3); audited",
    requestBody: body(staffPaymentRequestSchema),
    responses: {
      201: ok("Recorded", staffPaymentResponseSchema),
      409: error("Already paid or a payment in progress; the refusal is audited"),
    },
  },
  "POST /api/staff/payments/:id/void": {
    tag: "Staff",
    summary: "Void a succeeded payment, reopening the citation; audited",
    parameters: [idParam("payment")],
    requestBody: body(voidPaymentRequestSchema),
    responses: {
      200: ok("Voided", voidPaymentResponseSchema),
      409: error("payment_not_voidable"),
    },
  },
  "POST /api/webhooks/gateway": {
    tag: "Gateway webhooks",
    summary: "Charge outcome from the gateway (F4, T9). HMAC-signed; not callable by people",
    parameters: [
      {
        name: "Gateway-Signature",
        in: "header",
        required: true,
        description: "t=<unix seconds>,v1=<hex HMAC-SHA256 of '<t>.<raw body>'>",
        schema: { type: "string" },
      },
    ],
    requestBody: body(webhookEventSchema),
    responses: {
      200: ok("Applied, or a duplicate ignored"),
      400: error("Not a valid event"),
      401: error("Missing, wrong or stale signature; nothing changes"),
    },
  },
};

const ROLE_TEXT = {
  guest: "guests",
  resident: "residents",
  staff: "staff",
} as const;

export function buildOpenApi(serverUrl: string) {
  const paths: Record<string, Record<string, object>> = {
    "/health": {
      get: {
        tags: ["System"],
        summary: "Health: database and Redis status",
        responses: { 200: ok("Both up"), 503: ok("A dependency is down") },
      },
    },
  };

  for (const rule of POLICY) {
    const op = OPERATIONS[`${rule.method} ${rule.path}`];
    if (!op) continue;
    const who =
      rule.authenticatedBy === "hmac_signature"
        ? "Authenticated by HMAC signature."
        : `Allowed: ${rule.allow.map((a) => ROLE_TEXT[a]).join(", ")}.`;
    const unsafe = rule.method !== "GET" && !rule.authenticatedBy;
    const path = rule.path.replace(/:(\w+)/g, "{$1}");
    paths[path] ??= {};
    paths[path][rule.method.toLowerCase()] = {
      tags: [op.tag],
      summary: op.summary,
      description: [op.description, who, unsafe ? "Needs the X-CSRF-Token header (sent automatically on this page)." : ""]
        .filter(Boolean)
        .join("\n\n"),
      ...(op.parameters ? { parameters: op.parameters } : {}),
      ...(op.requestBody ? { requestBody: op.requestBody } : {}),
      responses: {
        ...op.responses,
        ...(rule.allow.includes("guest") ? {} : { 401: error("Not signed in") }),
        ...(rule.allow.length < 3 ? { 403: error("Signed in with the wrong role") } : {}),
      },
    }; // prettier-ignore
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "Parking Citation System API",
      version: "0.2.0",
      description:
        "Error-tolerant citation lookup and exactly-once payment (CSCI 5360). All data is " +
        "synthetic. Sign in with POST /api/auth/sign-in to try resident or staff routes; the " +
        "session cookie and CSRF token are handled by this page.",
    },
    servers: [{ url: serverUrl }],
    tags: ["Lookup", "Payments", "Auth", "Resident", "Staff", "Gateway webhooks", "System"].map(
      (name) => ({ name }),
    ),
    paths,
  };
}
