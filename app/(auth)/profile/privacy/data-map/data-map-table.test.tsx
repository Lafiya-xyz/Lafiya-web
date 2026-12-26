import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { axe } from "vitest-axe";

import { buildDataMap } from "@/lib/privacy/data-map";
import { DEFAULT_PREFERENCES } from "@/lib/notifications/preferences";

import { DataMapTable } from "./data-map-table";

const rows = buildDataMap(
  {
    prefs: DEFAULT_PREFERENCES,
    consent: { offline_caching: "acknowledged" },
    activeShareCount: 1,
  },
  "en-NG",
);

describe("DataMapTable", () => {
  it("renders one row per active flow with a settings link", () => {
    render(<DataMapTable rows={rows} locale="en-NG" />);
    const table = screen.getByRole("table");
    for (const row of rows) {
      const tr = within(table).getByTestId(`data-map-row-${row.id}`);
      expect(within(tr).getByRole("link", { name: /change this setting/i })).toHaveAttribute(
        "href",
        row.settingsHref,
      );
    }
  });

  it("marks the language switcher link for the current locale", () => {
    render(<DataMapTable rows={rows} locale="pcm" />);
    expect(screen.getByRole("link", { name: /Pidgin/ })).toHaveAttribute("aria-current", "page");
  });

  it("shows an empty state when no flows apply", () => {
    render(<DataMapTable rows={[]} locale="en-NG" />);
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText(/not shared with any processor/i)).toBeInTheDocument();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(<DataMapTable rows={rows} locale="en-NG" />);
    expect(await axe(container)).toHaveNoViolations();
  });
});
