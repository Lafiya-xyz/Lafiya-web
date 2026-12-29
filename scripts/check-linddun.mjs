#!/usr/bin/env node
/**
 * LINDDUN privacy threat-model trace check (issue #1048).
 *
 *   node scripts/check-linddun.mjs     # CI gate
 *
 * Validates docs/privacy/linddun.yaml. Every DFD element must be analysed by at
 * least one threat, every LINDDUN category must be walked, and every threat
 * must be traced to a mitigation (repository files that must exist) or to an
 * accepted risk with an owner and a review date that has not passed.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseYaml } from "./check-hazards.mjs";

export const MODEL_PATH = "docs/privacy/linddun.yaml";

export const CATEGORIES = [
  "linkability",
  "identifiability",
  "non-repudiation",
  "detectability",
  "disclosure",
  "unawareness",
  "non-compliance",
];

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Cross-field checks over the parsed threat model. Returns error strings. */
export function validateLinddun(
  model,
  { fileExists = existsSync, today = new Date().toISOString().slice(0, 10) } = {},
) {
  const errors = [];
  const elementIds = new Set();
  const dfd = model.dfd ?? {};

  const addElements = (group, label) => {
    for (const [i, element] of (group ?? []).entries()) {
      if (!element?.id) {
        errors.push(`${label}[${i}].id: is required`);
        continue;
      }
      if (elementIds.has(element.id)) {
        errors.push(`${label}[${i}].id: duplicate ${element.id}`);
      }
      elementIds.add(element.id);
    }
  };
  addElements(dfd.external_entities, "dfd.external_entities");
  addElements(dfd.processes, "dfd.processes");
  addElements(dfd.data_stores, "dfd.data_stores");
  addElements(dfd.flows, "dfd.flows");

  for (const [i, process] of (dfd.processes ?? []).entries()) {
    if (process.location && !fileExists(process.location)) {
      errors.push(`dfd.processes[${i}].location: missing file ${process.location}`);
    }
  }
  for (const [i, flow] of (dfd.flows ?? []).entries()) {
    for (const end of ["from", "to"]) {
      if (!elementIds.has(flow[end])) {
        errors.push(`dfd.flows[${i}].${end}: unknown element ${flow[end]}`);
      }
    }
  }

  const threatIds = new Set();
  const coveredElements = new Set();
  const walkedCategories = new Set();
  for (const [i, threat] of (model.threats ?? []).entries()) {
    const at = `threats[${i}]`;
    if (!/^LND-[0-9]{3}$/.test(threat.id ?? "")) {
      errors.push(`${at}.id: must match LND-NNN`);
    } else if (threatIds.has(threat.id)) {
      errors.push(`${at}.id: duplicate ${threat.id}`);
    }
    threatIds.add(threat.id);

    if (CATEGORIES.includes(threat.category)) {
      walkedCategories.add(threat.category);
    } else {
      errors.push(`${at}.category: must be one of ${CATEGORIES.join(", ")}`);
    }
    if (!threat.title) errors.push(`${at}.title: is required`);
    if (!threat.description) errors.push(`${at}.description: is required`);

    const elements = Array.isArray(threat.elements) ? threat.elements : [];
    if (elements.length === 0) {
      errors.push(`${at}.elements: must list at least one DFD element`);
    }
    for (const id of elements) {
      if (elementIds.has(id)) coveredElements.add(id);
      else errors.push(`${at}.elements: unknown element ${id}`);
    }

    const mitigations = Array.isArray(threat.mitigations) ? threat.mitigations : [];
    if (threat.mitigations !== undefined && !Array.isArray(threat.mitigations)) {
      errors.push(`${at}.mitigations: must be a list of paths`);
    }
    for (const path of mitigations) {
      if (!fileExists(path)) errors.push(`${at}.mitigations: missing file ${path}`);
    }

    const risk = threat.accepted_risk;
    if (mitigations.length === 0 && !risk) {
      errors.push(`${at}: needs a mitigation or an accepted_risk`);
    }
    if (risk) {
      if (!risk.owner) errors.push(`${at}.accepted_risk.owner: is required`);
      if (!DATE_PATTERN.test(risk.review_date ?? "")) {
        errors.push(`${at}.accepted_risk.review_date: must be an ISO date (YYYY-MM-DD)`);
      } else if (risk.review_date < today) {
        errors.push(
          `${at}.accepted_risk.review_date: ${risk.review_date} has passed; re-review the risk`,
        );
      }
    }
  }

  for (const id of elementIds) {
    if (!coveredElements.has(id)) errors.push(`dfd: ${id} is not analysed by any threat`);
  }
  for (const category of CATEGORIES) {
    if (!walkedCategories.has(category)) {
      errors.push(`threats: no threat walks the ${category} category`);
    }
  }
  return errors;
}

function main() {
  const root = process.cwd();
  const model = parseYaml(readFileSync(join(root, MODEL_PATH), "utf8"));
  const errors = validateLinddun(model, {
    fileExists: (path) => existsSync(join(root, path)),
  });
  if (errors.length > 0) {
    for (const error of errors) console.error(`${MODEL_PATH}: ${error}`);
    console.error(`\n${errors.length} LINDDUN trace error(s).`);
    process.exitCode = 1;
    return;
  }
  const elementCount =
    (model.dfd?.external_entities?.length ?? 0) +
    (model.dfd?.processes?.length ?? 0) +
    (model.dfd?.data_stores?.length ?? 0) +
    (model.dfd?.flows?.length ?? 0);
  console.log(
    `LINDDUN model OK: ${model.threats.length} threat(s) over ${elementCount} DFD element(s).`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) main();
