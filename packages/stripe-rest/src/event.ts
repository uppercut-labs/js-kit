import { verifyStripeSignature } from "@uppercut-labs/signed-webhooks";
import type { StripeFailure, StripeResult, StripeVerifyOptions } from "@uppercut-labs/signed-webhooks";

export type StripeEvent = {
  readonly id: string;
  readonly type: string;
  /** Unix seconds. */
  readonly created: number;
  /** Stripe's `livemode`: false for an event from test mode or a sandbox. */
  readonly isLive: boolean;
  /** The whole event as Stripe sent it. */
  readonly raw: { readonly [field: string]: unknown };
};

export type VerifiedEvent = {
  readonly kind: "verified";
  readonly event: StripeEvent;
  /** Which of the secrets matched. */
  readonly secretIndex: number;
};

export type RejectedEvent = {
  readonly kind: "rejected";
  readonly reason: StripeFailure | "not_an_event";
};

export type EventResult = VerifiedEvent | RejectedEvent;

function decodeEvent(text: string): StripeEvent | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const fields: { readonly [field: string]: unknown } = { ...raw };
  const { id, type, created, livemode }: { readonly [field: string]: unknown } = fields;
  if (typeof id !== "string" || typeof type !== "string") return undefined;
  if (typeof created !== "number" || typeof livemode !== "boolean") return undefined;
  return { id, type, created, isLive: livemode, raw: fields };
}

/**
 * Check a delivery's `Stripe-Signature` and decode its event. `body` must be the request body exactly as
 * it arrived. Several secrets may be given, for a secret being replaced or for a live and a test endpoint.
 */
export async function readStripeEvent(
  body: string | Uint8Array,
  signatureHeader: string | null,
  secrets: string | readonly string[],
  options: StripeVerifyOptions = {},
): Promise<EventResult> {
  const checked: StripeResult = await verifyStripeSignature(body, signatureHeader, secrets, options);
  if (!checked.ok) return { kind: "rejected", reason: checked.reason };
  const event: StripeEvent | undefined = decodeEvent(typeof body === "string" ? body : new TextDecoder().decode(body));
  if (event === undefined) return { kind: "rejected", reason: "not_an_event" };
  return { kind: "verified", event, secretIndex: checked.secretIndex };
}
