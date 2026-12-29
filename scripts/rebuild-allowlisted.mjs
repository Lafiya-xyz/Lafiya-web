// Issue #1036: dependency install scripts are disabled by default (see
// `.npmrc`). This script is the single reviewed record of which packages in
// package-lock.json declare install scripts, and of which of those are
// rebuilt explicitly.
//
//   node scripts/rebuild-allowlisted.mjs --check    fail if the lockfile has an
//                                                   install-script package that
//                                                   is not reviewed below (or a
//                                                   reviewed entry is stale)
//   node scripts/rebuild-allowlisted.mjs --rebuild  run `npm rebuild` for the
//                                                   entries marked rebuild: true
//
// Adding an entry requires a PR review from the Workflows/Supply-chain owner
// (see SECURITY.md, "Dependency install scripts").

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Reviewed install-script packages. Versions are exact pins and must match the
 * lockfile exactly; any upgrade must be re-reviewed.
 *
 * `rebuild: true`  -> the package needs a native build step; `npm rebuild` runs
 *                     its scripts explicitly.
 * `rebuild: false` -> the package's install script is not required for the
 *                     package to work (prebuilt binaries ship via optional
 *                     dependencies), so the script is never run.
 */
export const ALLOWLIST = {
  esbuild: {
    versions: ["0.21.5", "0.25.12", "0.27.7"],
    rebuild: false,
    reason:
      "Native binary is delivered via the platform optionalDependency @esbuild/*; the install script only verifies it. The Dockerfile already builds with --ignore-scripts, which runs build:sw through esbuild.",
  },
  "unrs-resolver": {
    versions: ["1.12.2"],
    rebuild: false,
    reason:
      "Native resolver binding is delivered via platform optionalDependencies; dev-only (eslint import resolution).",
  },
  fsevents: {
    versions: ["2.3.3"],
    rebuild: true,
    reason:
      "macOS-only native file watcher used by the dev server. Optional; skipped where it is not installed.",
  },
};

/** Package name from a lockfile `packages` key, e.g. `node_modules/@a/b` -> `@a/b`. */
export function packageNameFromLockPath(lockPath) {
  const index = lockPath.lastIndexOf("node_modules/");
  return index === -1 ? lockPath : lockPath.slice(index + "node_modules/".length);
}

/**
 * Returns every `{ name, version, path }` in the lockfile's `packages` map that
 * declares an install script (preinstall/install/postinstall).
 */
export function findInstallScriptPackages(lockfile) {
  const found = [];
  for (const [path, meta] of Object.entries(lockfile.packages ?? {})) {
    if (path === "" || !meta?.hasInstallScript) continue;
    found.push({ name: packageNameFromLockPath(path), version: meta.version, path });
  }
  return found;
}

/**
 * Compares lockfile install-script packages against the allowlist. Returns the
 * packages that are not reviewed and the reviewed (name, version) pairs that no
 * longer appear in the lockfile. Both directions are checked so the allowlist
 * cannot silently drift from the lockfile.
 */
export function compareWithAllowlist(lockfile, allowlist = ALLOWLIST) {
  const installScriptPackages = findInstallScriptPackages(lockfile);
  const unlisted = installScriptPackages.filter(
    ({ name, version }) => !allowlist[name]?.versions.includes(version),
  );

  const stale = [];
  for (const [name, entry] of Object.entries(allowlist)) {
    for (const version of entry.versions) {
      const present = installScriptPackages.some(
        (pkg) => pkg.name === name && pkg.version === version,
      );
      if (!present) stale.push({ name, version });
    }
  }
  return { unlisted, stale };
}

function readLockfile(root) {
  return JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
}

function check(root) {
  const { unlisted, stale } = compareWithAllowlist(readLockfile(root));
  if (unlisted.length === 0 && stale.length === 0) {
    console.log("All packages with install scripts are on the reviewed allowlist.");
    return 0;
  }

  for (const { name, version, path } of unlisted) {
    console.error(
      `::error::${name}@${version} (${path}) declares install scripts but is not on the allowlist in scripts/rebuild-allowlisted.mjs.`,
    );
  }
  for (const { name, version } of stale) {
    console.error(
      `::error::Allowlisted ${name}@${version} no longer has install scripts in package-lock.json. Remove it from scripts/rebuild-allowlisted.mjs.`,
    );
  }
  console.error(
    "To add a package: review what its install script does, then add it to ALLOWLIST with the exact version, `rebuild: true` only if it needs a native build step, and a reason. See SECURITY.md, \"Dependency install scripts\".",
  );
  return 1;
}

/** Installed version of `name` under `root/node_modules`, or null when it is not installed. */
function installedVersion(root, name) {
  const manifest = join(root, "node_modules", name, "package.json");
  if (!existsSync(manifest)) return null;
  return JSON.parse(readFileSync(manifest, "utf8")).version;
}

function rebuild(root) {
  for (const [name, entry] of Object.entries(ALLOWLIST)) {
    if (!entry.rebuild) continue;

    const version = installedVersion(root, name);
    if (version === null) {
      console.log(`Skipping ${name}: not installed on this platform.`);
      continue;
    }
    if (!entry.versions.includes(version)) {
      console.error(
        `::error::Installed ${name}@${version} is not a reviewed version (${entry.versions.join(", ")}). Run npm ci first.`,
      );
      return 1;
    }

    console.log(`Rebuilding ${name}@${version}`);
    // --ignore-scripts=false overrides the repo-wide .npmrc default for this
    // one reviewed package only.
    execFileSync("npm", ["rebuild", name, "--ignore-scripts=false"], {
      cwd: root,
      stdio: "inherit",
    });
  }
  return 0;
}

function main() {
  const root = process.cwd();
  const mode = process.argv[2];
  if (mode === "--check") process.exit(check(root));
  if (mode === "--rebuild") process.exit(rebuild(root));
  console.error("Usage: node scripts/rebuild-allowlisted.mjs --check | --rebuild");
  process.exit(2);
}

// Only run as a CLI when executed directly, not when imported by the test.
if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
