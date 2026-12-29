import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const rpc = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc }),
}));

const logInfo = vi.fn();
const logWarn = vi.fn();
vi.mock("@/lib/logging/logger", () => ({
  logInfo: (...args: unknown[]) => logInfo(...args),
  logWarn: (...args: unknown[]) => logWarn(...args),
}));

import { notifyPatientOfBreakGlassAccess } from "./break-glass";

const params = {
  accessId: "22222222-2222-2222-2222-222222222222",
  patientUserId: "33333333-3333-3333-3333-333333333333",
};

describe("break-glass patient notification (issue #543)", () => {
  beforeEach(() => {
    rpc.mockReset();
    logInfo.mockReset();
    logWarn.mockReset();
  });

  it("marks the audit row notified via the RPC keyed on the access id only", async () => {
    rpc.mockResolvedValue({ error: null });

    await notifyPatientOfBreakGlassAccess(params);

    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("mark_break_glass_patient_notified", {
      p_access_id: params.accessId,
    });
    expect(logWarn).not.toHaveBeenCalled();
  });

  it("logs only the opaque access id, never the patient identifier", async () => {
    rpc.mockResolvedValue({ error: null });

    await notifyPatientOfBreakGlassAccess(params);

    expect(logInfo).toHaveBeenCalledWith("break_glass_access.notification_stub", {
      accessId: params.accessId,
    });
    expect(JSON.stringify(logInfo.mock.calls)).not.toContain(
      params.patientUserId,
    );
  });

  it("never throws when the marker RPC fails; it logs a warning instead", async () => {
    rpc.mockResolvedValue({ error: { message: "rpc down" } });

    await expect(notifyPatientOfBreakGlassAccess(params)).resolves.toBeUndefined();

    expect(logWarn).toHaveBeenCalledWith(
      "break_glass_access.notification_marker_failed",
      { accessId: params.accessId, error: "rpc down" },
    );
  });
});
