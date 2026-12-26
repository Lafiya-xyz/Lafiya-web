import { createHmac } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
  INBOUND_ADAPTERS,
  type InboundProvider,
  type InboundVerdict,
  type InboundWebhookAdapter,
  verifyInboundWebhook,
  verifyWithAdapter,
} from "./inbound";

const URL_TWILIO = "https://app.example.test/api/notifications/receipts/twilio";

/** Signs a body the way each real provider does (see the adapter definitions). */
function sign(provider: InboundProvider, body: string, secret: string): string {
  if (provider === "twilio") {
    const params = new URLSearchParams(body);
    const data = [...new Set(params.keys())]
      .sort()
      .reduce((acc, key) => params.getAll(key).sort().reduce((inner, v) => inner + key + v, acc), URL_TWILIO);
    return createHmac("sha1", secret).update(data).digest("base64");
  }
  if (provider === "termii") return createHmac("sha512", secret).update(body).digest("hex");
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

const HEADER: Record<InboundProvider, string> = {
  email: "x-webhook-signature",
  termii: "x-termii-signature",
  twilio: "x-twilio-signature",
};

const BODY: Record<InboundProvider, string> = {
  email: JSON.stringify([{ event: "bounce", email: "a@example.test", bounce_classification: "hard" }]),
  termii: JSON.stringify({ message_id: "m-1", status: "Delivered" }),
  twilio: "MessageSid=SM123&MessageStatus=delivered&AccountSid=AC1",
};

const SECRET_ENV: Record<InboundProvider, string> = {
  email: "EMAIL_WEBHOOK_SECRET",
  termii: "TERMII_WEBHOOK_SECRET",
  twilio: "TWILIO_AUTH_TOKEN",
};

function makeRequest(provider: InboundProvider, body: string, signature: string | null): Request {
  const url = provider === "twilio" ? URL_TWILIO : `https://app.example.test/api/${provider}`;
  const headers: Record<string, string> = {};
  if (signature !== null) headers[HEADER[provider]] = signature;
  return new Request(url, { method: "POST", body, headers });
}

function seenClaims() {
  const seen = new Set<string>();
  return vi.fn(async (provider: InboundProvider, deliveryId: string) => {
    const key = `${provider}:${deliveryId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function envFrom(values: Record<string, string | undefined>) {
  return (name: string) => values[name];
}

describe.each(["email", "termii", "twilio"] as const)("verifyInboundWebhook(%s)", (provider) => {
  const secret = `${provider}-current-secret`;
  const env = () => envFrom({ [SECRET_ENV[provider]]: secret });

  it("accepts a valid delivery and returns a release hook", async () => {
    const verdict = await verifyInboundWebhook(provider, makeRequest(provider, BODY[provider], sign(provider, BODY[provider], secret)), {
      env: env(),
      claim: seenClaims(),
    });
    expect(verdict.status).toBe("accepted");
    if (verdict.status === "accepted") {
      expect(verdict.raw).toBe(BODY[provider]);
      await expect(verdict.release()).resolves.toBeUndefined();
    }
  });

  it("rejects a tampered body", async () => {
    const tampered = BODY[provider].replace(/.$/, "x");
    const verdict = await verifyInboundWebhook(provider, makeRequest(provider, tampered, sign(provider, BODY[provider], secret)), {
      env: env(),
      claim: seenClaims(),
    });
    expect(verdict).toMatchObject({ status: "rejected", reason: "invalid_signature", httpStatus: 401 });
  });

  it("rejects a delivery signed with the wrong secret", async () => {
    const verdict = await verifyInboundWebhook(provider, makeRequest(provider, BODY[provider], sign(provider, BODY[provider], "attacker")), {
      env: env(),
      claim: seenClaims(),
    });
    expect(verdict).toMatchObject({ status: "rejected", reason: "invalid_signature", httpStatus: 401 });
  });

  it("rejects a missing signature header", async () => {
    const verdict = await verifyInboundWebhook(provider, makeRequest(provider, BODY[provider], null), {
      env: env(),
      claim: seenClaims(),
    });
    expect(verdict).toMatchObject({ status: "rejected", reason: "missing_signature", httpStatus: 401 });
  });

  it("reports an unconfigured secret without accepting the delivery", async () => {
    const verdict = await verifyInboundWebhook(provider, makeRequest(provider, BODY[provider], sign(provider, BODY[provider], secret)), {
      env: envFrom({}),
      claim: seenClaims(),
    });
    expect(verdict).toMatchObject({ status: "rejected", reason: "unconfigured", httpStatus: 401 });
  });

  it("treats a replayed delivery id as a duplicate and does not claim it twice", async () => {
    const claim = seenClaims();
    const options = { env: env(), claim };
    const request = () => makeRequest(provider, BODY[provider], sign(provider, BODY[provider], secret));

    expect((await verifyInboundWebhook(provider, request(), options)).status).toBe("accepted");
    const replay: InboundVerdict = await verifyInboundWebhook(provider, request(), options);
    expect(replay.status).toBe("duplicate");
    expect(claim).toHaveBeenCalledTimes(2);
  });

  it("rejects an oversized body before checking the signature", async () => {
    const verdict = await verifyInboundWebhook(provider, makeRequest(provider, BODY[provider], sign(provider, BODY[provider], secret)), {
      env: env(),
      claim: seenClaims(),
      maxBytes: 8,
    });
    expect(verdict).toMatchObject({ status: "rejected", reason: "payload_too_large", httpStatus: 413 });
  });

  it("accepts the previous secret during rotation and never the removed one", async () => {
    const previous = `${provider}-previous-secret`;
    const rotationEnv = envFrom({ [SECRET_ENV[provider]]: secret, [`${SECRET_ENV[provider]}_PREVIOUS`]: previous });
    const oldSig = await verifyInboundWebhook(provider, makeRequest(provider, BODY[provider], sign(provider, BODY[provider], previous)), {
      env: rotationEnv,
      claim: seenClaims(),
    });
    expect(oldSig.status).toBe("accepted");

    const retired = await verifyInboundWebhook(provider, makeRequest(provider, BODY[provider], sign(provider, BODY[provider], "retired")), {
      env: rotationEnv,
      claim: seenClaims(),
    });
    expect(retired).toMatchObject({ status: "rejected", reason: "invalid_signature" });
  });
});

describe("adapter configuration", () => {
  it("covers every registered provider", () => {
    expect(Object.keys(INBOUND_ADAPTERS).sort()).toEqual(["email", "termii", "twilio"]);
  });
});

describe("signed timestamp window", () => {
  const secret = "ts-secret";
  const adapter: InboundWebhookAdapter = {
    provider: "email",
    secretEnv: "TS_SECRET",
    signature: { algorithm: "sha256", encodings: ["hex"], headers: ["x-sig"] },
    timestampHeader: "x-ts",
    canonical: ({ raw, timestamp }) => `${timestamp}.${raw}`,
  };
  const now = Date.parse("2026-12-26T12:00:00Z");
  const env = envFrom({ TS_SECRET: secret });

  function signedRequest(timestampMs: number | null, body = "{}") {
    const ts = timestampMs === null ? null : String(Math.floor(timestampMs / 1000));
    const headers: Record<string, string> = { "x-sig": "" };
    if (ts !== null) headers["x-ts"] = ts;
    const canonical = `${ts}.${body}`;
    headers["x-sig"] = createHmac("sha256", secret).update(canonical).digest("hex");
    return new Request("https://app.example.test/hook", { method: "POST", body, headers });
  }

  it("accepts a timestamp inside ±5 minutes", async () => {
    const verdict = await verifyWithAdapter(adapter, signedRequest(now - 4 * 60 * 1000), { env, now, claim: seenClaims() });
    expect(verdict.status).toBe("accepted");
  });

  it("rejects an expired timestamp", async () => {
    const verdict = await verifyWithAdapter(adapter, signedRequest(now - 6 * 60 * 1000), { env, now, claim: seenClaims() });
    expect(verdict).toMatchObject({ status: "rejected", reason: "timestamp_out_of_window", httpStatus: 401 });
  });

  it("rejects a future timestamp outside the window", async () => {
    const verdict = await verifyWithAdapter(adapter, signedRequest(now + 6 * 60 * 1000), { env, now, claim: seenClaims() });
    expect(verdict).toMatchObject({ status: "rejected", reason: "timestamp_out_of_window" });
  });

  it("rejects a missing timestamp when the adapter requires one", async () => {
    const verdict = await verifyWithAdapter(adapter, signedRequest(null), { env, now, claim: seenClaims() });
    expect(verdict).toMatchObject({ status: "rejected", reason: "missing_timestamp" });
  });
});
