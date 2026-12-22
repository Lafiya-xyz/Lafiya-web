# Contracts changelog

Every published `contracts/*-vN.schema.json` is immutable with respect to
breaking changes. `npm run contracts:check` (run in CI on every PR touching
`contracts/`) classifies each schema change as compatible, backward-only,
forward-only or breaking. A breaking change must ship as a new
`*-vN+1.schema.json` file (with its `*-vN+1.json` test vector) and an entry
below that names the new file.

## chw-attestation-protocol-v1.schema.json

- Initial published version.

## record-canonicalization-v1.schema.json

- Initial published version.

## record-canonicalization-differential-v1.schema.json

- Initial published version. Holds divergences found by the nightly
  differential fuzzer (issue #958); the contracts repo must adopt the same
  vectors.

## crypto-kat-v1.schema.json

- Initial published version (issue #1039). Known-answer vectors for every
  primitive and Lafiya wire format: published RFC/FIPS/NIST vectors plus
  frozen Lafiya values (capability digest, envelope AAD). Mirrored in
  `packages/protocol/src/test-vectors/crypto-kat-v1.json` and shipped with
  `@lafiya/protocol`. Changing any frozen vector requires a new
  `crypto-kat-v2` format version and a review label.
