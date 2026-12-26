import type { Metadata } from "next";
import Link from "next/link";

import { DEFAULT_UI_LOCALE, isUiLocale } from "@/lib/i18n/locales";
import { buildDataMap, type PatientFacts } from "@/lib/privacy/data-map";
import { fromRow as preferencesFromRow } from "@/lib/notifications/preferences";
import { createClient } from "@/lib/supabase/server";

import { DataMapTable } from "./data-map-table";

export const metadata: Metadata = {
  title: "Where your data goes · Lafiya",
};

/**
 * Issue #1049: personalized data map generated from the same processing
 * register as the RoPA. Only flows that apply to this patient's settings are
 * shown; each row links to the setting that controls it.
 */
export default async function DataMapPage({
  searchParams,
}: {
  searchParams: Promise<{ lang?: string }>;
}) {
  const { lang } = await searchParams;
  const locale = isUiLocale(lang) ? lang : DEFAULT_UI_LOCALE;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;

  const [{ data: prefsRow }, { data: consentEvents }, { data: shares }] =
    await Promise.all([
      supabase
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .from("notification_preferences" as any)
        .select("timezone, quiet_start, quiet_end, channels, batch_low_priority")
        .eq("user_id", user.id)
        .maybeSingle(),
      supabase
        .from("consent_events")
        .select("purpose, action, occurred_at")
        .eq("user_id", user.id)
        .order("occurred_at", { ascending: false }),
      supabase
        .from("emergency_capabilities")
        .select("id")
        .eq("user_id", user.id)
        .is("revoked_at", null)
        .gt("expires_at", new Date().toISOString()),
    ]);

  const consent: PatientFacts["consent"] = {};
  for (const event of consentEvents ?? []) {
    if (!(event.purpose in consent)) consent[event.purpose] = event.action;
  }

  const rows = buildDataMap(
    {
      prefs: preferencesFromRow(
        prefsRow as Parameters<typeof preferencesFromRow>[0],
      ),
      consent,
      activeShareCount: shares?.length ?? 0,
    },
    locale,
  );

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-4">
      <div className="flex flex-col gap-2">
        <Link href="/profile" className="text-sm underline underline-offset-2">
          Back to your profile
        </Link>
        <h1 className="text-2xl font-semibold text-zinc-950 dark:text-zinc-50">
          Where your data goes
        </h1>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          This map is based on your current settings. Change a setting with its
          &ldquo;Change it&rdquo; link and the map updates.
        </p>
      </div>
      <DataMapTable rows={rows} locale={locale} />
    </main>
  );
}
