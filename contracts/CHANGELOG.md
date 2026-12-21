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

## card-view-model-v1.schema.json

- Initial published version (issue #1026). The intermediate representation
  every emergency-card renderer consumes. Produced by
  `toCardViewModel` in `lib/clinical/card-view-model.ts`; v1 offline copies
  are read back with `isCardViewModelV1`. Contains only fields in
  `EMERGENCY_FIELD_ALLOWLIST`. Requires PHI reviewer approval.
