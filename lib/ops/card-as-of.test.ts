import { describe, expect, it, vi } from "vitest";

import { runCommand, type RunDeps } from "./cli";

const BASE = [
  "card:as-of",
  "--subject",
  "00000000-0000-0000-0000-000000000001",
  "--valid-at",
  "2026-12-01T10:00:00Z",
  "--recorded-at",
  "2026-12-01T10:05:00Z",
  "--reason",
  "INC-1025",
  "--env",
  "staging",
];

function deps(opts: { auditFails?: boolean } = {}) {
  const order: string[] = [];
  const logs: string[] = [];
  const d: RunDeps = {
    authenticate: vi.fn(async () => {
      order.push("authenticate");
      return { id: "operator-1" };
    }),
    log: (line) => {
      order.push(`log:${line.split("\n")[0].slice(0, 20)}`);
      logs.push(line);
    },
    db: {
      requeueOutbox: vi.fn(),
      resetRateLimit: vi.fn(),
      setFlag: vi.fn(),
      recordCanaryDecision: vi.fn(),
      emergencyCardAsOf: vi.fn(async (i) => {
        order.push("read");
        return { subjectId: i.subjectId, reason: i.reason, operatorId: i.operatorId };
      }),
      audit: vi.fn(async () => {
        order.push("audit");
        if (opts.auditFails) throw new Error("audit down");
      }),
    } as unknown as RunDeps["db"],
  };
  return { d, order, logs };
}

describe("card:as-of", () => {
  it("writes the audit event before printing the card", async () => {
    const { d, order, logs } = deps();
    expect(await runCommand([...BASE, "--execute"], d)).toBe(0);
    expect(order.indexOf("audit")).toBeLessThan(
      order.findIndex((o) => o.startsWith("log:{")),
    );
    const card = JSON.parse(logs[0]);
    expect(card).toMatchObject({ reason: "INC-1025", operatorId: "operator-1" });
    expect(d.db.audit).toHaveBeenCalledWith(
      expect.objectContaining({ command: "card:as-of", reason: "INC-1025" }),
    );
  });

  it("prints nothing when the audit write fails", async () => {
    const { d, logs } = deps({ auditFails: true });
    await expect(runCommand([...BASE, "--execute"], d)).rejects.toThrow(
      "audit down",
    );
    expect(logs.some((l) => l.startsWith("{"))).toBe(false);
  });

  it("rejects non-ISO timestamps before authenticating", async () => {
    const { d } = deps();
    const argv = BASE.map((a) => (a === "2026-12-01T10:00:00Z" ? "yesterday" : a));
    expect(await runCommand([...argv, "--execute"], d)).toBe(2);
    expect(d.authenticate).not.toHaveBeenCalled();
  });
});
