#!/usr/bin/env node
// Testnet rotation drill for treasury signers (issue #1034).
//
//   node scripts/key-ceremony-drill.mjs
//
// Walks the rotation order from ops/key-ceremony.md on Stellar testnet:
//   1. baseline: a payout signed by the current signer succeeds
//   2. add the new signer (signed by the current signer)
//   3. overlap: payouts signed by either signer succeed
//   4. remove the old signer (signed by the new signer)
//   5. assert: payouts signed by the old signer are rejected; by the new succeed
//
// All keys here are ephemeral testnet keys generated in memory and never
// printed. Only the step results are printed. The attester allowlist lives in
// a Soroban contract and is not exercised by this drill.

import { Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { fileURLToPath } from "node:url";

const HORIZON_URL = "https://horizon-testnet.stellar.org";
const FRIENDBOT_URL = "https://friendbot.stellar.org";
const server = new Horizon.Server(HORIZON_URL);

async function fund(publicKey) {
  const response = await fetch(`${FRIENDBOT_URL}/?addr=${encodeURIComponent(publicKey)}`);
  if (!response.ok) throw new Error(`friendbot funding failed (${response.status})`);
}

function rejectionCode(error) {
  return error?.response?.data?.extras?.result_codes?.transaction ?? error?.message ?? "unknown";
}

/** Submits a transaction from the treasury account, signed by `signers`. */
async function submit(treasury, signers, operations) {
  const account = await server.loadAccount(treasury.publicKey());
  const builder = new TransactionBuilder(account, {
    fee: "1000",
    networkPassphrase: Networks.TESTNET,
  }).setTimeout(60);
  for (const operation of operations) builder.addOperation(operation);
  const tx = builder.build();
  tx.sign(...signers);
  return server.submitTransaction(tx);
}

async function payout(treasury, sink, signers) {
  return submit(treasury, signers, [
    Operation.payment({ destination: sink.publicKey(), asset: Asset.native(), amount: "1" }),
  ]);
}

export async function runDrill() {
  const steps = [];
  const record = (name, ok, detail) => steps.push({ name, ok, detail });

  const treasury = Keypair.random();
  const sink = Keypair.random();
  const oldSigner = Keypair.random();
  const newSigner = Keypair.random();

  await fund(treasury.publicKey());
  await fund(sink.publicKey());

  // Setup: the treasury's own master key installs the current signer, then is disabled.
  await submit(treasury, [treasury], [
    Operation.setOptions({ signer: { ed25519PublicKey: oldSigner.publicKey(), weight: 1 } }),
  ]);
  await submit(treasury, [treasury], [Operation.setOptions({ masterWeight: 0 })]);

  // 1. Baseline.
  await payout(treasury, sink, [oldSigner]);
  record("baseline payout signed by current signer", true);

  // 2. Add the new signer.
  await submit(treasury, [oldSigner], [
    Operation.setOptions({ signer: { ed25519PublicKey: newSigner.publicKey(), weight: 1 } }),
  ]);
  record("add new signer", true);

  // 3. Overlap window: both signers must work.
  await payout(treasury, sink, [newSigner]);
  record("payout signed by new signer during overlap", true);
  await payout(treasury, sink, [oldSigner]);
  record("payout signed by old signer during overlap", true);

  // 4. Remove the old signer, authorized by the new one.
  await submit(treasury, [newSigner], [
    Operation.setOptions({ signer: { ed25519PublicKey: oldSigner.publicKey(), weight: 0 } }),
  ]);
  record("remove old signer", true);

  // 5. Post-rotation assertions.
  try {
    await payout(treasury, sink, [oldSigner]);
    record("old signer rejected after removal", false, "payout unexpectedly succeeded");
  } catch (error) {
    record("old signer rejected after removal", true, rejectionCode(error));
  }
  try {
    await payout(treasury, sink, [newSigner]);
    record("payout signed by new signer after rotation", true);
  } catch (error) {
    record("payout signed by new signer after rotation", false, rejectionCode(error));
  }

  return { ok: steps.every((step) => step.ok), steps };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runDrill()
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.ok ? 0 : 1;
    })
    .catch((error) => {
      console.error(`key-ceremony-drill: ${error.message}`);
      process.exitCode = 1;
    });
}
