import { describe, expect, it, vi } from "vitest";

import type { EmergencyCardRow } from "@/lib/supabase/types";

import {
  OfflineEnvelopeSource,
  resolveEmergencyCardSource,
} from "./offline-source";

describe("OfflineEnvelopeSource (issue #1043)", () => {
  it("never places special-category values in the offline source", () => {
    const element = OfflineEnvelopeSource({
      card: {
        id: "synthetic-card",
        offline_cache_allowed: true,
        authorization_expires_at: "2026-09-01T00:00:00.000Z",
        record_updated_at: "2026-08-20T00:00:00.000Z",
        trust_state: "verified",
        trust_updated_at: "2026-08-20T00:00:00.000Z",
        name: "Synthetic Patient",
        age: 20,
        blood_group: "O+",
        genotype: "AS",
        allergies: ["Penicillin"],
        medications: ["Synthetic ARV"],
        chronic_conditions: ["Synthetic psychiatric condition"],
        emergency_contacts: [],
        language: "Hausa",
      } as unknown as EmergencyCardRow,
      authorizationKind: "capability",
    }) as unknown as {
      props: { dangerouslySetInnerHTML: { __html: string } };
    };

    const source = element.props.dangerouslySetInnerHTML.__html;
    expect(source).not.toContain("Synthetic ARV");
    expect(source).not.toContain("Synthetic psychiatric");

    const { projection } = JSON.parse(source);
    expect(projection.medications).toBeNull();
    expect(projection.chronicConditions).toBeNull();
    expect(projection.allergies).toEqual(["Penicillin"]);
  });
});

describe("resolveEmergencyCardSource", () => {
  it("uses live data when the network is fully online and responds quickly", async () => {
    const fetchLive = vi.fn().mockResolvedValue({ recordUpdatedAt: "live" });
    const readCache = vi.fn().mockResolvedValue({ recordUpdatedAt: "cached" });

    const result = await resolveEmergencyCardSource(
      fetchLive,
      readCache,
      3000,
    );

    expect(result.source).toBe("live");
    expect(result.data).toEqual({ recordUpdatedAt: "live" });
    expect(readCache).not.toHaveBeenCalled();
  });

  it("falls back to cached data when fully offline", async () => {
    const fetchLive = vi.fn().mockRejectedValue(new Error("NETWORK_ERROR"));
    const readCache = vi.fn().mockResolvedValue({ recordUpdatedAt: "cached" });

    const result = await resolveEmergencyCardSource(
      fetchLive,
      readCache,
      3000,
    );

    expect(result.source).toBe("cache");
    expect(result.data).toEqual({ recordUpdatedAt: "cached" });
    expect(readCache).toHaveBeenCalledTimes(1);
  });

  it("falls back to cached data instead of hanging when a slow connection times out", async () => {
    vi.useFakeTimers();
    try {
      const fetchLive = vi.fn(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ recordUpdatedAt: "very-late" }), 60000);
          }),
      );
      const readCache = vi
        .fn()
        .mockResolvedValue({ recordUpdatedAt: "cached" });

      const pending = resolveEmergencyCardSource(fetchLive, readCache, 3000);

      await vi.advanceTimersByTimeAsync(3000);
      const result = await pending;

      expect(result.source).toBe("cache");
      expect(result.data).toEqual({ recordUpdatedAt: "cached" });
      expect(readCache).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
