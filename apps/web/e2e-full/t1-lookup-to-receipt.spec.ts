import { expect, test } from "@playwright/test";

/**
 * T1 against the full stack (card S2-14): a resident with a typo in their plate finds their
 * citations, pays one with a test card, and gets a receipt. Everything is real: the API, the
 * database, the gateway, the charge worker and the webhook.
 */

test("T1: typo → near match → pay → receipt, then the citation is no longer owed", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByLabel("Ticket number, license plate, or VIN").fill("A8C1234");
  const state = page.getByRole("combobox", { name: "Plate state (license plates only)" });
  await state.fill("MO");
  await state.press("Tab");
  await page.getByRole("button", { name: "Search" }).click();

  // F1: the typo is caught and the right plate suggested; no citations until confirmed.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Did you mean ABC1234?");
  await page.getByRole("link", { name: "Yes, show citations for ABC1234" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("2 open citations");

  // The late fee comes from the real fee rules: $40 base + $15 after 30 days.
  await page.getByRole("link", { name: "Pay $55.00 for ticket T00012345" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Pay your citation");

  const fields = {
    "Name on the card": "Jordan Lee",
    Email: "jordan@example.com",
    "Street address": "1200 Market St",
    City: "St. Louis",
    "ZIP code": "63103",
  };
  for (const [label, value] of Object.entries(fields))
    await page.getByLabel(label, { exact: true }).fill(value);
  const payerState = page.getByRole("combobox", { name: "State" });
  await payerState.fill("MO");
  await payerState.press("Tab");
  await page.getByLabel("Card number").fill("4242 4242 4242 4242");
  await page.getByLabel("Expiry (MM/YY)").fill("12/30");
  await page.getByLabel("Security code").fill("123");

  // F2: pressing Pay twice still charges once (the button and the API both guard it).
  const pay = page.getByRole("button", { name: "Pay $55.00" });
  await pay.dblclick();

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Payment received", {
    timeout: 20_000,
  });
  const receipt = page.getByRole("region", { name: "Receipt" });
  await expect(receipt).toContainText("$55.00");
  await expect(receipt).toContainText("T00012345");

  // The gateway's ledger has exactly one charge for this payment, double-click or not.
  const paymentId = page.url().split("/payments/")[1]!;
  const ledger = await (
    await fetch("http://localhost:4110/v1/ledger", {
      headers: { Authorization: "Bearer e2e-gateway-key" },
    })
  ).json();
  expect(
    ledger.filter((c: { idempotencyKey: string }) => c.idempotencyKey === paymentId),
  ).toHaveLength(1);

  // The ticket is now paid, and a new lookup says so.
  await page.goto("/results?q=T00012345");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Nothing to pay");
});

test("T1: a declined card keeps the payer's details, then the next card succeeds", async ({
  page,
}) => {
  await page.goto("/results?q=1HGCM82633A004352");
  await page.getByRole("link", { name: "Pay $75.00 for ticket T00020001" }).click();
  for (const [label, value] of Object.entries({
    "Name on the card": "Sam Rivera",
    Email: "sam@example.com",
    "Street address": "400 Olive St",
    City: "St. Louis",
    "ZIP code": "63102",
  }))
    await page.getByLabel(label, { exact: true }).fill(value);
  const payerState = page.getByRole("combobox", { name: "State" });
  await payerState.fill("MO");
  await payerState.press("Tab");
  await page.getByLabel("Card number").fill("4000 0000 0000 0002");
  await page.getByLabel("Expiry (MM/YY)").fill("12/30");
  await page.getByLabel("Security code").fill("123");
  await page.getByRole("button", { name: "Pay $75.00" }).click();

  await expect(page.getByRole("alert")).toContainText("declined", { timeout: 20_000 });
  await expect(page.getByLabel("Name on the card", { exact: true })).toHaveValue("Sam Rivera");

  await page.getByLabel("Card number").fill("4242 4242 4242 4242");
  await page.getByLabel("Expiry (MM/YY)").fill("12/30");
  await page.getByLabel("Security code").fill("123");
  await page.getByRole("button", { name: "Pay $75.00" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Payment received", {
    timeout: 20_000,
  });
});
