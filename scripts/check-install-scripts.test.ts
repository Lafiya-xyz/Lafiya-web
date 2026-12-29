import { describe, expect, it } from "vitest";
import {
  findInstallScriptPackages,
  findUnlistedInstallScripts,
} from "./check-install-scripts.mjs";

const lockfile = {
  packages: {
    "": { name: "lafiya-web" },
    "node_modules/esbuild": { version: "0.25.12", hasInstallScript: true },
    "node_modules/left-pad": { version: "1.3.0" },
    "node_modules/@scope/native": { version: "2.0.0", hasInstallScript: true },
    "node_modules/tsup/node_modules/esbuild": { version: "0.27.7", hasInstallScript: true },
  },
};

const allowlist = {
  packages: [
    { name: "esbuild", version: "0.25.12", rebuild: false, reason: "test" },
    { name: "esbuild", version: "0.27.7", rebuild: false, reason: "test" },
  ],
};

describe("findInstallScriptPackages", () => {
  it("returns only entries that declare install scripts, with scoped names resolved", () => {
    expect(findInstallScriptPackages(lockfile)).toEqual([
      { path: "node_modules/esbuild", name: "esbuild", version: "0.25.12" },
      { path: "node_modules/@scope/native", name: "@scope/native", version: "2.0.0" },
      { path: "node_modules/tsup/node_modules/esbuild", name: "esbuild", version: "0.27.7" },
    ]);
  });
});

describe("findUnlistedInstallScripts", () => {
  it("flags install-script packages whose name@version is not allowlisted", () => {
    expect(findUnlistedInstallScripts(lockfile, allowlist)).toEqual([
      { path: "node_modules/@scope/native", name: "@scope/native", version: "2.0.0" },
    ]);
  });

  it("flags an allowlisted package at a different version", () => {
    const bumped = {
      packages: { "node_modules/esbuild": { version: "0.26.0", hasInstallScript: true } },
    };
    expect(findUnlistedInstallScripts(bumped, allowlist)).toHaveLength(1);
  });

  it("passes when every install-script package is allowlisted", () => {
    const clean = {
      packages: {
        "node_modules/esbuild": { version: "0.25.12", hasInstallScript: true },
      },
    };
    expect(findUnlistedInstallScripts(clean, allowlist)).toEqual([]);
  });
});
