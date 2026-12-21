/**
 * Issue #1046: erasure requests propagated to partners.
 *
 * Egress points record a disclosure per (subject, partner, channel) using the
 * partner's pairwise subject id. When the subject deletes their account,
 * `enqueueErasureNotices` writes one notice plus one `subject:erasure_requested`
 * outbox event per partner, atomically, before the account's data is shredded.
 *
 * Partners pull their open notices and acknowledge them; acknowledgements are
 * idempotent. Notices still open past their SLA are escalated once via an
 * operator alert, and they are kept as evidence after the account is deleted.
 *
 * Only keyed hashes leave this module. No raw user id, PHI or capability token
 * is written to the disclosure ledger, the notices, or the outbox payload.
 */

import { createHmac, randomUUID } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import { logError } from "@/lib/logging/logger";
import { upcastPayload, validateOutboxPayload } from "@/lib/outbox/types";
import type { OutboxRow } from "@/lib/outbox/types";

export const ERASURE_EVENT_KEY = "subject:erasure_requested";
export const ERASURE_ACK_SLA_DAYS = 30;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DISCLOSURES = "partner_subject_disclosures";
const NOTICES = "partner_erasure_notices";

export type DisclosureChannel = "smart_launch" | "fhir_export" | "bulk_export" | "webhook";
export type ErasureAckStatus = "erased" | "retained";

export interface ErasureNotice {
  id: string;
  partnerId: string;
  subjectRef: string;
  requestedAt: string;
  dueAt: string;
  acknowledgedAt: string | null;
  ackStatus: ErasureAckStatus | null;
  escalatedAt: string | null;
}

/** Keyed hash of the user id used to find a subject's disclosures on deletion. */
export function subjectLookupKey(secret: string, userId: string): string {
  return createHmac("sha256", secret).update(JSON.stringify(["lookup", userId]), "utf8").digest("hex");
}

/** Pairwise subject id: stable per partner, unlinkable across partners. */
export function pairwiseSubjectRef(secret: string, partnerId: string, userId: string): string {
  return createHmac("sha256", secret)
    .update(JSON.stringify(["pairwise", partnerId, userId]), "utf8")
    .digest("hex");
}

function toNotice(row: Record<string, unknown>): ErasureNotice {
  return {
    id: row.id as string,
    partnerId: row.partner_id as string,
    subjectRef: row.subject_ref as string,
    requestedAt: row.requested_at as string,
    dueAt: row.due_at as string,
    acknowledgedAt: (row.acknowledged_at as string | null) ?? null,
    ackStatus: (row.ack_status as ErasureAckStatus | null) ?? null,
    escalatedAt: (row.escalated_at as string | null) ?? null,
  };
}

/** Records that a partner received this subject's data through `channel`. */
export async function recordSubjectDisclosure(input: {
  admin: SupabaseClient;
  secret: string;
  partnerId: string;
  userId: string;
  channel: DisclosureChannel;
  now?: Date;
}): Promise<void> {
  const { error } = await input.admin.from(DISCLOSURES).upsert(
    {
      subject_lookup: subjectLookupKey(input.secret, input.userId),
      partner_id: input.partnerId,
      subject_ref: pairwiseSubjectRef(input.secret, input.partnerId, input.userId),
      channel: input.channel,
      last_disclosed_at: (input.now ?? new Date()).toISOString(),
    },
    { onConflict: "subject_lookup,partner_id,channel" },
  );
  if (error) throw error;
}

/**
 * Queues an erasure notice and outbox event for every partner that holds the
 * subject's data, then drops the ledger rows. Safe to re-run: a partner that
 * already has a notice for this subject is skipped. Returns the partner count.
 */
export async function enqueueErasureNotices(input: {
  admin: SupabaseClient;
  secret: string;
  userId: string;
  now: Date;
}): Promise<number> {
  const lookup = subjectLookupKey(input.secret, input.userId);
  const { data, error } = await input.admin
    .from(DISCLOSURES)
    .select("partner_id, subject_ref")
    .eq("subject_lookup", lookup);
  if (error) throw error;

  const subjectRefByPartner = new Map<string, string>();
  for (const row of (data ?? []) as Array<{ partner_id: string; subject_ref: string }>) {
    subjectRefByPartner.set(row.partner_id, row.subject_ref);
  }

  const requestedAt = input.now.toISOString();
  const dueAt = new Date(input.now.getTime() + ERASURE_ACK_SLA_DAYS * MS_PER_DAY).toISOString();

  for (const [partnerId, subjectRef] of subjectRefByPartner) {
    const noticeId = randomUUID();
    const payload = {
      schema_version: 1,
      partner_id: partnerId,
      subject_ref: subjectRef,
      notice_id: noticeId,
      requested_at: requestedAt,
    };
    const valid = validateOutboxPayload(ERASURE_EVENT_KEY, payload);
    if (!valid.ok) throw new Error(`erasure event payload invalid: ${valid.error}`);

    const { error: enqueueError } = await input.admin.rpc("partner_enqueue_erasure", {
      p_notice_id: noticeId,
      p_partner_id: partnerId,
      p_subject_ref: subjectRef,
      p_due_at: dueAt,
      p_payload: payload,
    });
    if (enqueueError) throw enqueueError;
  }

  const { error: deleteError } = await input.admin.from(DISCLOSURES).delete().eq("subject_lookup", lookup);
  if (deleteError) throw deleteError;

  return subjectRefByPartner.size;
}

export async function listErasureNotices(
  admin: SupabaseClient,
  partnerId: string,
  limit = 100,
): Promise<ErasureNotice[]> {
  const { data, error } = await admin
    .from(NOTICES)
    .select("*")
    .eq("partner_id", partnerId)
    .order("requested_at", { ascending: false })
    .limit(Math.min(limit, 500));
  if (error) throw error;
  return (data ?? []).map((row) => toNotice(row as Record<string, unknown>));
}

export type AcknowledgeOutcome =
  | { outcome: "acknowledged"; notice: ErasureNotice }
  | { outcome: "already_acknowledged"; notice: ErasureNotice }
  | { outcome: "conflict"; notice: ErasureNotice }
  | { outcome: "not_found" };

/**
 * Records a partner's acknowledgement. Repeating the same status is a no-op
 * that returns the stored notice; a different status for an acknowledged
 * notice is a conflict and leaves the first answer in place.
 */
export async function acknowledgeErasureNotice(input: {
  admin: SupabaseClient;
  partnerId: string;
  noticeId: string;
  status: ErasureAckStatus;
  now: Date;
}): Promise<AcknowledgeOutcome> {
  const { data: current, error } = await input.admin
    .from(NOTICES)
    .select("*")
    .eq("id", input.noticeId)
    .eq("partner_id", input.partnerId)
    .maybeSingle();
  if (error) throw error;
  if (!current) return { outcome: "not_found" };

  const notice = toNotice(current as Record<string, unknown>);
  if (notice.acknowledgedAt) {
    return notice.ackStatus === input.status
      ? { outcome: "already_acknowledged", notice }
      : { outcome: "conflict", notice };
  }

  const { data: updated, error: updateError } = await input.admin
    .from(NOTICES)
    .update({ acknowledged_at: input.now.toISOString(), ack_status: input.status })
    .eq("id", input.noticeId)
    .eq("partner_id", input.partnerId)
    .is("acknowledged_at", null)
    .select("*")
    .maybeSingle();
  if (updateError) throw updateError;
  if (updated) return { outcome: "acknowledged", notice: toNotice(updated as Record<string, unknown>) };

  // Lost a race with a concurrent acknowledgement; the re-read sees its result.
  return acknowledgeErasureNotice(input);
}

/**
 * Escalates open notices whose SLA has passed. Each notice is escalated once
 * (`escalated_at` is set first, so a re-run does not alert again). Returns the
 * number of notices escalated in this run.
 */
export async function escalateOverdueErasureNotices(input: {
  admin: SupabaseClient;
  now: Date;
}): Promise<number> {
  const { data, error } = await input.admin
    .from(NOTICES)
    .select("id, partner_id, due_at")
    .is("acknowledged_at", null)
    .is("escalated_at", null)
    .lt("due_at", input.now.toISOString());
  if (error) throw error;

  let escalated = 0;
  for (const row of (data ?? []) as Array<{ id: string; partner_id: string; due_at: string }>) {
    const { data: claimed, error: claimError } = await input.admin
      .from(NOTICES)
      .update({ escalated_at: input.now.toISOString() })
      .eq("id", row.id)
      .is("escalated_at", null)
      .select("id")
      .maybeSingle();
    if (claimError) throw claimError;
    if (!claimed) continue;

    escalated++;
    logError("partner erasure acknowledgement overdue", undefined, {
      alert: "partner_erasure_ack_overdue",
      notice_id: row.id,
      partner_id: row.partner_id,
      due_at: row.due_at,
    });
  }
  return escalated;
}

/**
 * Outbox handler for `subject:erasure_requested`. The notice is already
 * visible to the partner once the row is written, so this only checks that
 * the payload is a known version and records the dispatch.
 */
export async function handleErasureRequested(row: OutboxRow): Promise<void> {
  const upcast = upcastPayload(ERASURE_EVENT_KEY, row.payload);
  if (!upcast.ok) throw new Error(`dead-letter: ${upcast.reason}`);
}
