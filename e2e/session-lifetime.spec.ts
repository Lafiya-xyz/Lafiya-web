import { test, expect, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";

// Issue #1041: admin-tier sessions end after 15 minutes of inactivity. Waiting
// a real 15 minutes is too slow for CI, so the test backdates last_seen_at in
// user_sessions (service role) and checks that the next navigation is
// rejected by the server-side lifetime check in proxy.ts.

const SUPABASE_URL = "http://127.0.0.1:54321";
const SERVICE_ROLE_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";

const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const password = "e2e-lifetime-password-123";

async function createOperator(): Promise<{ id: string; email: string }> {
  const email = `e2e-lifetime-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const { data, error } = await adminClient.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    app_metadata: { roles: ["operator"] },
  });
  if (error || !data.user) throw error ?? new Error("user not created");
  return { id: data.user.id, email };
}

async function signIn(page: Page, email: string) {
  await page.goto("/signin");
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.getByTestId("signin-submit").click();
  await page.waitForURL("**/profile", { timeout: 30_000 });
}

/** Waits until the session's last-seen row exists (written after the first request). */
async function waitForSessionRow(userId: string) {
  await expect
    .poll(
      async () => {
        const { data } = await adminClient
          .from("user_sessions")
          .select("session_id")
          .eq("user_id", userId);
        return data?.length ?? 0;
      },
      { timeout: 15_000 },
    )
    .toBeGreaterThan(0);
}

async function backdateLastSeen(userId: string, minutesAgo: number) {
  const { error } = await adminClient
    .from("user_sessions")
    .update({ last_seen_at: new Date(Date.now() - minutesAgo * 60_000).toISOString() })
    .eq("user_id", userId);
  if (error) throw error;
}

test.describe("admin session lifetime (#1041)", () => {
  let userId: string | undefined;

  test.afterEach(async () => {
    if (userId) await adminClient.auth.admin.deleteUser(userId);
    userId = undefined;
  });

  test("ends an admin session after 15 minutes of inactivity", async ({ page }) => {
    test.setTimeout(90_000);
    const operator = await createOperator();
    userId = operator.id;

    await signIn(page, operator.email);
    await waitForSessionRow(operator.id);

    await backdateLastSeen(operator.id, 16);
    await page.goto("/profile");

    await page.waitForURL(/\/signin\?.*reason=session_expired/, { timeout: 30_000 });
    expect(page.url()).toContain("next=%2Fprofile");
  });

  test("keeps an admin session alive within the 15-minute window", async ({ page }) => {
    test.setTimeout(90_000);
    const operator = await createOperator();
    userId = operator.id;

    await signIn(page, operator.email);
    await waitForSessionRow(operator.id);

    await backdateLastSeen(operator.id, 10);
    await page.goto("/profile");

    await expect(page).toHaveURL(/\/profile$/);
  });
});
