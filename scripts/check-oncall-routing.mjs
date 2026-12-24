#!/usr/bin/env node
/**
 * On-call routing validation (issue #1082).
 *
 * Every alert in ops/alerts/catalog.json must route to a service; every
 * service must reference a multi-level escalation policy and an on-call
 * schedule with no gaps. Also validates the tracked weekly test-page log.
 *
 * Usage:
 *   node scripts/check-oncall-routing.mjs            # validate, exit 1 on failure
 *   node scripts/check-oncall-routing.mjs --json     # machine-readable result
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const CATALOG_PATH = join(ROOT, "ops/alerts/catalog.json");
const ROUTING_PATH = join(ROOT, "ops/alerts/routing.json");
const TEST_PAGE_PATH = join(ROOT, "ops/alerts/test-pages.json");

/** Return gaps (in ms) between consecutive rotations of a schedule. */
export function findScheduleGaps(schedule) {
  const gaps = [];
  const rotations = Array.isArray(schedule?.rotations) ? schedule.rotations : [];
  if (rotations.length === 0) {
    return [{ start: null, end: null, reason: "schedule has no rotations" }];
  }
  const parsed = rotations
    .map((r) => ({ start: Date.parse(r?.start), end: Date.parse(r?.end), raw: r }))
    .sort((a, b) => a.start - b.start);
  for (const [i, r] of parsed.entries()) {
    if (!Number.isFinite(r.start) || !Number.isFinite(r.end)) {
      gaps.push({ start: r.raw?.start ?? null, end: r.raw?.end ?? null, reason: "invalid timestamp" });
      continue;
    }
    if (r.end <= r.start) {
      gaps.push({ start: r.raw.start, end: r.raw.end, reason: "rotation ends before it starts" });
    }
    const next = parsed[i + 1];
    if (next && Number.isFinite(next.start) && next.start > r.end) {
      gaps.push({
        start: new Date(r.end).toISOString(),
        end: new Date(next.start).toISOString(),
        reason: "gap between rotations",
      });
    }
  }
  return gaps;
}

export function validateRouting({ catalog, routing, testPages }) {
  const errors = [];
  const alerts = Array.isArray(catalog?.alerts) ? catalog.alerts : [];
  const services = Array.isArray(routing?.services) ? routing.services : [];
  const policies = Array.isArray(routing?.escalationPolicies) ? routing.escalationPolicies : [];
  const schedules = Array.isArray(routing?.schedules) ? routing.schedules : [];
  const routes = Array.isArray(routing?.routes) ? routing.routes : [];

  const serviceById = new Map(services.map((s) => [s?.id, s]));
  const policyById = new Map(policies.map((p) => [p?.id, p]));
  const scheduleById = new Map(schedules.map((s) => [s?.id, s]));

  for (const service of services) {
    if (!service?.id) {
      errors.push("service missing id");
      continue;
    }
    const policy = policyById.get(service.escalationPolicy);
    if (!policy) {
      errors.push(`service ${service.id}: escalation policy "${service.escalationPolicy}" not found`);
    } else if (!Array.isArray(policy.levels) || policy.levels.length < 2) {
      errors.push(`service ${service.id}: escalation policy "${policy.id}" must have at least 2 levels`);
    }
    const schedule = scheduleById.get(service.schedule);
    if (!schedule) {
      errors.push(`service ${service.id}: schedule "${service.schedule}" not found`);
    } else {
      for (const gap of findScheduleGaps(schedule)) {
        errors.push(
          `service ${service.id}: schedule "${schedule.id}" has a gap (${gap.reason}${gap.start ? ` ${gap.start}..${gap.end}` : ""})`,
        );
      }
    }
  }

  const routedAlerts = new Set();
  for (const route of routes) {
    if (!route?.alert) {
      errors.push("route missing alert id");
      continue;
    }
    routedAlerts.add(route.alert);
    if (!serviceById.has(route.service)) {
      errors.push(`route for ${route.alert}: service "${route.service}" not found`);
    }
  }
  for (const alert of alerts) {
    if (!alert?.id) continue;
    if (!routedAlerts.has(alert.id)) {
      errors.push(`alert ${alert.id}: no route in ops/alerts/routing.json`);
    }
  }

  const pages = Array.isArray(testPages?.pages) ? testPages.pages : [];
  if (pages.length === 0) {
    errors.push("ops/alerts/test-pages.json: no weekly test-page results recorded");
  }
  for (const [i, page] of pages.entries()) {
    const where = `test-pages[${i}]`;
    if (!page?.week || !/^\d{4}-W\d{2}$/.test(page.week)) {
      errors.push(`${where}: week must be ISO week (YYYY-Www)`);
    }
    if (!page?.service || !serviceById.has(page.service)) {
      errors.push(`${where}: service "${page.service}" not found`);
    }
    if (!page?.acknowledgedAt) {
      errors.push(`${where}: missing acknowledgedAt`);
    }
  }

  return { ok: errors.length === 0, errors, alerts: alerts.length, routes: routes.length };
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    console.error(`::error::Cannot read ${label}: ${error.message}`);
    process.exit(1);
  }
}

function main() {
  const json = process.argv.includes("--json");
  const catalog = readJson(CATALOG_PATH, "ops/alerts/catalog.json");
  const routing = readJson(ROUTING_PATH, "ops/alerts/routing.json");
  const testPages = existsSync(TEST_PAGE_PATH)
    ? readJson(TEST_PAGE_PATH, "ops/alerts/test-pages.json")
    : { pages: [] };
  const result = validateRouting({ catalog, routing, testPages });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const error of result.errors) console.log(`::error::${error}`);
    console.log(
      `Validated ${result.alerts} alert(s), ${result.routes} route(s); ${result.errors.length} problem(s).`,
    );
  }
  if (!result.ok) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
