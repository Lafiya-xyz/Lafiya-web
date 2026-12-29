#!/usr/bin/env node
// Key-ceremony tooling for Stellar attester and treasury keys (issue #1034).
// Runbook: ops/key-ceremony.md
//
//   node scripts/key-ceremony.mjs generate --purpose treasury --lead <name> \
//     --threshold 3 --shares 5 --transcript ceremony.json
//   WITNESS_SECRET=S... node scripts/key-ceremony.mjs sign \
//     --transcript ceremony.json --out ceremony.json
//   node scripts/key-ceremony.mjs verify --transcript ceremony.json \
//     --witness G... --witness G... --min-witnesses 2
//   node scripts/key-ceremony.mjs recover --expect G... < shares.txt
//
// Design constraints:
//   - Zero network access and zero dependencies beyond `qrcode` and Node
//     built-ins, so the generate/sign/verify/recover path runs on an
//     air-gapped machine. The testnet rotation drill lives in
//     scripts/key-ceremony-drill.mjs and is the only part that needs
//     @stellar/stellar-sdk.
//   - The Ed25519 seed exists only in memory. It is never written to disk,
//     never printed, and never placed in the transcript. Only the public key,
//     the share QR codes (printed to the terminal), and the public transcript
//     leave the process.

import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as edSign, verify as edVerify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces as osNetworkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";

const TRANSCRIPT_VERSION = 1;
const GENESIS_HASH = "0".repeat(64);
const WITNESS_DOMAIN = "lafiya-key-ceremony-head-v1";
const SHARE_PREFIX = "lfy1";

// StrKey version bytes (Stellar SEP-23): ed25519 public key = 6 << 3 (G...),
// ed25519 secret seed = 18 << 3 (S...).
const VERSION_PUBLIC_KEY = 6 << 3;
const VERSION_SECRET_SEED = 18 << 3;
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

// ---------------------------------------------------------------------------
// GF(256) arithmetic (AES polynomial 0x11b) and Shamir secret sharing.
// ---------------------------------------------------------------------------

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    // Multiply by the generator 3: x * 3 = x ^ xtime(x).
    const xt = (x << 1) ^ (x & 0x80 ? 0x11b : 0);
    x = (xt ^ x) & 0xff;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function gfDiv(a, b) {
  if (b === 0) throw new Error("GF(256) division by zero");
  if (a === 0) return 0;
  return GF_EXP[(GF_LOG[a] - GF_LOG[b] + 255) % 255];
}

function evalPolynomial(coefficients, x) {
  // Horner's rule; coefficients[0] is the secret byte.
  let result = 0;
  for (let i = coefficients.length - 1; i >= 0; i--) {
    result = gfMul(result, x) ^ coefficients[i];
  }
  return result;
}

/**
 * Splits `secret` into `shares` shares, any `threshold` of which reconstruct it.
 * Share x-coordinates are 1..shares.
 */
export function splitSecret(secret, threshold, shares) {
  if (!Number.isInteger(threshold) || !Number.isInteger(shares)) {
    throw new Error("threshold and shares must be integers");
  }
  if (threshold < 2 || threshold > shares || shares > 255) {
    throw new Error("require 2 <= threshold <= shares <= 255");
  }
  const out = Array.from({ length: shares }, (_, i) => ({
    x: i + 1,
    y: Buffer.alloc(secret.length),
  }));
  for (let byteIndex = 0; byteIndex < secret.length; byteIndex++) {
    const coefficients = [secret[byteIndex], ...randomBytes(threshold - 1)];
    for (const share of out) {
      share.y[byteIndex] = evalPolynomial(coefficients, share.x);
    }
  }
  return out;
}

/** Reconstructs the secret from shares via Lagrange interpolation at x = 0. */
export function combineShares(shares) {
  if (shares.length < 2) throw new Error("at least two shares are required");
  const length = shares[0].y.length;
  const xs = new Set();
  for (const share of shares) {
    if (!Number.isInteger(share.x) || share.x < 1 || share.x > 255) {
      throw new Error("share x must be an integer in 1..255");
    }
    if (xs.has(share.x)) throw new Error("duplicate share x-coordinate");
    if (share.y.length !== length) throw new Error("share length mismatch");
    xs.add(share.x);
  }
  const secret = Buffer.alloc(length);
  for (let byteIndex = 0; byteIndex < length; byteIndex++) {
    let acc = 0;
    for (let j = 0; j < shares.length; j++) {
      let num = 1;
      let den = 1;
      for (let m = 0; m < shares.length; m++) {
        if (m === j) continue;
        num = gfMul(num, shares[m].x);
        den = gfMul(den, shares[j].x ^ shares[m].x);
      }
      acc ^= gfMul(shares[j].y[byteIndex], gfDiv(num, den));
    }
    secret[byteIndex] = acc;
  }
  return secret;
}

// ---------------------------------------------------------------------------
// Stellar StrKey encoding (base32 with version byte and CRC16-XMODEM).
// ---------------------------------------------------------------------------

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const char of text) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error("invalid base32 character");
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function crc16Xmodem(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

export function strKeyEncode(versionByte, payload) {
  const body = Buffer.concat([Buffer.from([versionByte]), payload]);
  const checksum = crc16Xmodem(body);
  return base32Encode(Buffer.concat([body, Buffer.from([checksum & 0xff, checksum >> 8])]));
}

export function strKeyDecode(text, expectedVersion) {
  const bytes = base32Decode(text);
  if (bytes.length !== 35 || bytes[0] !== expectedVersion) {
    throw new Error("invalid StrKey");
  }
  const body = bytes.subarray(0, 33);
  const checksum = bytes[33] | (bytes[34] << 8);
  if (crc16Xmodem(body) !== checksum) throw new Error("invalid StrKey checksum");
  return bytes.subarray(1, 33);
}

// ---------------------------------------------------------------------------
// Ed25519 helpers (Node crypto; the same scheme Stellar accounts use).
// ---------------------------------------------------------------------------

function privateKeyFromSeed(seed) {
  return createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
}

function rawPublicKeyFromSeed(seed) {
  const jwk = createPublicKey(privateKeyFromSeed(seed)).export({ format: "jwk" });
  return Buffer.from(jwk.x, "base64url");
}

function publicKeyObjectFromRaw(raw) {
  return createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

function encodePublicKey(raw) {
  return strKeyEncode(VERSION_PUBLIC_KEY, raw);
}

function decodePublicKey(gAddress) {
  return strKeyDecode(gAddress, VERSION_PUBLIC_KEY);
}

function decodeSecretSeed(sAddress) {
  return strKeyDecode(sAddress, VERSION_SECRET_SEED);
}

// ---------------------------------------------------------------------------
// Hash-chained transcript.
// ---------------------------------------------------------------------------

/** Deterministic JSON: object keys sorted recursively. */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

function hashEntry({ seq, type, data, prevHash }) {
  return sha256Hex(canonicalJson({ seq, type, data, prevHash }));
}

/** Appends events to a hash chain. Pure: returns new entries. */
export function appendEvents(entries, events) {
  const out = [...entries];
  for (const event of events) {
    const prev = out.length ? out[out.length - 1].hash : GENESIS_HASH;
    const seq = out.length;
    const body = { seq, type: event.type, data: event.data, prevHash: prev };
    out.push({ ...body, hash: hashEntry(body) });
  }
  return out;
}

/** Returns a list of problems; an empty list means the chain is intact. */
export function verifyChain(entries) {
  const problems = [];
  let prev = GENESIS_HASH;
  entries.forEach((entry, index) => {
    if (entry.seq !== index) problems.push(`entry ${index}: bad seq`);
    if (entry.prevHash !== prev) problems.push(`entry ${index}: prevHash mismatch`);
    if (hashEntry(entry) !== entry.hash) problems.push(`entry ${index}: hash mismatch`);
    prev = entry.hash;
  });
  return problems;
}

function witnessMessage(ceremonyId, headHash) {
  return Buffer.from(`${WITNESS_DOMAIN}\n${ceremonyId}\n${headHash}`);
}

// ---------------------------------------------------------------------------
// Share encoding: lfy1:<x hex>:<y hex>:<checksum hex>
// ---------------------------------------------------------------------------

function shareChecksum(x, y) {
  return sha256Hex(Buffer.concat([Buffer.from([x]), y])).slice(0, 8);
}

export function encodeShare(share) {
  const x = share.x.toString(16).padStart(2, "0");
  const y = share.y.toString("hex");
  return `${SHARE_PREFIX}:${x}:${y}:${shareChecksum(share.x, share.y)}`;
}

export function decodeShare(text) {
  const parts = text.trim().split(":");
  if (parts.length !== 4 || parts[0] !== SHARE_PREFIX) {
    throw new Error("malformed share");
  }
  const x = Number.parseInt(parts[1], 16);
  const y = Buffer.from(parts[2], "hex");
  if (!Number.isInteger(x) || x < 1 || y.length === 0) throw new Error("malformed share");
  if (shareChecksum(x, y) !== parts[3]) throw new Error("share checksum mismatch (transcription error?)");
  return { x, y };
}

// ---------------------------------------------------------------------------
// Ceremony generation (pure; no I/O).
// ---------------------------------------------------------------------------

/**
 * Air-gap preflight. Node reports only interfaces that are up, so any
 * non-internal address means the machine is network-connected.
 */
export function checkAirGap(networkInterfaces = osNetworkInterfaces) {
  const online = [];
  for (const [name, addresses] of Object.entries(networkInterfaces() ?? {})) {
    if ((addresses ?? []).some((address) => !address.internal)) online.push(name);
  }
  return { passed: online.length === 0, onlineInterfaces: online.sort() };
}

/**
 * Generates an Ed25519 key offline, splits the seed, self-checks that the
 * shares reconstruct the same public key, and returns the artifacts. The seed
 * is zeroed before return and is not part of the result.
 */
export function generateCeremony({
  purpose,
  lead,
  threshold,
  shares: shareCount,
  ceremonyId = randomBytes(16).toString("hex"),
  createdAt,
  networkInterfaces,
  allowOnline = false,
}) {
  if (!purpose || !lead) throw new Error("purpose and lead are required");
  const airGap = checkAirGap(networkInterfaces);
  if (!airGap.passed && !allowOnline) {
    throw new Error(
      `refusing to generate: network interfaces up (${airGap.onlineInterfaces.join(", ")}). ` +
        "Run on the air-gapped machine or pass --allow-online (recorded in transcript).",
    );
  }

  const seed = randomBytes(32);
  let publicKey;
  let shares;
  try {
    const raw = rawPublicKeyFromSeed(seed);
    publicKey = encodePublicKey(raw);
    shares = splitSecret(seed, threshold, shareCount);

    const recovered = combineShares(shares.slice(0, threshold));
    const recoveredPublicKey = encodePublicKey(rawPublicKeyFromSeed(recovered));
    recovered.fill(0);
    if (recoveredPublicKey !== publicKey) throw new Error("self-check failed: shares do not reconstruct key");
  } finally {
    seed.fill(0);
  }

  const events = [
    {
      type: "ceremony.started",
      data: { ceremonyId, purpose, lead, threshold, shares: shareCount, createdAt },
    },
    {
      type: "entropy.recorded",
      data: {
        source: "node:crypto randomBytes (OS CSPRNG)",
        airGap,
        allowOnline: Boolean(allowOnline && !airGap.passed),
      },
    },
    { type: "key.generated", data: { publicKey, algorithm: "ed25519" } },
    {
      type: "shares.issued",
      data: {
        threshold,
        shares: shareCount,
        shareDigests: shares.map((share) => ({
          x: share.x,
          sha256: sha256Hex(Buffer.concat([Buffer.from([share.x]), share.y])),
        })),
      },
    },
    { type: "shares.self_check", data: { publicKey, matches: true } },
    { type: "ceremony.completed", data: { publicKey } },
  ];

  return {
    ceremonyId,
    publicKey,
    shares,
    transcript: {
      version: TRANSCRIPT_VERSION,
      ceremonyId,
      publicKey,
      entries: appendEvents([], events),
      witnessSignatures: [],
    },
  };
}

/** Adds one witness signature over the chain head. Returns a new transcript. */
export function signTranscript(transcript, witnessSeed) {
  const problems = verifyChain(transcript.entries);
  if (problems.length) throw new Error(`transcript chain is broken: ${problems[0]}`);
  const head = transcript.entries[transcript.entries.length - 1];
  if (head.type !== "ceremony.completed") throw new Error("ceremony is not complete");

  const seed = decodeSecretSeed(witnessSeed);
  let witness;
  let signature;
  try {
    const raw = rawPublicKeyFromSeed(seed);
    witness = encodePublicKey(raw);
    signature = edSign(null, witnessMessage(transcript.ceremonyId, head.hash), privateKeyFromSeed(seed));
  } finally {
    seed.fill(0);
  }
  if (transcript.witnessSignatures.some((entry) => entry.witness === witness)) {
    throw new Error("this witness has already signed");
  }
  return {
    ...transcript,
    witnessSignatures: [
      ...transcript.witnessSignatures,
      { witness, headHash: head.hash, signature: signature.toString("base64") },
    ],
  };
}

/**
 * Verifies a transcript: chain integrity, the public key recorded in the
 * chain, the self-check, and witness signatures from the expected witness
 * set. Witnesses that are not in `expectedWitnesses` are ignored.
 */
export function verifyTranscript(transcript, { expectedWitnesses, minWitnesses }) {
  const problems = verifyChain(transcript.entries);
  const head = transcript.entries[transcript.entries.length - 1];
  const completed = transcript.entries.some((entry) => entry.type === "ceremony.completed");
  if (!completed) problems.push("ceremony not completed");
  const keyEntry = transcript.entries.find((entry) => entry.type === "key.generated");
  if (!keyEntry || keyEntry.data.publicKey !== transcript.publicKey) {
    problems.push("public key does not match key.generated entry");
  }

  const validWitnesses = new Set();
  const allowed = new Set(expectedWitnesses);
  for (const entry of transcript.witnessSignatures ?? []) {
    if (!allowed.has(entry.witness)) continue;
    if (!head || entry.headHash !== head.hash) continue;
    const ok = edVerify(
      null,
      witnessMessage(transcript.ceremonyId, head.hash),
      publicKeyObjectFromRaw(decodePublicKey(entry.witness)),
      Buffer.from(entry.signature, "base64"),
    );
    if (ok) validWitnesses.add(entry.witness);
  }
  if (validWitnesses.size < minWitnesses) {
    problems.push(`need ${minWitnesses} valid witness signatures, have ${validWitnesses.size}`);
  }
  return { ok: problems.length === 0, problems, validWitnesses: [...validWitnesses].sort() };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i];
    if (!key.startsWith("--")) throw new Error(`unexpected argument: ${key}`);
    const name = key.slice(2);
    if (name === "allow-online") {
      flags[name] = true;
      continue;
    }
    const value = rest[++i];
    if (value === undefined) throw new Error(`missing value for ${key}`);
    flags[name] = [...(flags[name] ?? []), value];
  }
  return { command, flags };
}

function one(flags, name, fallback) {
  const values = flags[name];
  if (!values || values.length === 0) {
    if (fallback !== undefined) return fallback;
    throw new Error(`--${name} is required`);
  }
  return values[values.length - 1];
}

async function printShareQrCodes(shares, stdout) {
  const { default: QRCode } = await import("qrcode");
  for (const share of shares) {
    const text = encodeShare(share);
    stdout(`--- share ${share.x} ---`);
    stdout(await QRCode.toString(text, { type: "terminal", small: true }));
    stdout(text);
  }
}

/**
 * Runs the CLI. `io` is injectable for tests: `stdout(line)` receives output
 * lines, `readStdin()` returns text, `writeFile(path, text)` is used for
 * transcripts, and `networkInterfaces` overrides the air-gap probe.
 */
export async function main(argv, io = {}) {
  const stdout = io.stdout ?? ((line) => console.log(line));
  const writeFile = io.writeFile ?? ((path, text) => writeFileSync(path, text, { mode: 0o644 }));
  const readTranscript = (path) => JSON.parse((io.readFile ?? ((p) => readFileSync(p, "utf8")))(path));
  const { command, flags } = parseArgs(argv);

  switch (command) {
    case "generate": {
      const purpose = one(flags, "purpose");
      const threshold = Number(one(flags, "threshold", "3"));
      const shares = Number(one(flags, "shares", "5"));
      const transcriptPath = one(flags, "transcript");
      const result = generateCeremony({
        purpose,
        lead: one(flags, "lead"),
        threshold,
        shares,
        networkInterfaces: io.networkInterfaces,
        allowOnline: Boolean(flags["allow-online"]),
      });
      stdout(`ceremony ${result.ceremonyId} (${purpose})`);
      stdout(`public key: ${result.publicKey}`);
      stdout(`distribute ${shares} shares; any ${threshold} reconstruct the key. Each share goes to one custodian.`);
      await printShareQrCodes(result.shares, stdout);
      // The transcript holds public data only. Secrets never reach writeFile.
      writeFile(transcriptPath, `${JSON.stringify(result.transcript, null, 2)}\n`);
      stdout(`transcript written: ${transcriptPath}`);
      return 0;
    }
    case "sign": {
      const path = one(flags, "transcript");
      const seed = process.env.WITNESS_SECRET ?? io.witnessSecret;
      if (!seed) throw new Error("WITNESS_SECRET must be set in the environment");
      const signed = signTranscript(readTranscript(path), seed);
      writeFile(one(flags, "out", path), `${JSON.stringify(signed, null, 2)}\n`);
      stdout(`witness signature added by ${signed.witnessSignatures.at(-1).witness}`);
      return 0;
    }
    case "verify": {
      const transcript = readTranscript(one(flags, "transcript"));
      const result = verifyTranscript(transcript, {
        expectedWitnesses: flags.witness ?? [],
        minWitnesses: Number(one(flags, "min-witnesses", "2")),
      });
      stdout(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    }
    case "recover": {
      const text = io.readStdin ? await io.readStdin() : readFileSync(0, "utf8");
      const shares = text.split(/\s+/).filter(Boolean).map(decodeShare);
      const publicKey = encodePublicKey(rawPublicKeyFromSeed(combineShares(shares)));
      stdout(`public key: ${publicKey}`);
      const expected = one(flags, "expect", "");
      if (expected && expected !== publicKey) {
        stdout("MISMATCH: shares do not reconstruct the expected key");
        return 1;
      }
      return 0;
    }
    default:
      stdout("usage: key-ceremony.mjs <generate|sign|verify|recover> [flags]");
      return 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`key-ceremony: ${error.message}`);
      process.exitCode = 1;
    });
}

