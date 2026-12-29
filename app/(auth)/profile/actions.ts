"use server";

// mutation-exempt: partially migrated. upsertProfile and regenerateCardId use
// defineMutation; the remaining actions in this file are tracked for migration
// in follow-up issues under #1022.

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

import { needsStepUp, STEP_UP_REQUIRED } from "@/lib/auth/assurance";
import { deleteAccountAndData } from "@/lib/account/deleteAccount";
import { syncBlockingKeys } from "@/lib/account/duplicates";
import {
  ensureRecordSecret,
  secretExistsByUserId,
} from "@/lib/attestation/recordSecret";
import {
  createRawCapability,
  digestCapability,
  EMERGENCY_FIELD_ALLOWLIST,
} from "@/lib/emergency/capability";
import {
  generateCardPin,
  hashCardPin,
  PIN_GATEABLE_FIELDS,
} from "@/lib/emergency/card-pin";
import {
  getStaticFallbackStore,
  writeStaticTombstone,
} from "@/lib/emergency/static-fallback";
import {
  buildProfileExportBundle,
  getProfileCardPublicId,
  getProfileForEdit,
  getProfileRevisionState,
  getProfileSecretStatus,
} from "@/lib/phi";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import type { ProfileRow } from "@/lib/supabase/types";
import type { ConsentPurpose, DisclosurePolicy } from "@/lib/supabase/types";
import { profileFormSchema } from "@/lib/validation/profile";
import {
  computeRevisionCommitment,
  DEFAULT_DISCLOSURE_POLICY,
  normalizeEmergencyRecord,
} from "@/lib/records/canonicalization";

import { serverEnv } from "@/lib/env-server";
import { logError, logInfo } from "@/lib/logging/logger";
import { getBaseUrl } from "@/lib/url/getBaseUrl";
import { defineMutation } from "@/lib/mutations/define-mutation";
import { withIdempotency } from "@/lib/idempotency/withIdempotency";

export interface ProfileFormState {
  error?: string;
  errors?: Record<string, string>;
  success?: boolean;
  code?:
    | "STALE_REVISION"
    | "AUTH_REQUIRED"
    | "VALIDATION"
    | "DATABASE"
    | typeof STEP_UP_REQUIRED;
  currentRevisionId?: string;
}

export type CapabilityShareState = {
  error?: string;
  capabilityUrl?: string;
  expiresAt?: string;
  /** Issue #631: shown once for printing; only its hash is stored. */
  cardPin?: string;
};

/**
 * Issues an emergency capability once and returns the raw value only to the
 * authenticated patient. The database receives its SHA-256 digest, never a
 * usable QR/link value. A 180-day emergency lifetime is the migration policy;
 * patients can issue a replacement before it expires.
 */
export async function createEmergencyCapability(
  _previous: CapabilityShareState | undefined,
  formData: FormData,
): Promise<CapabilityShareState> {
  void _previous;
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "You must be signed in." };

  return withIdempotency(
    { formData, action: "createEmergencyCapability" },
    async () => {
      return _createEmergencyCapabilityImpl(user.id);
    },
  );
}

async function _createEmergencyCapabilityImpl(
  _userId: string,
): Promise<CapabilityShareState> {
  const supabase = await createClient();
  const rawCapability = createRawCapability();
  // Stay below the database's 180-day hard ceiling to tolerate small
  // application/database clock differences without weakening the policy.
  const expiresAt = new Date(
    Date.now() + 179 * 24 * 60 * 60 * 1000,
  ).toISOString();
  const { data: capability, error } = await supabase.rpc(
    "create_emergency_capability",
    {
      p_token_digest: digestCapability(rawCapability),
      p_purpose: "emergency",
      p_field_allowlist: EMERGENCY_FIELD_ALLOWLIST,
      p_expires_at: expiresAt,
      p_max_views: null,
    },
  );
  if (error || !capability) {
    logError("Failed to issue emergency capability", error, {
      route: "/profile (action: createEmergencyCapability)",
    });
    return { error: "Could not create a new emergency QR. Please try again." };
  }

  // Issue #631: a fresh printed PIN per card rotation. A card without its
  // PIN would lock the patient's sensitive fields, so revoke it on failure.
  const cardPin = generateCardPin();
  const { error: pinError } = await createAdminClient().rpc("set_card_pin", {
    p_capability_id: capability.id,
    p_pin_hash: await hashCardPin(cardPin),
  });
  if (pinError) {
    logError("Failed to store card PIN", pinError, {
      route: "/profile (action: createEmergencyCapability)",
    });
    await supabase.rpc("revoke_emergency_capability", {
      p_capability_id: capability.id,
    });
    return { error: "Could not create a new emergency QR. Please try again." };
  }

  revalidatePath("/profile");
  return {
    capabilityUrl: `${await getBaseUrl()}/card/c/${rawCapability}`,
    expiresAt,
    cardPin,
  };
}

export type RevokeCapabilityState = {
  error?: string;
  revokedId?: string;
};

/**
 * Issue #385: individually revoke one active emergency capability share,
 * rather than only being able to issue new ones with no way to manage
 * existing ones. Wraps the revoke_emergency_capability RPC (already
 * existed in the schema, unused anywhere in the app until now) — it's
 * already scoped to auth.uid() and idempotent (revoking an
 * already-revoked capability is a no-op, not an error).
 */
export async function revokeEmergencyCapability(
  _previous: RevokeCapabilityState | undefined,
  formData: FormData,
): Promise<RevokeCapabilityState> {
  void _previous;
  const capabilityId = formData.get("capabilityId");
  if (typeof capabilityId !== "string" || !capabilityId) {
    return { error: "Missing capability id." };
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "You must be signed in." };

  const { error } = await supabase.rpc("revoke_emergency_capability", {
    p_capability_id: capabilityId,
  });
  if (error) {
    logError("Failed to revoke emergency capability", error, {
      route: "/profile (action: revokeEmergencyCapability)",
    });
    return { error: "Could not revoke this share. Please try again." };
  }

  // Issue #1024: the backup copy must never serve a revoked capability. Its
  // tombstone is keyed by digest, so it is written here without the raw token.
  // If it fails, report it so the user retries; revoke is idempotent.
  const fallbackStore = getStaticFallbackStore();
  if (fallbackStore) {
    try {
      const { data: capability, error: lookupError } = await createAdminClient()
        .from("emergency_capabilities")
        .select("token_digest")
        .eq("id", capabilityId)
        .eq("user_id", user.id)
        .maybeSingle();
      if (lookupError || !capability) {
        throw new Error("CAPABILITY_LOOKUP_FAILED");
      }
      await writeStaticTombstone(
        fallbackStore,
        capability.token_digest,
        new Date().toISOString(),
      );
    } catch (tombstoneError) {
      logError("Failed to write emergency backup-copy tombstone", tombstoneError, {
        route: "/profile (action: revokeEmergencyCapability)",
      });
      return {
        error:
          "Revoked on the live card, but the backup copy could not be updated. Please try again.",
      };
    }
  }

  revalidatePath("/profile");
  return { revokedId: capabilityId };
}

// --- Data export (Issue #12) ---

export type ProfileExport = {
  exportedAt: string;
  schemaVersion: 2;
  profile: Record<string, unknown>;
  recordRevisions: Record<string, unknown>[];
  disclosureSettings: Record<string, unknown>;
  consentEvents: Record<string, unknown>[];
  verificationRequests: Record<string, unknown>[];
  accessAuditSummaries: Record<string, unknown>[];
  storageObjects: {
    bucket: string;
    name: string;
    size: number | null;
    createdAt: string | null;
  }[];
  checksum: { algorithm: "sha256"; value: string };
};

/**
 * Returns the authenticated caller's own `profiles` row as a
 * structured export object. Relies on Supabase RLS — no service
 * role key is used, so a user can never fetch another user's row.
 *
 * Issue #972: all PHI table reads and the export-bundle projection live in
 * `lib/phi/`; this action only orchestrates auth, step-up and checksum.
 */
export async function exportMyProfileData(): Promise<
  | { data: ProfileExport }
  | { error: string; code?: typeof STEP_UP_REQUIRED }
> {
  const supabase = await createClient();

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return { error: "You must be signed in to export your data." };
  }

  // Issue #522: a full health-record export is exactly the kind of
  // high-impact action a stolen session cookie should not be enough for --
  // require a completed step-up challenge when MFA is enrolled.
  if (await needsStepUp(supabase, "aal2")) {
    return {
      error: "Additional verification is required to export your data.",
      code: STEP_UP_REQUIRED,
    };
  }

  const bundle = await buildProfileExportBundle(supabase, user.id);
  if (!bundle) {
    return {
      error:
        "Could not assemble your complete profile export. Please try again.",
    };
  }

  return {
    data: {
      exportedAt: new Date().toISOString(),
      schemaVersion: 2,
      ...bundle,
    },
  };
}

/** Reads a repeated text-list field, dropping blank rows left by the +/- UI. */
function getTagList(formData: FormData, name: string): string[] {
  return formData
    .getAll(name)
    .map((value) => value.toString().trim())
    .filter((value) => value.length > 0);
}

/**
 * Emergency contacts are submitted as one JSON hidden input (see
 * EmergencyContactsField) rather than indexed field names. Blank rows (all
 * three sub-fields empty) are dropped the same way tag-list rows are.
 */
function getEmergencyContacts(formData: FormData): unknown[] {
  const raw = formData.get("emergencyContactsJson");
  if (typeof raw !== "string") {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (contact) =>
        contact &&
        typeof contact === "object" &&
        [contact.name, contact.phone, contact.relationship].some(
          (value) => typeof value === "string" && value.trim().length > 0,
        ),
    );
  } catch {
    return [];
  }
}

type RegenerateCardResult = { error?: string };

/**
 * Card regeneration, migrated to the mutation pipeline (issue #1022). The
 * rotation, its audit row and the revalidation inputs all come from one RPC
 * transaction.
 */
export const regenerateCardId = defineMutation({
  name: "regenerateCardId",
  // The current id is read before the rotation so the post-commit hook can
  // revalidate the old public card page as well as the new one.
  load: ({ actor }) => getProfileCardPublicId(actor.supabase, actor.user.id),
  readInput: () => ({}),
  schema: z.object({}),

  // The card_public_id is generated server-side, so the form has no variable
  // fields beyond the idempotency key.
  idempotency: true,
  audit: () => ({}),
  outbox: {
    skip: "No card-regeneration event is documented in the ADR-0011 catalog yet; add one before emitting from this mutation.",
  },

  write: { rpc: "regenerate_card_public_id", args: () => ({}) },

  fail: ({ error }): RegenerateCardResult => ({ error }),

  onError: ({ cause }): RegenerateCardResult => {
    logError("Failed to regenerate card id", cause, {
      route: "/profile (action: regenerateCardId)",
    });
    return { error: "Could not regenerate your QR code. Please try again." };
  },

  onCommitted: (data, { loaded: current }): RegenerateCardResult => {
    revalidatePath("/profile");
    if (current) revalidatePath(`/card/${current}`);
    if (typeof data === "string") revalidatePath(`/card/${data}`);
    return {};
  },
});

/**
 * Issue #537: audit-trail entry for a Web NFC card-link write. Records only
 * the outcome, never the capability URL/token itself — the URL is the
 * bearer secret and must not be persisted or sent to telemetry (see
 * lib/logging/logger.ts's Hard Rule).
 */
export async function logNfcCardWrite(
  outcome: "success" | "error",
): Promise<void> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return;

  logInfo("Emergency card link written to NFC tag", {
    route: "/profile (action: logNfcCardWrite)",
    userId: user.id,
    outcome,
  });
}

export async function recordConsentChoice(formData: FormData): Promise<void> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) throw new Error("AUTH_REQUIRED");
  const purpose = formData.get("purpose")?.toString() as ConsentPurpose;
  const action =
    formData.get("action") === "acknowledged" ? "acknowledged" : "withdrawn";
  const allowed: ConsentPurpose[] = [
    "emergency_public_disclosure",
    "offline_caching",
    "clinical_verification",
    "optional_analytics",
    "emergency_contact_notification",
  ];
  if (!allowed.includes(purpose)) throw new Error("INVALID_CONSENT_PURPOSE");
  const { error } = await supabase.rpc("record_consent", {
    p_purpose: purpose,
    p_purpose_version: 1,
    p_action: action,
    p_idempotency_key: crypto.randomUUID(),
  });
  if (error) throw new Error("CONSENT_UPDATE_FAILED");
  const cardPublicId = await getProfileCardPublicId(supabase, user.id);
  revalidatePath("/profile");
  if (cardPublicId) revalidatePath(`/card/${cardPublicId}`);
}

export async function updateDisclosureChoices(
  formData: FormData,
): Promise<void> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) throw new Error("AUTH_REQUIRED");
  const expected = formData.get("expectedRevisionId")?.toString();
  if (!expected) throw new Error("STALE_REVISION");
  const fields = { ...DEFAULT_DISCLOSURE_POLICY.fields };
  for (const field of Object.keys(fields)) {
    fields[field as keyof typeof fields] =
      formData.get(`field:${field}`) === "on";
  }
  fields.date_of_birth = false; // only derived age may ever be public
  const requiresCardPin = PIN_GATEABLE_FIELDS.filter(
    (field) => formData.get(`pin:${field}`) === "on",
  );
  const policy: DisclosurePolicy = {
    version: 1,
    fields,
    ...(requiresCardPin.length > 0
      ? { requires_card_pin: requiresCardPin }
      : {}),
  };
  const { error } = await supabase.rpc("update_disclosure_policy", {
    p_expected_revision_id: expected,
    p_disclosure_policy: policy,
  });
  if (error)
    throw new Error(
      error.code === "40001" ? "STALE_REVISION" : "DISCLOSURE_UPDATE_FAILED",
    );
  const cardPublicId = await getProfileCardPublicId(supabase, user.id);
  revalidatePath("/profile");
  if (cardPublicId) revalidatePath(`/card/${cardPublicId}`);
}

/**
 * Fills in defaults for fields the UI doesn't expose yet (grown field group
 * by field group across several commits) from the existing row, so a save
 * never silently wipes data the current form doesn't render a control for.
 */
function toFormDefaults(existing: ProfileRow | null) {
  return {
    name: existing?.name ?? "",
    dateOfBirth: existing?.date_of_birth ?? "",
    language: existing?.language ?? "",
    photoUrl: existing?.photo_url ?? "",
    bloodGroup: existing?.blood_group ?? ("unknown" as const),
    genotype: existing?.genotype ?? ("unknown" as const),
    allergies: existing?.allergies ?? [],
    medications: existing?.medications ?? [],
    chronicConditions: existing?.chronic_conditions ?? [],
    emergencyContacts: existing?.emergency_contacts ?? [],
  };
}

/**
 * Profile save, migrated to the mutation pipeline (issue #1022).
 *
 * Stages: load the current row → stale-revision check → validate → commitment
 * → one save_record_revision RPC (revision + audit row in one transaction) →
 * best-effort duplicate-detection sync and revalidation.
 */
export const upsertProfile = defineMutation({
  name: "upsertProfile",
  load: ({ actor }) => getProfileForEdit(actor.supabase, actor.user.id),

  // Optimistic concurrency only applies to updating a row that already
  // exists — a brand-new profile (existing === null, e.g. right after
  // signup) has no prior version to conflict with, and ProfileForm only
  // renders the expectedUpdatedAt hidden input when a profile is passed in,
  // so requiring the token unconditionally here made every first-ever save
  // fail with "Missing concurrency token."
  authorize: ({ formData, loaded: existing }): ProfileFormState | null => {
    if (!existing) return null;

    const expectedRevisionId = formData.get("expectedRevisionId")?.toString();
    if (
      typeof expectedRevisionId !== "string" ||
      expectedRevisionId.length === 0
    ) {
      return { error: "Missing concurrency token. Please reload the page." };
    }

    if (existing.current_revision_id !== expectedRevisionId) {
      return {
        code: "STALE_REVISION",
        currentRevisionId: existing.current_revision_id ?? undefined,
        error:
          "This profile was updated elsewhere since you loaded this page. Reload and reapply your changes before saving.",
      };
    }
    return null;
  },

  readInput: ({ formData, loaded: existing }) => ({
    ...toFormDefaults(existing),
    name: formData.get("name"),
    dateOfBirth: formData.get("dateOfBirth") || undefined,
    language: formData.get("language") || undefined,
    photoUrl: formData.get("photoUrl") || undefined,
    bloodGroup: formData.get("bloodGroup") || undefined,
    genotype: formData.get("genotype") || undefined,
    allergies: getTagList(formData, "allergies"),
    medications: getTagList(formData, "medications"),
    chronicConditions: getTagList(formData, "chronicConditions"),
    emergencyContacts: getEmergencyContacts(formData),
  }),
  schema: profileFormSchema,

  idempotency: {
    skip: "Saves are guarded by the expectedRevisionId concurrency token; a replayed save is rejected as STALE_REVISION.",
  },
  audit: () => ({}),
  outbox: {
    skip: "record_saved is written inside save_record_revision because it needs the new revision id.",
  },

  write: {
    rpc: "save_record_revision",
    args: async ({ actor, input, loaded: existing }) => {
      const secret = await ensureRecordSecret(actor.user.id);
      const emergencyData = normalizeEmergencyRecord({
        name: input.name,
        date_of_birth: input.dateOfBirth || null,
        language: input.language || null,
        photo_url: input.photoUrl || null,
        blood_group: input.bloodGroup,
        genotype: input.genotype,
        allergies: input.allergies,
        medications: input.medications,
        chronic_conditions: input.chronicConditions,
        emergency_contacts: input.emergencyContacts,
      });
      return {
        p_expected_revision_id: existing?.current_revision_id ?? null,
        p_emergency_data: emergencyData,
        p_provenance: {},
        p_disclosure_policy:
          existing?.disclosure_policy ?? DEFAULT_DISCLOSURE_POLICY,
        p_commitment: computeRevisionCommitment(emergencyData, secret),
      };
    },
  },

  fail: ({ error, errors }): ProfileFormState => ({ error, errors }),

  onError: ({ stage, code, message, cause }): ProfileFormState => {
    if (stage === "prepare") {
      logError("Failed to ensure record secret", cause, {
        route: "/profile (action: upsertProfile)",
      });
      return {
        code: "DATABASE",
        error: "Your record could not be saved safely. Please try again.",
      };
    }
    if (message?.includes("STALE_REVISION") || code === "40001") {
      return {
        code: "STALE_REVISION",
        error:
          "This record has a newer revision. Reload before merging your changes.",
      };
    }
    logError("Failed to upsert profile in database", cause, {
      route: "/profile (action: upsertProfile)",
    });
    return {
      code: "DATABASE",
      error: "Your record could not be saved. Please try again.",
    };
  },

  onCommitted: async (_data, { actor, input }): Promise<ProfileFormState> => {
    // Issue #628: refresh keyed duplicate-detection blocking keys. Best effort:
    // a failure must never block saving emergency information.
    if (serverEnv.ACCOUNT_LINKAGE_HMAC_SECRET) {
      try {
        await syncBlockingKeys(
          createAdminClient(),
          serverEnv.ACCOUNT_LINKAGE_HMAC_SECRET,
          actor.user.id,
          {
            phone: actor.user.phone,
            name: input.name,
            dateOfBirth: input.dateOfBirth || null,
          },
        );
      } catch (keyError) {
        logError("Failed to sync duplicate-detection keys", keyError, {
          route: "/profile (action: upsertProfile)",
        });
      }
    }

    const updatedCardPublicId = await getProfileCardPublicId(
      actor.supabase,
      actor.user.id,
    );

    revalidatePath("/profile");
    if (updatedCardPublicId) {
      revalidatePath(`/card/${updatedCardPublicId}`);
    }
    return { success: true };
  },
});

export async function deleteAccount(
  _prevState: ProfileFormState | undefined,
  formData: FormData,
): Promise<ProfileFormState> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { error: "You must be signed in." };
  }

  // Issue #522: a stolen session cookie alone must not be enough to delete
  // the account -- if the user has MFA enrolled, the session must have
  // actually completed a step-up challenge in this login.
  if (await needsStepUp(supabase, "aal2")) {
    return {
      error: "Additional verification is required to delete your account.",
      code: STEP_UP_REQUIRED,
    };
  }

  const confirm = formData.get("confirm")?.toString().trim();
  if (confirm !== "DELETE") {
    return { error: "Type DELETE to confirm." };
  }

  const admin = createAdminClient();

  try {
    await deleteAccountAndData(admin, user.id);
  } catch (error) {
    logError("Failed to delete account data", error, {
      route: "/profile (action: deleteAccount)",
    });
    return {
      error:
        "Could not delete your account. Please try again or contact support if this continues.",
    };
  }

  await supabase.auth.signOut();
  redirect("/");
}

/**
 * Raises a "please re-verify my card" request for the caller's own
 * currently-computed record hash (recomputed fresh here, never trusted
 * from client input, so a stale/forged hash can't be queued). Minimal,
 * queue-only implementation — actually re-attesting is a CHW-facing tool
 * (lafiya-verifier) out of scope for this app; see
 * supabase/migrations/20260729120200_reattestation_requests.sql.
 *
 * Idempotent: a second request for the same (user, hash) while one is
 * still pending is treated as success rather than an error (unique
 * partial index on the table enforces this at the DB level).
 */
export async function requestReattestation(
  _prevState: ProfileFormState | undefined,
  formData: FormData,
): Promise<ProfileFormState> {
  void formData;
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { error: "You must be signed in." };
  }

  const revisionState = await getProfileRevisionState(supabase, user.id);

  if (!revisionState) {
    return { error: "Complete your profile before requesting verification." };
  }

  if (!revisionState.currentRevisionId)
    return {
      error: "Save your profile before requesting verification.",
    };
  const { error } = await supabase.rpc("request_revision_verification", {
    p_expected_revision_id: revisionState.currentRevisionId,
  });

  if (error) {
    logError("Failed to create reattestation request", error, {
      route: "/profile (action: requestReattestation)",
    });
    if (error.code === "40001")
      return {
        code: "STALE_REVISION",
        error: "This record changed. Reload before requesting verification.",
      };
    if (error.message.includes("CONSENT_REQUIRED"))
      return {
        error: "Allow clinical verification in Privacy and consent first.",
      };
    return { error: "Could not request verification. Please try again." };
  }

  revalidatePath("/profile");
  return { success: true };
}

// --- Profile secret repair (Issue #149) ---

export type RepairSecretResult =
  | { status: "already_ok" }
  | { status: "repaired" }
  | { status: "not_found" }
  | { status: "unauthorized" }
  | { status: "step_up_required" }
  | { status: "error"; error: string };

/**
 * Repairs a profile whose record secret was not provisioned (e.g.
 * ensureRecordSecret failed transiently after the profile save
 * succeeded). Idempotent: if the secret already exists the result is
 * "already_ok". Safe under concurrency: the underlying
 * ensureRecordSecret uses upsert with ignoreDuplicates so a race
 * between two concurrent repair requests cannot create duplicate rows
 * or rotate an existing secret.
 *
 * Never returns the raw secret — the result is purely a status
 * descriptor so it can safely be sent to the client.
 */
export async function repairProfileSecret(): Promise<RepairSecretResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { status: "unauthorized" };
  }

  // Issue #522: this repair path can provision a new record secret for the
  // caller's profile -- the same "a stolen session shouldn't be enough"
  // reasoning as the other high-impact actions in this file applies here.
  if (await needsStepUp(supabase, "aal2")) {
    return { status: "step_up_required" };
  }

  // Resolve the authenticated user's profile via the PHI boundary. RLS
  // (eq(user_id)) ensures a user can never reference another user's profile.
  const profileExists = await getProfileSecretStatus(supabase, user.id);

  if (!profileExists) {
    return { status: "not_found" };
  }

  // Check whether a secret already exists — idempotent fast path.
  const exists = await secretExistsByUserId(user.id);
  if (exists) {
    return { status: "already_ok" };
  }

  // Secret is missing — provision it via the existing admin-only helper.
  // ensureRecordSecret uses upsert with ignoreDuplicates so a concurrent
  // request that created the secret between our check and this write will
  // be safely absorbed.
  try {
    await ensureRecordSecret(user.id);
  } catch (err) {
    logError("Failed to repair profile secret", err, {
      route: "/profile (action: repairProfileSecret)",
      userId: user.id,
    });
    return {
      status: "error",
      error: "Could not provision verification secret. Please try again later.",
    };
  }

  revalidatePath("/profile");
  return { status: "repaired" };
}
