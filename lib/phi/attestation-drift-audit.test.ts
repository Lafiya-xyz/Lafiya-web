import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  runAttestationDriftAudit,
  classifyDrift,
  buildDriftReport,
  DriftCategory,
  type DriftAuditDeps,
  type DriftAuditRecord,
  type DriftAuditReport,
  type DriftAuditMetrics,
} from './attestation-drift-audit';

/**
 * Tests for the nightly attestation drift audit (issue #1061).
 *
 * The audit recomputes canonical hashes from the source of truth and compares
 * them against:
 *   - the stored record hash
 *   - the indexed attestation hash
 *   - (for a sample) a direct on-chain read
 *
 * Each discrepancy is classified as one of:
 *   - STALE_STORED_HASH      (unexpected)
 *   - MISSING_INDEX_ENTRY    (unexpected)
 *   - ONCHAIN_MISMATCH       (unexpected)
 *   - EXPECTED_EDIT          (expected: record edited since attestation)
 */

const PHI_FIELDS = [
  'patientName',
  'patientEmail',
  'patientPhone',
  'dateOfBirth',
  'ssn',
  'address',
  'diagnosis',
  'notes',
  'freeText',
];

function makeRecord(overrides: Partial<DriftAuditRecord> = {}): DriftAuditRecord {
  return {
    recordId: 'rec_0001',
    storedHash: 'hash_current',
    canonicalHash: 'hash_current',
    indexedAttestationHash: 'hash_current',
    onchainAttestationHash: 'hash_current',
    lastAttestedAt: '2024-01-01T00:00:00.000Z',
    lastEditedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(records: DriftAuditRecord[]): DriftAuditDeps {
  return {
    listRecordIds: vi.fn(async () => records.map((r) => r.recordId)),
    loadRecord: vi.fn(async (recordId: string) => {
      const found = records.find((r) => r.recordId === recordId);
      if (!found) throw new Error(`record not found: ${recordId}`);
      return found;
    }),
    recomputeCanonicalHash: vi.fn(async (record: DriftAuditRecord) => record.canonicalHash),
    readIndexedAttestationHash: vi.fn(async (record: DriftAuditRecord) => record.indexedAttestationHash),
    readOnchainAttestationHash: vi.fn(async (record: DriftAuditRecord) => record.onchainAttestationHash),
    now: vi.fn(() => new Date('2024-06-01T00:00:00.000Z')),
  };
}

describe('attestation drift audit (#1061)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('classifyDrift', () => {
    it('returns no drift when all hashes agree', () => {
      const record = makeRecord();
      const result = classifyDrift(record, {
        canonicalHash: 'hash_current',
        indexedAttestationHash: 'hash_current',
        onchainAttestationHash: 'hash_current',
      });
      expect(result).toEqual([]);
    });

    it('classifies a stale stored hash', () => {
      const record = makeRecord({ storedHash: 'hash_stale' });
      const result = classifyDrift(record, {
        canonicalHash: 'hash_current',
        indexedAttestationHash: 'hash_current',
        onchainAttestationHash: 'hash_current',
      });
      expect(result).toContain(DriftCategory.STALE_STORED_HASH);
    });

    it('classifies a missing index entry', () => {
      const record = makeRecord({ indexedAttestationHash: null });
      const result = classifyDrift(record, {
        canonicalHash: 'hash_current',
        indexedAttestationHash: null,
        onchainAttestationHash: 'hash_current',
      });
      expect(result).toContain(DriftCategory.MISSING_INDEX_ENTRY);
    });

    it('classifies an on-chain mismatch', () => {
      const record = makeRecord({ onchainAttestationHash: 'hash_other' });
      const result = classifyDrift(record, {
        canonicalHash: 'hash_current',
        indexedAttestationHash: 'hash_current',
        onchainAttestationHash: 'hash_other',
      });
      expect(result).toContain(DriftCategory.ONCHAIN_MISMATCH);
    });

    it('classifies an expected edit (record edited after attestation)', () => {
      const record = makeRecord({
        storedHash: 'hash_current',
        canonicalHash: 'hash_new',
        indexedAttestationHash: 'hash_current',
        onchainAttestationHash: 'hash_current',
        lastAttestedAt: '2024-01-01T00:00:00.000Z',
        lastEditedAt: '2024-02-01T00:00:00.000Z',
      });
      const result = classifyDrift(record, {
        canonicalHash: 'hash_new',
        indexedAttestationHash: 'hash_current',
        onchainAttestationHash: 'hash_current',
      });
      expect(result).toContain(DriftCategory.EXPECTED_EDIT);
      expect(result).not.toContain(DriftCategory.ONCHAIN_MISMATCH);
    });
  });

  describe('runAttestationDriftAudit — injected drift detection', () => {
    it('detects no drift for a clean population', async () => {
      const records = [makeRecord({ recordId: 'rec_1' }), makeRecord({ recordId: 'rec_2' })];
      const deps = makeDeps(records);

      const report = await runAttestationDriftAudit(deps);

      expect(report.findings).toEqual([]);
      expect(report.summary.totalRecords).toBe(2);
      expect(report.summary.driftedRecords).toBe(0);
    });

    it('detects stale stored hash drift', async () => {
      const records = [
        makeRecord({ recordId: 'rec_stale', storedHash: 'hash_stale' }),
        makeRecord({ recordId: 'rec_ok' }),
      ];
      const deps = makeDeps(records);

      const report = await runAttestationDriftAudit(deps);

      const finding = report.findings.find((f) => f.recordId === 'rec_stale');
      expect(finding).toBeDefined();
      expect(finding!.categories).toContain(DriftCategory.STALE_STORED_HASH);
      expect(report.findings.find((f) => f.recordId === 'rec_ok')).toBeUndefined();
    });

    it('detects missing index entry drift', async () => {
      const records = [makeRecord({ recordId: 'rec_missing_index', indexedAttestationHash: null })];
      const deps = makeDeps(records);

      const report = await runAttestationDriftAudit(deps);

      const finding = report.findings.find((f) => f.recordId === 'rec_missing_index');
      expect(finding).toBeDefined();
      expect(finding!.categories).toContain(DriftCategory.MISSING_INDEX_ENTRY);
    });

    it('detects on-chain mismatch drift', async () => {
      const records = [
        makeRecord({ recordId: 'rec_onchain', onchainAttestationHash: 'hash_onchain_other' }),
      ];
      const deps = makeDeps(records);

      const report = await runAttestationDriftAudit(deps);

      const finding = report.findings.find((f) => f.recordId === 'rec_onchain');
      expect(finding).toBeDefined();
      expect(finding!.categories).toContain(DriftCategory.ONCHAIN_MISMATCH);
    });

    it('detects expected edit drift and does not treat it as unexpected', async () => {
      const records = [
        makeRecord({
          recordId: 'rec_edited',
          canonicalHash: 'hash_new',
          storedHash: 'hash_new',
          indexedAttestationHash: 'hash_old',
          onchainAttestationHash: 'hash_old',
          lastAttestedAt: '2024-01-01T00:00:00.000Z',
          lastEditedAt: '2024-02-01T00:00:00.000Z',
        }),
      ];
      const deps = makeDeps(records);

      const report = await runAttestationDriftAudit(deps);

      const finding = report.findings.find((f) => f.recordId === 'rec_edited');
      expect(finding).toBeDefined();
      expect(finding!.categories).toContain(DriftCategory.EXPECTED_EDIT);
      expect(finding!.unexpected).toBe(false);
    });

    it('detects all four categories in a single population', async () => {
      const records = [
        makeRecord({ recordId: 'rec_clean' }),
        makeRecord({ recordId: 'rec_stale', storedHash: 'hash_stale' }),
        makeRecord({ recordId: 'rec_missing_index', indexedAttestationHash: null }),
        makeRecord({ recordId: 'rec_onchain', onchainAttestationHash: 'hash_onchain_other' }),
        makeRecord({
          recordId: 'rec_edited',
          canonicalHash: 'hash_new',
          storedHash: 'hash_new',
          indexedAttestationHash: 'hash_old',
          onchainAttestationHash: 'hash_old',
          lastAttestedAt: '2024-01-01T00:00:00.000Z',
          lastEditedAt: '2024-02-01T00:00:00.000Z',
        }),
      ];
      const deps = makeDeps(records);

      const report = await runAttestationDriftAudit(deps);

      const byId = new Map(report.findings.map((f) => [f.recordId, f]));
      expect(byId.get('rec_clean')).toBeUndefined();
      expect(byId.get('rec_stale')!.categories).toContain(DriftCategory.STALE_STORED_HASH);
      expect(byId.get('rec_missing_index')!.categories).toContain(DriftCategory.MISSING_INDEX_ENTRY);
      expect(byId.get('rec_onchain')!.categories).toContain(DriftCategory.ONCHAIN_MISMATCH);
      expect(byId.get('rec_edited')!.categories).toContain(DriftCategory.EXPECTED_EDIT);
    });

    it('samples on-chain reads rather than reading every record', async () => {
      const records = Array.from({ length: 100 }, (_, i) =>
        makeRecord({ recordId: `rec_${i}` }),
      );
      const deps = makeDeps(records);

      await runAttestationDriftAudit(deps, { onchainSampleRate: 0.1 });

      expect(deps.readOnchainAttestationHash).toHaveBeenCalled();
      expect((deps.readOnchainAttestationHash as ReturnType<typeof vi.fn>).mock.calls.length).toBeLessThan(
        records.length,
      );
    });
  });

  describe('PHI-free report', () => {
    it('contains only record IDs and categories, never PHI', async () => {
      const records = [
        makeRecord({
          recordId: 'rec_phi_1',
          storedHash: 'hash_stale',
          // PHI fields that must never leak into the report
          patientName: 'Jane Doe',
          patientEmail: 'jane.doe@example.com',
          patientPhone: '555-123-4567',
          dateOfBirth: '1980-01-01',
          ssn: '123-45-6789',
          address: '123 Main St',
          diagnosis: 'Hypertension',
          notes: 'Patient reports chest pain',
          freeText: 'Sensitive free text',
        } as Partial<DriftAuditRecord>),
      ];
      const deps = makeDeps(records);

      const report = await runAttestationDriftAudit(deps);
      const serialized = JSON.stringify(report);

      for (const phi of [
        'Jane Doe',
        'jane.doe@example.com',
        '555-123-4567',
        '1980-01-01',
        '123-45-6789',
        '123 Main St',
        'Hypertension',
        'Patient reports chest pain',
        'Sensitive free text',
      ]) {
        expect(serialized).not.toContain(phi);
      }

      // Report should only expose record IDs and categories
      for (const finding of report.findings) {
        expect(Object.keys(finding).sort()).toEqual(
          expect.arrayContaining(['recordId', 'categories']),
        );
        expect(typeof finding.recordId).toBe('string');
        expect(Array.isArray(finding.categories)).toBe(true);
        for (const category of finding.categories) {
          expect(Object.values(DriftCategory)).toContain(category);
        }
      }
    });

    it('buildDriftReport strips any non-allowlisted fields', () => {
      const rawFindings = [
        {
          recordId: 'rec_1',
          categories: [DriftCategory.STALE_STORED_HASH],
          patientName: 'Jane Doe',
          notes: 'secret',
        },
      ] as unknown as Parameters<typeof buildDriftReport>[0];

      const report = buildDriftReport(rawFindings, {
        totalRecords: 1,
        auditedAt: '2024-06-01T00:00:00.000Z',
      });

      const serialized = JSON.stringify(report);
      expect(serialized).not.toContain('Jane Doe');
      expect(serialized).not.toContain('secret');
      expect(report.findings[0].recordId).toBe('rec_1');
      expect(report.findings[0].categories).toEqual([DriftCategory.STALE_STORED_HASH]);
    });

    it('report top-level shape is PHI-free', async () => {
      const records = [makeRecord({ recordId: 'rec_1', storedHash: 'hash_stale' })];
      const deps = makeDeps(records);

      const report = await runAttestationDriftAudit(deps);

      expect(Object.keys(report).sort()).toEqual(
        expect.arrayContaining(['auditedAt', 'findings', 'metrics', 'summary']),
      );
      expect(report.auditedAt).toBe('2024-06-01T00:00:00.000Z');
    });
  });

  describe('alerts on unexpected categories', () => {
    it('raises an alert for stale stored hash', async () => {
      const records = [makeRecord({ recordId: 'rec_stale', storedHash: 'hash_stale' })];
      const deps = makeDeps(records);
      const alerts: DriftAuditMetrics['alerts'] = [];
      const onAlert = vi.fn((alert) => alerts.push(alert));

      const report = await runAttestationDriftAudit(deps, { onAlert });

      expect(onAlert).toHaveBeenCalled();
      expect(alerts.some((a) => a.category === DriftCategory.STALE_STORED_HASH)).toBe(true);
      expect(report.metrics.alerts.some((a) => a.category === DriftCategory.STALE_STORED_HASH)).toBe(
        true,
      );
    });

    it('raises an alert for missing index entry', async () => {
      const records = [makeRecord({ recordId: 'rec_missing_index', indexedAttestationHash: null })];
      const deps = makeDeps(records);
      const onAlert = vi.fn();

      await runAttestationDriftAudit(deps, { onAlert });

      expect(onAlert).toHaveBeenCalledWith(
        expect.objectContaining({ category: DriftCategory.MISSING_INDEX_ENTRY }),
      );
    });

    it('raises an alert for on-chain mismatch', async () => {
      const records = [
        makeRecord({ recordId: 'rec_onchain', onchainAttestationHash: 'hash_onchain_other' }),
      ];
      const deps = makeDeps(records);
      const onAlert = vi.fn();

      await runAttestationDriftAudit(deps, { onAlert });

      expect(onAlert).toHaveBeenCalledWith(
        expect.objectContaining({ category: DriftCategory.ONCHAIN_MISMATCH }),
      );
    });

    it('does NOT raise an alert for expected edits', async () => {
      const records = [
        makeRecord({
          recordId: 'rec_edited',
          canonicalHash: 'hash_new',
          storedHash: 'hash_new',
          indexedAttestationHash: 'hash_old',
          onchainAttestationHash: 'hash_old',
          lastAttestedAt: '2024-01-01T00:00:00.000Z',
          lastEditedAt: '2024-02-01T00:00:00.000Z',
        }),
      ];
      const deps = makeDeps(records);
      const onAlert = vi.fn();

      const report = await runAttestationDriftAudit(deps, { onAlert });

      expect(onAlert).not.toHaveBeenCalled();
      expect(report.metrics.alerts).toEqual([]);
    });

    it('does NOT raise alerts for a clean population', async () => {
      const records = [makeRecord({ recordId: 'rec_1' }), makeRecord({ recordId: 'rec_2' })];
      const deps = makeDeps(records);
      const onAlert = vi.fn();

      const report = await runAttestationDriftAudit(deps, { onAlert });

      expect(onAlert).not.toHaveBeenCalled();
      expect(report.metrics.alerts).toEqual([]);
    });

    it('aggregates alerts per category with counts', async () => {
      const records = [
        makeRecord({ recordId: 'rec_stale_1', storedHash: 'hash_stale' }),
        makeRecord({ recordId: 'rec_stale_2', storedHash: 'hash_stale' }),
        makeRecord({ recordId: 'rec_onchain', onchainAttestationHash: 'hash_onchain_other' }),
      ];
      const deps = makeDeps(records);
      const onAlert = vi.fn();

      const report = await runAttestationDriftAudit(deps, { onAlert });

      const staleAlert = report.metrics.alerts.find(
        (a) => a.category === DriftCategory.STALE_STORED_HASH,
      );
      expect(staleAlert).toBeDefined();
      expect(staleAlert!.count).toBe(2);
      expect(staleAlert!.recordIds).toEqual(
        expect.arrayContaining(['rec_stale_1', 'rec_stale_2']),
      );
    });
  });

  describe('metrics', () => {
    it('emits counts per category and total audited', async () => {
      const records = [
        makeRecord({ recordId: 'rec_clean' }),
        makeRecord({ recordId: 'rec_stale', storedHash: 'hash_stale' }),
        makeRecord({ recordId: 'rec_missing_index', indexedAttestationHash: null }),
        makeRecord({ recordId: 'rec_onchain', onchainAttestationHash: 'hash_onchain_other' }),
        makeRecord({
          recordId: 'rec_edited',
          canonicalHash: 'hash_new',
          storedHash: 'hash_new',
          indexedAttestationHash: 'hash_old',
          onchainAttestationHash: 'hash_old',
          lastAttestedAt: '2024-01-01T00:00:00.000Z',
          lastEditedAt: '2024-02-01T00:00:00.000Z',
        }),
      ];
      const deps = makeDeps(records);

      const report = await runAttestationDriftAudit(deps);

      expect(report.metrics.totalAudited).toBe(5);
      expect(report.metrics.byCategory[DriftCategory.STALE_STORED_HASH]).toBe(1);
      expect(report.metrics.byCategory[DriftCategory.MISSING_INDEX_ENTRY]).toBe(1);
      expect(report.metrics.byCategory[DriftCategory.ONCHAIN_MISMATCH]).toBe(1);
      expect(report.metrics.byCategory[DriftCategory.EXPECTED_EDIT]).toBe(1);
    });

    it('records duration in metrics', async () => {
      const records = [makeRecord({ recordId: 'rec_1' })];
      const deps = makeDeps(records);

      const report = await runAttestationDriftAudit(deps);

      expect(typeof report.metrics.durationMs).toBe('number');
      expect(report.metrics.durationMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe('leased batch execution', () => {
    it('acquires and releases a lease around the audit', async () => {
      const records = [makeRecord({ recordId: 'rec_1' })];
      const deps = makeDeps(records);
      const acquireLease = vi.fn(async () => ({ release: vi.fn(async () => undefined) }));
      const lease = await acquireLease();

      const report = await runAttestationDriftAudit(
        { ...deps, acquireLease },
        { leaseName: 'attestation-drift-audit' },
      );

      expect(acquireLease).toHaveBeenCalledWith('attestation-drift-audit');
      expect(lease.release).toHaveBeenCalled();
      expect(report.summary.totalRecords).toBe(1);
    });

    it('skips the run when the lease cannot be acquired', async () => {
      const records = [makeRecord({ recordId: 'rec_1' })];
      const deps = makeDeps(records);
      const acquireLease = vi.fn(async () => null);

      const report = await runAttestationDriftAudit(
        { ...deps, acquireLease },
        { leaseName: 'attestation-drift-audit' },
      );

      expect(report.skipped).toBe(true);
      expect(report.findings).toEqual([]);
      expect(deps.loadRecord).not.toHaveBeenCalled();
    });
  });

  describe('repair eligibility', () => {
    it('marks stale stored hash and missing index entry as repairable', async () => {
      const records = [
        makeRecord({ recordId: 'rec_stale', storedHash: 'hash_stale' }),
        makeRecord({ recordId: 'rec_missing_index', indexedAttestationHash: null }),
      ];
      const deps = makeDeps(records);

      const report = await runAttestationDriftAudit(deps);

      for (const finding of report.findings) {
        expect(finding.repairable).toBe(true);
      }
    });

    it('marks on-chain mismatch as NOT repairable (out of scope)', async () => {
      const records = [
        makeRecord({ recordId: 'rec_onchain', onchainAttestationHash: 'hash_onchain_other' }),
      ];
      const deps = makeDeps(records);

      const report = await runAttestationDriftAudit(deps);

      const finding = report.findings.find((f) => f.recordId === 'rec_onchain');
      expect(finding).toBeDefined();
      expect(finding!.repairable).toBe(false);
    });
  });
});