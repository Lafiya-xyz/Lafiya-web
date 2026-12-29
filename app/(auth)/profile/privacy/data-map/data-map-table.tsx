import Link from "next/link";

import {
  UI_LOCALE_NAMES,
  UI_LOCALES,
  type UiLocale,
} from "@/lib/i18n/locales";
import type { DataMapRow } from "@/lib/privacy/data-map";

const BASIS_LABELS: Record<string, string> = {
  contract: "Needed to run your account",
  consent: "Your consent",
};

/** Patient-facing data map table (issue #1049). Presentational only. */
export function DataMapTable({
  rows,
  locale,
}: {
  rows: DataMapRow[];
  locale: UiLocale;
}) {
  return (
    <div className="flex flex-col gap-4">
      <nav aria-label="Language" className="flex flex-wrap gap-2 text-sm">
        {UI_LOCALES.map((code) => (
          <Link
            key={code}
            href={`/profile/privacy/data-map?lang=${code}`}
            aria-current={code === locale ? "page" : undefined}
            lang={code}
            className="min-h-11 rounded-full border px-4 py-2 focus:ring-2 focus:ring-zinc-400 focus:ring-offset-0 focus:outline-none aria-[current=page]:bg-zinc-950 aria-[current=page]:text-white dark:focus:ring-zinc-600 dark:aria-[current=page]:bg-zinc-50 dark:aria-[current=page]:text-zinc-950"
          >
            {UI_LOCALE_NAMES[code]}
          </Link>
        ))}
      </nav>

      {rows.length === 0 ? (
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          No active flows right now. Your data is not shared with any processor
          or recipient.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] border-collapse text-left text-sm">
            <caption className="mb-2 text-left text-zinc-600 dark:text-zinc-400">
              Where your data goes, based on your current settings.
            </caption>
            <thead>
              <tr className="border-b border-zinc-300 dark:border-zinc-700">
                <th scope="col" className="py-2 pr-4 font-medium">
                  Data
                </th>
                <th scope="col" className="py-2 pr-4 font-medium">
                  Recipient
                </th>
                <th scope="col" className="py-2 pr-4 font-medium">
                  Purpose
                </th>
                <th scope="col" className="py-2 pr-4 font-medium">
                  Legal basis
                </th>
                <th scope="col" className="py-2 font-medium">
                  Change it
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={row.id}
                  data-testid={`data-map-row-${row.id}`}
                  className="border-b border-zinc-200 align-top dark:border-zinc-800"
                >
                  <td className="py-3 pr-4">
                    {row.categories
                      .map((category) => category.replaceAll("_", " "))
                      .join(", ")}
                  </td>
                  <td className="py-3 pr-4">
                    {row.recipient}
                    <span className="block text-xs text-zinc-500">
                      {row.kind === "processor" ? "Processor" : "Recipient"}
                    </span>
                  </td>
                  <td className="py-3 pr-4">
                    {row.purpose}
                    {row.mandatoryOnly ? (
                      <span className="block text-xs text-zinc-500">
                        Only security alerts you cannot turn off.
                      </span>
                    ) : null}
                  </td>
                  <td className="py-3 pr-4">
                    {BASIS_LABELS[row.basis] ?? row.basis}
                  </td>
                  <td className="py-3">
                    <Link
                      href={row.settingsHref}
                      className="underline underline-offset-2"
                    >
                      Why and change this setting
                      <span className="sr-only"> for {row.recipient}</span>
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
