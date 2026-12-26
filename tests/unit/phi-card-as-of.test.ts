import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }));

import {
  envelopeFromRevisionData,
  getEmergencyEnvelopeAsOf,
  PhiAccessDeniedError,
  type AsOfRpcClient,
  type RecordRevisionRow,
} from '@/lib/phi';

const ASOF = { validAt: '2026-12-01T10:00:00.000Z', recordedAt: '2026-12-01T10:05:00.000Z' };
const ADMIN = { operatorId: 'op-1', role: 'admin', reason: 'INC-1025' };
const SUBJECT = '00000000-0000-0000-0000-000000000001';

function rpcReturning(data: RecordRevisionRow | null) {
  const rpc = vi.fn(async () => ({ data, error: null }));
  return { client: { rpc } as unknown as AsOfRpcClient, rpc };
}

const ROW: RecordRevisionRow = {
  id: 'rev-1',
  user_id: SUBJECT,
  revision_number: 3,
  lifecycle_state: 'verified',
  emergency_data: {
    name: 'Ada',
    date_of_birth: '1990-01-02',
    blood_group: 'O+',
    allergies: ['penicillin', 42],
    medications: ['warfarin'],
    emergency_contacts: [{ name: 'Kay', phone: '+2348000000000' }],
  },
  disclosure_policy: { version: 1, fields: { allergies: true } },
  render_template_id: 'emergency-card-v1',
  valid_from: '2026-11-30T00:00:00.000Z',
  recorded_at: '2026-12-01T09:00:00.000Z',
};

describe('getEmergencyEnvelopeAsOf access and input checks', () => {
  it('refuses roles outside the audited operator set', async () => {
    const { client, rpc } = rpcReturning(ROW);
    await expect(
      getEmergencyEnvelopeAsOf(SUBJECT, ASOF, { ...ADMIN, role: 'support' }, client),
    ).rejects.toBeInstanceOf(PhiAccessDeniedError);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('requires a non-empty reason', async () => {
    const { client, rpc } = rpcReturning(ROW);
    await expect(
      getEmergencyEnvelopeAsOf(SUBJECT, ASOF, { ...ADMIN, reason: '  ' }, client),
    ).rejects.toBeInstanceOf(PhiAccessDeniedError);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('rejects non-ISO instants', async () => {
    const { client } = rpcReturning(ROW);
    await expect(
      getEmergencyEnvelopeAsOf(SUBJECT, { ...ASOF, validAt: 'soon' }, ADMIN, client),
    ).rejects.toBeInstanceOf(RangeError);
  });

  it('calls the as-of function with both instants and returns null when nothing covers them', async () => {
    const { client, rpc } = rpcReturning(null);
    expect(await getEmergencyEnvelopeAsOf(SUBJECT, ASOF, ADMIN, client)).toBeNull();
    expect(rpc).toHaveBeenCalledWith('record_revision_as_of', {
      p_user_id: SUBJECT,
      p_valid_at: ASOF.validAt,
      p_recorded_at: ASOF.recordedAt,
    });
  });
});

describe('getEmergencyEnvelopeAsOf projection', () => {
  it('returns the stored snapshot mapped to the envelope with its policy and template', async () => {
    const { client } = rpcReturning(ROW);
    const card = await getEmergencyEnvelopeAsOf(SUBJECT, ASOF, ADMIN, client);
    expect(card).toEqual({
      subjectId: SUBJECT,
      validAt: ASOF.validAt,
      recordedAt: ASOF.recordedAt,
      revisionId: 'rev-1',
      revisionNumber: 3,
      lifecycleState: 'verified',
      renderTemplateId: 'emergency-card-v1',
      disclosurePolicy: { version: 1, fields: { allergies: true } },
      envelope: {
        subjectId: SUBJECT,
        fullName: 'Ada',
        dateOfBirth: '1990-01-02',
        bloodType: 'O+',
        allergies: ['penicillin'],
        criticalMedications: ['warfarin'],
        emergencyContactName: 'Kay',
        emergencyContactPhone: '+2348000000000',
        updatedAt: ROW.recorded_at,
      },
    });
  });

  it('maps absent fields to null and empty arrays', () => {
    expect(envelopeFromRevisionData(SUBJECT, {}, null)).toEqual({
      subjectId: SUBJECT,
      fullName: null,
      dateOfBirth: null,
      bloodType: null,
      allergies: [],
      criticalMedications: [],
      emergencyContactName: null,
      emergencyContactPhone: null,
      updatedAt: null,
    });
  });
});

/**
 * Model of the SQL semantics: the record_revisions insert trigger closes every
 * open revision at the new valid_from / recorded_at, and record_revision_as_of
 * picks the revision believed at recorded_at and valid at valid_at. The real
 * database is not available in this unit suite; run the integration suite to
 * exercise the SQL itself.
 */
interface ModelRev {
  data: number;
  validFrom: number;
  validTo: number | null;
  recordedAt: number;
  supersededAt: number | null;
}

function modelInsert(store: ModelRev[], data: number, t: number) {
  for (const r of store) {
    if (r.supersededAt === null) {
      r.validTo = t;
      r.supersededAt = t;
    }
  }
  store.push({ data, validFrom: t, validTo: null, recordedAt: t, supersededAt: null });
}

function modelAsOf(store: ModelRev[], validAt: number, recordedAt: number) {
  return store
    .filter(
      (r) =>
        r.recordedAt <= recordedAt &&
        (r.supersededAt === null || r.supersededAt > recordedAt) &&
        r.validFrom <= validAt &&
        (r.validTo === null || r.validTo > validAt),
    )
    .sort((a, b) => b.validFrom - a.validFrom || b.recordedAt - a.recordedAt)[0];
}

function seeded(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('record_revision_as_of model', () => {
  it('as_of(now, now) equals the current head for any edit sequence', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rand = seeded(seed);
      const store: ModelRev[] = [];
      const n = 1 + Math.floor(rand() * 12);
      let t = 1_000;
      for (let i = 0; i < n; i++) {
        t += 1 + Math.floor(rand() * 50);
        modelInsert(store, i, t);
      }
      const head = store[store.length - 1];
      expect(modelAsOf(store, t, t)?.data).toBe(head.data);
    }
  });

  it('a past recorded_at reproduces the card that was believed then', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rand = seeded(seed);
      const store: ModelRev[] = [];
      const times: number[] = [];
      let t = 1_000;
      const n = 2 + Math.floor(rand() * 10);
      for (let i = 0; i < n; i++) {
        t += 1 + Math.floor(rand() * 50);
        times.push(t);
        modelInsert(store, i, t);
      }
      times.forEach((recordedAt, k) => {
        expect(modelAsOf(store, recordedAt, recordedAt)?.data).toBe(k);
      });
    }
  });
});
