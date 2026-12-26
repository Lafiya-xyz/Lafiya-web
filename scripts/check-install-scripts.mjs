import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Package-name and version key used to match lockfile entries to the allowlist. */
export function allowlistKey(name, version) {
  return `${name}@${version}`;
}

/**
 * Returns the `name@version` of every package-lock.json entry that declares
 * install scripts (`hasInstallScript`). The lockfile root (key "") is ignored.
 * Exported separately so the parse can be tested without a real lockfile
 * (Issue #1036).
 */
export function findInstallScriptPackages(lockfile) {
  const found = [];
  for (const [path, entry] of Object.entries(lockfile.packages ?? {})) {
    if (path === "" || !entry.hasInstallScript) continue;
    const name =
      entry.name ?? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    found.push({ path, name, version: entry.version ?? "" });
  }
  return found;
}

/** Returns install-script packages whose name@version is not in the allowlist. */
export function findUnlistedInstallScripts(lockfile, allowlist) {
  const allowed = new Set(
    (allowlist.packages ?? []).map((pkg) => allowlistKey(pkg.name, pkg.version)),
  );
  return findInstallScriptPackages(lockfile).filter(
    ({ name, version }) => !allowed.has(allowlistKey(name, version)),
  );
}

function main() {
  const root = process.cwd();
  const lockfile = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const allowlist = JSON.parse(
    readFileSync(join(root, "scripts", "install-script-allowlist.json"), "utf8"),
  );
  const unlisted = findUnlistedInstallScripts(lockfile, allowlist);

  if (unlisted.length > 0) {
    console.error(
      "Dependencies declare install scripts that are not on scripts/install-script-allowlist.json:",
    );
    for (const { path, name, version } of unlisted) {
      console.error(`  ${name}@${version} (${path})`);
    }
    console.error(
      "Install scripts are disabled by default (.npmrc ignore-scripts=true), so these packages will not run their scripts.\n" +
        "To add one: review the package and its install script, then add a {name, version, rebuild, reason} entry to scripts/install-script-allowlist.json.\n" +
        "Follow the install-script review process in SECURITY.md. Do not add entries without a security reviewer's approval.",
    );
    process.exit(1);
  }

  console.log("All dependencies with install scripts are on the reviewed allowlist.");
}

// Only run as a CLI when executed directly, not when imported by the test.
if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
