# Key ceremony runbook (Stellar attester and treasury keys)

Issue #1034. Tooling: `scripts/key-ceremony.mjs`. Tests: `scripts/key-ceremony.test.ts`.

Attester and treasury keys anchor the trust and payout model. They are
generated only through this ceremony, never on a developer laptop, and never
with ad hoc shell commands.

## Roles

| Role | Count | Responsibility |
| --- | --- | --- |
| Ceremony lead | 1 | Runs the CLI on the air-gapped machine, owns the transcript, and records deviations. |
| Witness | 2 or more | Independent observers. Each checks the procedure, then signs the transcript head with their own Stellar key. Witnesses must not be the ceremony lead. |
| Custodian | 5 (for 3-of-5) | Each holds exactly one printed share. A custodian never holds more than one share. |

Witnesses and custodians should be different people. Where practical, no two
custodians should share an office or a device.

## Air-gapped machine checklist

1. Use a dedicated machine that has never been used for development. Boot from
   read-only or freshly imaged media.
2. Disable Wi-Fi and Bluetooth in firmware, remove network cables, and confirm
   there are no active interfaces. `scripts/key-ceremony.mjs` refuses to run if
   any non-loopback interface is up, unless `--allow-online` is passed. That
   flag is recorded in the transcript and must be justified in the ceremony log.
3. Install only Node.js (version 24 or later, matching `package.json` engines)
   and this repository at a pinned commit. Verify the commit hash and tarball
   checksum before copying them onto the machine.
4. Run the tool from a clean checkout. Do not run it from a shared home
   directory or synced folder such as Dropbox or iCloud.
5. Disable swap, or confirm it is encrypted. Seeds are held only in memory and
   zeroed afterwards, but swap can still leak them.
6. Record the machine serial number and hardware description in the ceremony log.
7. Shut the machine down and wipe the disk (or the live-boot session) after the
   ceremony.

## Entropy

- The tool draws the 32-byte ed25519 seed from `randomBytes` in Node, which
  uses the OS CSPRNG. On Linux this is `getrandom(2)`, and on a freshly booted
  machine it may block until enough entropy is available.
- Recommended additional entropy: the lead and witnesses roll a die and
  record the results in the ceremony log. The log is an audit record, not a
  seed input. Do not mix these rolls into the tool without a reviewed change.
- The `entropy.recorded` event in the transcript names the source and the air-gap
  result, so reviewers can see what was used.

## Procedure

1. **Preflight.** The lead and witnesses confirm the checklist above. Record
   the commit hash, the Node version, and the purpose (for example
   `attester-7` or `treasury-main`).
2. **Generate.**
   ```sh
   node scripts/key-ceremony.mjs generate \
     --purpose treasury --lead <name> \
     --threshold 3 --shares 5 \
     --transcript ceremony.json
   ```
   The tool prints the public key (a `G...` address), then each share as text
   and as a QR code. It writes only `ceremony.json`. The seed is never printed
   or written.
3. **Distribute.** Print each share on paper. Each custodian receives exactly
   one printout. Witnesses watch the printing and the handover. Delete the
   terminal scrollback and clear the clipboard. The lead must not keep a
   digital copy of any share.
4. **Witness.** Each witness runs the tool on their own machine, with their
   own witness secret supplied only through the environment:
   ```sh
   WITNESS_SECRET=S... node scripts/key-ceremony.mjs sign \
     --transcript ceremony.json --out ceremony.json
   ```
   Each witness first runs `verify` on the transcript to confirm the chain is
   intact and the public key matches what they saw.
5. **Verify.** Anyone can run:
   ```sh
   node scripts/key-ceremony.mjs verify --transcript ceremony.json \
     --witness G... --witness G... --min-witnesses 2
   ```
   It exits 0 only if the hash chain is intact and at least `--min-witnesses`
   allowlisted witnesses signed the current head.
6. **Self-check.** The tool already reconstructs the key from the shares
   before it writes anything. Custodians can also re-check their share at
   any time with `recover` (below).
7. **Commit.** Store `ceremony.json` in the ceremony record, with the public key
   and the witness signatures. Share the public key with the attester and
   treasury configuration.

## Share recovery check

Used during drills or when a custodian suspects a printout is damaged. Gather
at least `threshold` shares, one per line, on stdin:

```sh
node scripts/key-ceremony.mjs recover --expect G... < shares.txt
```

It prints the reconstructed public key and exits 1 on mismatch. It never
prints the seed. Delete `shares.txt` immediately after use.

## Recording requirements

The ceremony log is kept with the transcript and contains:

- Ceremony id, purpose, date and time (UTC), location
- Names of the lead and each witness, and of each custodian (by role where
  names must stay private)
- Machine description and serial, Node version, and repository commit hash
- Air-gap result and any `--allow-online` justification
- Any deviation from this runbook, with the reason
- Witness signature events (from the transcript)

## Rotation

Rotation replaces a signer without downtime. The new signer is added before
the old one is removed, so an attestation or payout is never left without a
valid signer.

1. Run a ceremony for the new key (above).
2. Add the new signer to the account (treasury) or to the attester allowlist,
   and keep the old one active. Check that attestations and payouts still work
   with both keys.
3. Migrate the remaining signers and the allowlist to the new key.
4. Remove the old signer. Confirm that attestations and payouts still work.
5. Archive the old transcript and mark the old key as retired in the ceremony
   record. Do not delete it. Historical attestations must stay verifiable.

Scripting steps 2 to 4 against testnet, and running them quarterly in CI,
is **not yet implemented**. The planned `scripts/key-ceremony-drill.mjs` and
its scheduled workflow are tracked separately under issue #1034.

## Reviewers

Changes to `scripts/key-ceremony.mjs` or this runbook touch attestation and
payouts and need sign-off from an attestation reviewer and a payouts reviewer
(see `CONTRIBUTING.md` review rules).
