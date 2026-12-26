import Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { readStripeEvent } from "../src/index.js";
import type { EventResult } from "../src/index.js";

const SECRET: string = "whsec_made_up_for_these_tests";
const OLD_SECRET: string = "whsec_being_replaced";
const SIGNED_AT: number = 1_798_765_432;
const NOW: Date = new Date(SIGNED_AT * 1000);
const EVENT: object = { id: "evt_1", object: "event", type: "invoice.paid", created: 1_798_765_400, livemode: false, data: { object: { id: "in_1", note: "Café" } } };
const BODY: string = JSON.stringify(EVENT, null, 2);

/** A header signed by Stripe's own library, so this package is not checked against itself. */
function sign(secret: string, payload: string = BODY): string {
  return new Stripe("sk_test_x").webhooks.generateTestHeaderString({ payload, secret, timestamp: SIGNED_AT });
}

function reason(result: EventResult): string {
  return result.kind === "rejected" ? result.reason : "verified";
}

describe("a delivery", (): void => {
  it("signed by Stripe's library is verified and decoded, as text or as bytes", async (): Promise<void> => {
    const wanted: EventResult = {
      kind: "verified",
      secretIndex: 0,
      event: { id: "evt_1", type: "invoice.paid", created: 1_798_765_400, isLive: false, raw: { ...EVENT } },
    };
    expect(await readStripeEvent(BODY, sign(SECRET), SECRET, { now: NOW })).toEqual(wanted);
    expect(await readStripeEvent(new TextEncoder().encode(BODY), sign(SECRET), SECRET, { now: NOW })).toEqual(wanted);
  });

  it("is accepted during a secret change, whichever side changes first", async (): Promise<void> => {
    const both: string = `${sign(OLD_SECRET)},${sign(SECRET).split(",")[1] ?? ""}`;
    expect(reason(await readStripeEvent(BODY, both, SECRET, { now: NOW }))).toBe("verified");
    expect(reason(await readStripeEvent(BODY, both, OLD_SECRET, { now: NOW }))).toBe("verified");
    expect(await readStripeEvent(BODY, sign(SECRET), [OLD_SECRET, SECRET], { now: NOW })).toMatchObject({ secretIndex: 1 });
  });

  it("may carry Stripe's debugging entries and a v0 signature, which prove nothing", async (): Promise<void> => {
    const extras: string = `v0=${"0".repeat(64)},secret=whsec_****,destination=we_1,payload=a25aefc6`;
    expect(reason(await readStripeEvent(BODY, `${sign(SECRET)},${extras}`, SECRET, { now: NOW }))).toBe("verified");
    const downgraded: string = sign(SECRET).replace("v1=", "v0=");
    expect(reason(await readStripeEvent(BODY, downgraded, SECRET, { now: NOW }))).toBe("malformed_header");
  });

  it("is rejected when changed, signed by another, late, early or unsigned", async (): Promise<void> => {
    const at = (seconds: number): Date => new Date((SIGNED_AT + seconds) * 1000);
    expect(reason(await readStripeEvent(BODY.replace("in_1", "in_2"), sign(SECRET), SECRET, { now: NOW }))).toBe("no_matching_signature");
    expect(reason(await readStripeEvent(JSON.stringify(EVENT), sign(SECRET), SECRET, { now: NOW }))).toBe("no_matching_signature");
    expect(reason(await readStripeEvent(BODY, sign("whsec_other"), SECRET, { now: NOW }))).toBe("no_matching_signature");
    expect(reason(await readStripeEvent(BODY, sign(SECRET), SECRET, { now: at(300) }))).toBe("verified");
    expect(reason(await readStripeEvent(BODY, sign(SECRET), SECRET, { now: at(301) }))).toBe("timestamp_outside_tolerance");
    expect(reason(await readStripeEvent(BODY, sign(SECRET), SECRET, { now: at(-301) }))).toBe("timestamp_outside_tolerance");
    expect(reason(await readStripeEvent(BODY, null, SECRET, { now: NOW }))).toBe("missing_header");
  });

  it("is rejected when it is signed but is not an event", async (): Promise<void> => {
    for (const body of ["not json", "[]", "null", JSON.stringify({ id: "evt_1", type: "x" })]) {
      expect(reason(await readStripeEvent(body, sign(SECRET, body), SECRET, { now: NOW }))).toBe("not_an_event");
    }
  });
});
