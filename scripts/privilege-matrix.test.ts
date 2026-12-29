import { describe, expect, it } from "vitest";
import {
  assertionFailures,
  diffSnapshots,
  renderSnapshot,
} from "./privilege-matrix.mjs";

const grant = (
  object: string,
  grantee: string,
  privilege: string,
  grantable = false,
) => ({ kind: "relation", object, grantee, privilege, grantable });

describe("renderSnapshot", () => {
  it("is independent of input order and drops duplicate rows", () => {
    const a = [
      grant("public.profiles", "authenticated", "SELECT"),
      grant("public.profiles", "anon", "SELECT"),
      grant("public.profiles", "anon", "SELECT"),
    ];
    const b = [...a].reverse();
    const defs = [
      { object: "public.z(uuid)", owner: "postgres" },
      { object: "public.a()", owner: "postgres" },
    ];
    expect(renderSnapshot({ grants: a, securityDefiner: defs })).toBe(
      renderSnapshot({ grants: b, securityDefiner: [...defs].reverse() }),
    );
  });

  it("renders each grant as a quoted, sorted entry", () => {
    const yaml = renderSnapshot({
      grants: [grant("public.profiles", "anon", "SELECT")],
      securityDefiner: [],
    });
    expect(yaml).toContain(
      [
        "grants:",
        '  - kind: "relation"',
        '    object: "public.profiles"',
        '    grantee: "anon"',
        '    privilege: "SELECT"',
        "    grantable: false",
      ].join("\n"),
    );
    expect(yaml).toContain("security_definer: []");
  });
});

describe("diffSnapshots", () => {
  it("reports a grant added to anon as a change", () => {
    const before = renderSnapshot({
      grants: [grant("public.profiles", "authenticated", "SELECT")],
      securityDefiner: [],
    });
    const after = renderSnapshot({
      grants: [
        grant("public.profiles", "anon", "SELECT"),
        grant("public.profiles", "authenticated", "SELECT"),
      ],
      securityDefiner: [],
    });
    const diff = diffSnapshots(before, after);
    expect(diff).toContain('+     grantee: "anon"');
    expect(diffSnapshots(after, after)).toEqual([]);
  });
});

describe("assertionFailures", () => {
  it("passes when anon has no PHI privileges and only allowlisted RPCs", () => {
    expect(
      assertionFailures({
        phiPrivileges: [],
        anonRoutines: ["public.get_emergency_card(uuid)"],
      }),
    ).toEqual([]);
  });

  it("flags anon privileges on PHI tables and unlisted RPCs", () => {
    expect(
      assertionFailures({
        phiPrivileges: [["profiles", "SELECT"]],
        anonRoutines: ["public.get_emergency_card(uuid)", "public.leak(text)"],
      }),
    ).toEqual([
      "anon holds SELECT on PHI table public.profiles",
      "anon has EXECUTE on non-allowlisted RPC public.leak(text)",
    ]);
  });
});
