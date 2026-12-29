import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(__dirname, "bootstrap-local-stellar.sh");
const WASM_BYTES = Buffer.from("\0asm-test-fixture");
const WASM_SHA256 = createHash("sha256").update(WASM_BYTES).digest("hex");

// Stub `curl`: serves the fixture WASM for the release download, reports a
// healthy RPC for getHealth, and succeeds for Horizon /health. Every call is
// logged so tests can assert what the script attempted.
const CURL_STUB = `#!/usr/bin/env bash
echo "curl $*" >> "$STUB_LOG"
out=""
url=""
prev=""
for arg in "$@"; do
  if [[ "$prev" == "-o" ]]; then out="$arg"; fi
  if [[ "$arg" == http* ]]; then url="$arg"; fi
  prev="$arg"
done
if [[ "$url" == *"/releases/"* ]]; then
  cp "$STUB_WASM" "$out"
  exit 0
fi
if [[ " $* " == *"getHealth"* ]]; then
  echo '{"jsonrpc":"2.0","id":1,"result":{"status":"healthy"}}'
fi
exit 0
`;

// Stub `stellar`: resolves a funded identity address and returns a contract id
// from `contract deploy`.
const STELLAR_STUB = `#!/usr/bin/env bash
echo "stellar $*" >> "$STUB_LOG"
case "$1 $2" in
  "keys address") echo "GTESTDEPLOYER" ;;
  "keys generate") exit 0 ;;
  "contract deploy") echo "CTESTCONTRACT" ;;
  *) exit 1 ;;
esac
`;

describe("bootstrap-local-stellar.sh WASM pinning", () => {
  let dir: string;
  let stubDir: string;
  let wasmPath: string;
  let logPath: string;
  let envPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bootstrap-stellar-"));
    stubDir = join(dir, "bin");
    wasmPath = join(dir, "fixture.wasm");
    logPath = join(dir, "calls.log");
    envPath = join(dir, ".env.local");
    writeFileSync(wasmPath, WASM_BYTES);
    writeFileSync(logPath, "");
    mkdirSync(stubDir);
    writeFileSync(join(stubDir, "curl"), CURL_STUB);
    writeFileSync(join(stubDir, "stellar"), STELLAR_STUB);
    chmodSync(join(stubDir, "curl"), 0o755);
    chmodSync(join(stubDir, "stellar"), 0o755);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(pin: string | undefined) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${stubDir}:${process.env.PATH ?? ""}`,
      STUB_LOG: logPath,
      STUB_WASM: wasmPath,
      ENV_FILE: envPath,
      STELLAR_IDENTITY: "test-identity",
    };
    if (pin === undefined) delete env.ATTESTATION_WASM_SHA256;
    else env.ATTESTATION_WASM_SHA256 = pin;
    const result = spawnSync("bash", [SCRIPT], { env, cwd: dir, encoding: "utf8" });
    const calls = readFileSync(logPath, "utf8");
    return { status: result.status, stderr: result.stderr, calls };
  }

  it("deploys when the downloaded WASM matches the pinned sha256", () => {
    const result = run(WASM_SHA256);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`verified contract WASM sha256 ${WASM_SHA256}`);
    expect(result.calls).toContain("stellar contract deploy");
    expect(readFileSync(envPath, "utf8")).toContain("STELLAR_ATTESTATION_CONTRACT_ID=CTESTCONTRACT");
  });

  it("refuses to deploy when the WASM does not match the pin", () => {
    const wrongPin = "0".repeat(64);
    const result = run(wrongPin);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("does not match pinned");
    expect(result.calls).not.toContain("stellar contract deploy");
    expect(existsSync(envPath)).toBe(false);
  });

  it("fails closed before touching the network when no pin is set", () => {
    const result = run(undefined);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ATTESTATION_WASM_SHA256 must be set");
    expect(result.calls).toBe("");
  });

  it("rejects a malformed pin (uppercase or wrong length)", () => {
    expect(run(WASM_SHA256.toUpperCase()).status).not.toBe(0);
    expect(run("abc123").status).not.toBe(0);
  });
});
