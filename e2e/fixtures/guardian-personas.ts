import type { Page } from "@playwright/test";

/**
 * Issue #1098: multi-persona fixtures for the guardian/dependant lifecycle
 * journey. Three personas drive the journey: the primary guardian, a
 * co-guardian invited to share care, and the dependant who later reaches
 * majority and claims their own record.
 *
 * The fixtures are deliberately transport-agnostic: they only describe the
 * persona identities and the captured outbound messages (email/SMS) that the
 * mock notification provider records, so the journey can assert on the
 * invite/consent links without touching a real provider.
 */

export type PersonaRole = "guardian" | "co_guardian" | "dependant";

export type Persona = {
  role: PersonaRole;
  email: string;
  phone: string;
  displayName: string;
  /** Stable password used by the seeded auth users in the e2e environment. */
  password: string;
};

export const GUARDIAN_PERSONA: Persona = {
  role: "guardian",
  email: "guardian@e2e.lafiya.test",
  phone: "+2348000000101",
  displayName: "Ada Guardian",
  password: "e2e-guardian-password",
};

export const CO_GUARDIAN_PERSONA: Persona = {
  role: "co_guardian",
  email: "co-guardian@e2e.lafiya.test",
  phone: "+2348000000102",
  displayName: "Bola Co-Guardian",
  password: "e2e-co-guardian-password",
};

export const DEPENDANT_PERSONA: Persona = {
  role: "dependant",
  email: "dependant@e2e.lafiya.test",
  phone: "+2348000000103",
  displayName: "Chidi Dependant",
  password: "e2e-dependant-password",
};

export const GUARDIAN_PERSONAS: readonly Persona[] = [
  GUARDIAN_PERSONA,
  CO_GUARDIAN_PERSONA,
  DEPENDANT_PERSONA,
];

/** A message captured by the mock notification provider. */
export type CapturedMessage = {
  channel: "email" | "sms";
  to: string;
  subject?: string;
  body: string;
  /** ISO timestamp the mock provider recorded the message. */
  capturedAt: string;
};

/**
 * Extracts the first absolute or relative URL from a captured message body.
 * Invite and consent messages carry exactly one actionable link.
 */
export function extractActionLink(message: CapturedMessage): string | null {
  const match = message.body.match(/https?:\/\/\S+|\/[A-Za-z0-9._~\-/?#[\]@!$&'()*+,;=%]+/);
  return match ? match[0] : null;
}

/**
 * Finds the most recent captured message for a recipient on a channel.
 * Returns null when the mock provider has not recorded one yet.
 */
export function latestMessageFor(
  messages: readonly CapturedMessage[],
  to: string,
  channel?: CapturedMessage["channel"],
): CapturedMessage | null {
  const matching = messages.filter(
    (m) => m.to === to && (channel === undefined || m.channel === channel),
  );
  if (matching.length === 0) return null;
  return matching.reduce((latest, current) =>
    current.capturedAt > latest.capturedAt ? current : latest,
  );
}

/**
 * Asserts that a persona has lost access to a dependant record across all
 * three surfaces the issue requires: the UI, the API, and the service worker
 * cache. `cardPath` is the public card URL for the dependant.
 */
export async function expectAccessLost(
  page: Page,
  cardPath: string,
): Promise<void> {
  // 1. UI: the profile page no longer lists the dependant.
  await page.goto("/profile");
  await page.waitForLoadState("networkidle");
  const dependantHeading = page.getByRole("heading", {
    name: /dependants/i,
  });
  if (await dependantHeading.count()) {
    const panel = page.locator("section", { has: dependantHeading });
    const cards = panel.locator("li");
    // The dependant card must be gone; any remaining cards belong to others.
    const names = await cards.allInnerTexts();
    if (names.some((text) => /chidi dependant/i.test(text))) {
      throw new Error("Dependant still visible in guardian UI after access loss");
    }
  }

  // 2. API: the card endpoint refuses the request.
  const response = await page.request.get(cardPath);
  if (response.ok()) {
    throw new Error(`Card API still returned ${response.status()} after access loss`);
  }

  // 3. Service worker cache: the cached card entry is evicted.
  const cached = await page.evaluate(async (path) => {
    if (!("caches" in window)) return false;
    const keys = await caches.keys();
    for (const key of keys) {
      const cache = await caches.open(key);
      const match = await cache.match(path);
      if (match) return true;
    }
    return false;
  }, cardPath);
  if (cached) {
    throw new Error("Card still present in service worker cache after access loss");
  }
}

/**
 * Signs a persona in through the public sign-in form. Kept as a helper so the
 * journey can switch personas (guardian → co-guardian → dependant) without
 * duplicating selectors.
 */
export async function signInAs(page: Page, persona: Persona): Promise<void> {
  await page.goto("/signin");
  await page.getByLabel(/email/i).fill(persona.email);
  await page.getByLabel(/password/i).fill(persona.password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/signin"));
}
