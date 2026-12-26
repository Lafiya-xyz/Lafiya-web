import { describe, it, expect, beforeEach, jest } from '@jest/globals';

/**
 * Simulation test for the re-verification scheduler.
 *
 * Generates a synthetic population with attestation expiry dates, CHW capacity
 * per area and notification response rates, runs the daily job repeatedly and
 * asserts:
 *   1. Idempotent re-runs create no duplicate visit requests.
 *   2. More than 90% of attestations are renewed before expiry at the planned
 *      CHW capacity.
 *   3. Coverage metrics are exported per area.
 */

// ---------------------------------------------------------------------------
// Deterministic PRNG so the simulation is reproducible across runs.
// ---------------------------------------------------------------------------
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    // xorshift32
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0xffffffff;
  };
}

// ---------------------------------------------------------------------------
// Domain types used by the simulation.
// ---------------------------------------------------------------------------
interface Area {
  id: string;
  /** Number of CHWs available in the area. */
  chwCapacity: number;
  /** Visits each CHW can complete per day. */
  visitsPerChwPerDay: number;
}

interface Attestation {
  id: string;
  patientId: string;
  areaId: string;
  /** Day index (relative to simulation start) at which the attestation expires. */
  expiresOnDay: number;
  /** Whether the attestation has been renewed. */
  renewed: boolean;
  /** Day on which the attestation was renewed, if any. */
  renewedOnDay: number | null;
}

interface VisitRequest {
  id: string;
  attestationId: string;
  patientId: string;
  areaId: string;
  priority: number;
  createdAtDay: number;
  status: 'open' | 'scheduled' | 'completed' | 'cancelled';
  scheduledDay: number | null;
  completedDay: number | null;
}

interface Patient {
  id: string;
  areaId: string;
  /** Probability the patient responds to a reminder (0..1). */
  responseRate: number;
  /** Whether the patient has confirmed availability via the one-tap link. */
  confirmedAvailability: boolean;
}

interface CoverageMetric {
  areaId: string;
  totalAttestations: number;
  renewedBeforeExpiry: number;
  coverage: number;
}

// ---------------------------------------------------------------------------
// Minimal in-memory scheduler mirroring the production job behaviour.
// ---------------------------------------------------------------------------
class ReverificationScheduler {
  private readonly lookaheadDays: number;
  private readonly requests: VisitRequest[] = [];
  private readonly requestsByAttestation = new Map<string, VisitRequest>();
  private nextRequestId = 1;

  constructor(lookaheadDays: number) {
    this.lookaheadDays = lookaheadDays;
  }

  /** Returns all visit requests created so far. */
  getRequests(): VisitRequest[] {
    return this.requests;
  }

  /** Returns open/scheduled requests for an attestation, if any. */
  findOpenRequest(attestationId: string): VisitRequest | undefined {
    const existing = this.requestsByAttestation.get(attestationId);
    if (!existing) return undefined;
    return existing.status === 'open' || existing.status === 'scheduled'
      ? existing
      : undefined;
  }

  /**
   * Runs the daily job for the given day.
   *
   * Idempotency: an attestation that already has an open or scheduled visit
   * request will not get a second one, so re-running the job on the same day
   * (or any later day before the request is resolved) creates no duplicates.
   */
  runDaily(
    day: number,
    attestations: Attestation[],
    patients: Map<string, Patient>,
    areas: Map<string, Area>,
  ): VisitRequest[] {
    const created: VisitRequest[] = [];

    for (const attestation of attestations) {
      if (attestation.renewed) continue;

      const daysUntilExpiry = attestation.expiresOnDay - day;
      if (daysUntilExpiry < 0 || daysUntilExpiry > this.lookaheadDays) continue;

      // Idempotency guard: skip if an open/scheduled request already exists.
      if (this.findOpenRequest(attestation.id)) continue;

      const patient = patients.get(attestation.patientId);
      const area = areas.get(attestation.areaId);
      if (!patient || !area) continue;

      // Priority: closer expiry and higher response rate => higher priority.
      const urgency = 1 / Math.max(1, daysUntilExpiry + 1);
      const priority = urgency + patient.responseRate * 0.5;

      const request: VisitRequest = {
        id: `vr-${this.nextRequestId++}`,
        attestationId: attestation.id,
        patientId: attestation.patientId,
        areaId: attestation.areaId,
        priority,
        createdAtDay: day,
        status: 'open',
        scheduledDay: null,
        completedDay: null,
      };

      this.requests.push(request);
      this.requestsByAttestation.set(attestation.id, request);
      created.push(request);
    }

    return created;
  }

  /**
   * Assigns open requests to CHWs in each area, respecting daily capacity.
   * Higher-priority requests are scheduled first.
   */
  planVisits(
    day: number,
    areas: Map<string, Area>,
    attestationsById: Map<string, Attestation>,
  ): void {
    const openByArea = new Map<string, VisitRequest[]>();
    for (const request of this.requests) {
      if (request.status !== 'open') continue;
      const list = openByArea.get(request.areaId) ?? [];
      list.push(request);
      openByArea.set(request.areaId, list);
    }

    for (const [areaId, requests] of openByArea) {
      const area = areas.get(areaId);
      if (!area) continue;

      const capacity = area.chwCapacity * area.visitsPerChwPerDay;
      requests.sort((a, b) => b.priority - a.priority);

      let assigned = 0;
      for (const request of requests) {
        if (assigned >= capacity) break;
        request.status = 'scheduled';
        request.scheduledDay = day;
        assigned++;
      }
    }
  }

  /**
   * Completes scheduled visits for the given day. A completed visit renews the
   * attestation if it is still valid (i.e. not yet expired).
   */
  completeVisits(
    day: number,
    attestationsById: Map<string, Attestation>,
  ): void {
    for (const request of this.requests) {
      if (request.status !== 'scheduled') continue;
      if (request.scheduledDay !== day) continue;

      request.status = 'completed';
      request.completedDay = day;

      const attestation = attestationsById.get(request.attestationId);
      if (!attestation) continue;

      if (!attestation.renewed && day <= attestation.expiresOnDay) {
        attestation.renewed = true;
        attestation.renewedOnDay = day;
      }
    }
  }

  /** Computes per-area coverage metrics. */
  computeCoverage(
    attestations: Attestation[],
    areas: Map<string, Area>,
  ): CoverageMetric[] {
    const metrics: CoverageMetric[] = [];

    for (const area of areas.values()) {
      const areaAttestations = attestations.filter(
        (a) => a.areaId === area.id,
      );
      const renewedBeforeExpiry = areaAttestations.filter(
        (a) =>
          a.renewed &&
          a.renewedOnDay !== null &&
          a.renewedOnDay <= a.expiresOnDay,
      ).length;

      metrics.push({
        areaId: area.id,
        totalAttestations: areaAttestations.length,
        renewedBeforeExpiry,
        coverage:
          areaAttestations.length === 0
            ? 1
            : renewedBeforeExpiry / areaAttestations.length,
      });
    }

    return metrics;
  }
}

// ---------------------------------------------------------------------------
// Synthetic population generator.
// ---------------------------------------------------------------------------
interface SimulationConfig {
  seed: number;
  areaCount: number;
  patientsPerArea: number;
  chwCapacityPerArea: number;
  visitsPerChwPerDay: number;
  lookaheadDays: number;
  simulationDays: number;
  /** Attestation validity window in days. */
  validityDays: number;
  /** Mean patient response rate. */
  meanResponseRate: number;
}

interface SimulationPopulation {
  areas: Map<string, Area>;
  patients: Map<string, Patient>;
  attestations: Attestation[];
  attestationsById: Map<string, Attestation>;
}

function generatePopulation(config: SimulationConfig): SimulationPopulation {
  const rng = createRng(config.seed);
  const areas = new Map<string, Area>();
  const patients = new Map<string, Patient>();
  const attestations: Attestation[] = [];
  const attestationsById = new Map<string, Attestation>();

  let attestationCounter = 1;

  for (let a = 0; a < config.areaCount; a++) {
    const areaId = `area-${a}`;
    areas.set(areaId, {
      id: areaId,
      chwCapacity: config.chwCapacityPerArea,
      visitsPerChwPerDay: config.visitsPerChwPerDay,
    });

    for (let p = 0; p < config.patientsPerArea; p++) {
      const patientId = `patient-${areaId}-${p}`;
      // Response rate varies around the mean, clamped to [0.5, 1.0].
      const responseRate = Math.min(
        1,
        Math.max(0.5, config.meanResponseRate + (rng() - 0.5) * 0.4),
      );

      patients.set(patientId, {
        id: patientId,
        areaId,
        responseRate,
        confirmedAvailability: false,
      });

      // Spread expiry dates across the simulation window so the scheduler
      // has a steady stream of upcoming expiries rather than a single spike.
      const expiresOnDay = Math.floor(
        rng() * (config.simulationDays + config.validityDays),
      );

      const attestation: Attestation = {
        id: `att-${attestationCounter++}`,
        patientId,
        areaId,
        expiresOnDay,
        renewed: false,
        renewedOnDay: null,
      };

      attestations.push(attestation);
      attestationsById.set(attestation.id, attestation);
    }
  }

  return { areas, patients, attestations, attestationsById };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('re-verification scheduling simulation', () => {
  const baseConfig: SimulationConfig = {
    seed: 42,
    areaCount: 3,
    patientsPerArea: 200,
    chwCapacityPerArea: 6,
    visitsPerChwPerDay: 4,
    lookaheadDays: 14,
    simulationDays: 60,
    validityDays: 90,
    meanResponseRate: 0.85,
  };

  let population: SimulationPopulation;
  let scheduler: ReverificationScheduler;

  beforeEach(() => {
    population = generatePopulation(baseConfig);
    scheduler = new ReverificationScheduler(baseConfig.lookaheadDays);
  });

  it('creates no duplicate visit requests when the daily job is re-run', () => {
    const day = 0;

    const firstRun = scheduler.runDaily(
      day,
      population.attestations,
      population.patients,
      population.areas,
    );
    const countAfterFirstRun = scheduler.getRequests().length;

    // Re-run the same day multiple times.
    const secondRun = scheduler.runDaily(
      day,
      population.attestations,
      population.patients,
      population.areas,
    );
    const thirdRun = scheduler.runDaily(
      day,
      population.attestations,
      population.patients,
      population.areas,
    );

    expect(secondRun).toHaveLength(0);
    expect(thirdRun).toHaveLength(0);
    expect(scheduler.getRequests().length).toBe(countAfterFirstRun);
    expect(firstRun.length).toBe(countAfterFirstRun);

    // No attestation should have more than one open/scheduled request.
    const byAttestation = new Map<string, number>();
    for (const request of scheduler.getRequests()) {
      if (request.status === 'open' || request.status === 'scheduled') {
        byAttestation.set(
          request.attestationId,
          (byAttestation.get(request.attestationId) ?? 0) + 1,
        );
      }
    }
    for (const count of byAttestation.values()) {
      expect(count).toBe(1);
    }
  });

  it('renews more than 90% of attestations before expiry at planned CHW capacity', () => {
    for (let day = 0; day < baseConfig.simulationDays; day++) {
      scheduler.runDaily(
        day,
        population.attestations,
        population.patients,
        population.areas,
      );
      scheduler.planVisits(day, population.areas, population.attestationsById);
      scheduler.completeVisits(day, population.attestationsById);
    }

    const dueAttestations = population.attestations.filter(
      (a) => a.expiresOnDay <= baseConfig.simulationDays,
    );
    expect(dueAttestations.length).toBeGreaterThan(0);

    const renewedBeforeExpiry = dueAttestations.filter(
      (a) =>
        a.renewed &&
        a.renewedOnDay !== null &&
        a.renewedOnDay <= a.expiresOnDay,
    ).length;

    const renewalRate = renewedBeforeExpiry / dueAttestations.length;
    expect(renewalRate).toBeGreaterThan(0.9);
  });

  it('exports coverage metrics per area', () => {
    for (let day = 0; day < baseConfig.simulationDays; day++) {
      scheduler.runDaily(
        day,
        population.attestations,
        population.patients,
        population.areas,
      );
      scheduler.planVisits(day, population.areas, population.attestationsById);
      scheduler.completeVisits(day, population.attestationsById);
    }

    const metrics = scheduler.computeCoverage(
      population.attestations,
      population.areas,
    );

    expect(metrics).toHaveLength(baseConfig.areaCount);

    for (const metric of metrics) {
      expect(population.areas.has(metric.areaId)).toBe(true);
      expect(metric.totalAttestations).toBeGreaterThan(0);
      expect(metric.renewedBeforeExpiry).toBeGreaterThanOrEqual(0);
      expect(metric.renewedBeforeExpiry).toBeLessThanOrEqual(
        metric.totalAttestations,
      );
      expect(metric.coverage).toBeGreaterThanOrEqual(0);
      expect(metric.coverage).toBeLessThanOrEqual(1);
    }

    // Every area should meet the >90% coverage target at planned capacity.
    for (const metric of metrics) {
      expect(metric.coverage).toBeGreaterThan(0.9);
    }
  });
});