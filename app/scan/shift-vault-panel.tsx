"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { renderOfflineEnvelope } from "@/public/offline-cache-helpers.js";
import {
  SHIFT_MAX_CARDS,
  SHIFT_MAX_MS,
  endShift,
  flushVaultAudit,
  getShift,
  isShiftActive,
  listVault,
  openVaultEntry,
  openVaultStore,
  queueTriageNote,
  saveTriageNote,
  startShift,
  wipeIfExpired,
} from "@/public/shift-vault.js";

type Shift = { startedAt: number; endsAt: number; credentialId: string | null };
type VaultItem = { id: string; scannedAt: number };

/** Coded intervention list (clinically reviewed, issue #1069). */
const INTERVENTIONS = [
  "adrenaline",
  "oxygen",
  "cpr",
  "iv_access",
  "wound_care",
  "splint",
  "analgesia",
  "other",
] as const;

const RESPONDER_ROLES = [
  "first_responder",
  "emt",
  "nurse",
  "physician",
  "other",
] as const;

const NOTE_TEXT_MAX = 500;
=======

const toBase64Url = (buf: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const fromBase64Url = (value: string) =>
  Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
    c.charCodeAt(0),
  );

async function platformVerifierAvailable(): Promise<boolean> {
  try {
    return (
      typeof PublicKeyCredential !== "undefined" &&
      (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())
    );
  } catch {
    return false;
  }
}

/** Shift-scoped device-unlock credential; only its id is kept, in the vault. */
async function createShiftCredential(): Promise<string | null> {
  if (!(await platformVerifierAvailable())) return null;
  try {
    const credential = (await navigator.credentials.create({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { name: "Lafiya responder shift" },
        user: {
          id: crypto.getRandomValues(new Uint8Array(16)),
          name: "responder-shift",
          displayName: "Responder shift",
        },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: {
          authenticatorAttachment: "platform",
          userVerification: "required",
        },
        timeout: 60_000,
      },
    })) as PublicKeyCredential | null;
    return credential ? toBase64Url(credential.rawId) : null;
  } catch {
    return null;
  }
}

async function verifyDeviceUnlock(
  credentialId: string | null,
): Promise<boolean> {
  if (!credentialId) return true; // Not available on this device.
  try {
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: [
          { type: "public-key", id: fromBase64Url(credentialId) },
        ],
        userVerification: "required",
        timeout: 60_000,
      },
    });
    return assertion !== null;
  } catch {
    return false;
  }
}

/**
 * Issue #873: opt-in responder shift vault on /scan. Cards opened during a
 * shift (with patient offline consent) stay available offline until the
 * shift ends, then the vault key is destroyed.
 */
export function ShiftVaultPanel() {
  const store = useMemo(
    () => (typeof indexedDB === "undefined" ? null : openVaultStore()),
    [],
  );
  const [shift, setShift] = useState<Shift | null>(null);
  const [items, setItems] = useState<VaultItem[]>([]);
  const [hours, setHours] = useState(12);
  const [openHtml, setOpenHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noteCardId, setNoteCardId] = useState<string | null>(null);
  const [noteTime, setNoteTime] = useState("");
  const [noteInterventions, setNoteInterventions] = useState<string[]>([]);
  const [noteText, setNoteText] = useState("");
  const [noteRole, setNoteRole] = useState<string>(RESPONDER_ROLES[0]);
  const [noteStatus, setNoteStatus] = useState<string | null>(null);
  const [savingNote, setSavingNote] = useState(false);

  const refresh = useCallback(async () => {
    if (!store) return;
    await wipeIfExpired(store);
    const current = (await getShift(store)) as Shift | null;
    setShift(isShiftActive(current) ? current : null);
    setItems(await listVault(store));
    void flushVaultAudit(store);
  }, [store]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 60_000);
    window.addEventListener("online", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", refresh);
    };
  }, [refresh]);

  if (!store) return null;

  const onStart = async () => {
    setError(null);
    const credentialId = await createShiftCredential();
    await startShift(store, {
      durationMs: Math.min(hours * 3_600_000, SHIFT_MAX_MS),
      credentialId,
    });
    await refresh();
  };

  const onEnd = async () => {
    await endShift(store);
    setOpenHtml(null);
    await refresh();
  };

  const onOpen = async (id: string) => {
    setError(null);
    if (!(await verifyDeviceUnlock(shift?.credentialId ?? null))) {
      setError("Device unlock is required to reopen vaulted cards.");
      return;
    }
    const entry = await openVaultEntry(store, id);
    if (!entry) {
      setError("This card is no longer available.");
      return refresh();
    }
    setOpenHtml(renderOfflineEnvelope(entry.envelope));
  };

  const openNoteForm = (id: string) => {
    setError(null);
    setNoteStatus(null);
    setNoteCardId(id);
    setNoteTime(new Date().toTimeString().slice(0, 5));
    setNoteInterventions([]);
    setNoteText("");
    setNoteRole(RESPONDER_ROLES[0]);
  };

  const toggleIntervention = (value: string) => {
    setNoteInterventions((prev) =>
      prev.includes(value)
        ? prev.filter((v) => v !== value)
        : [...prev, value],
    );
  };

  const onSaveNote = async () => {
    if (!noteCardId) return;
    setError(null);
    setNoteStatus(null);
    setSavingNote(true);
    try {
      const note = {
        cardId: noteCardId,
        time: noteTime || new Date().toTimeString().slice(0, 5),
        interventions: noteInterventions,
        text: noteText.slice(0, NOTE_TEXT_MAX),
        role: noteRole,
        createdAt: Date.now(),
      };
      const saved = await saveTriageNote(store, note);
      if (!saved) {
        setError("Could not save the triage note on this device.");
        return;
      }
      await queueTriageNote(store, saved);
      setNoteStatus(
        navigator.onLine
          ? "Note saved and queued for sync."
          : "Note saved offline. It will sync when you reconnect.",
      );
      setNoteCardId(null);
      setNoteText("");
      setNoteInterventions([]);
    } catch {
      setError("Could not save the triage note on this device.");
    } finally {
      setSavingNote(false);
    }
  };

  return (
    <section
      aria-labelledby="shift-vault-heading"
      className="mx-auto max-w-xl space-y-3 p-4 text-sm text-zinc-100"
    >
      <h2 id="shift-vault-heading" className="text-base font-semibold">
        Responder shift vault
      </h2>
      {shift ? (
        <>
          <p>
            Shift active until {new Date(shift.endsAt).toLocaleTimeString()}.{" "}
            {items.length}/{SHIFT_MAX_CARDS} cards kept offline. Cards are wiped
            automatically when the shift ends.
          </p>
          <ul className="space-y-1">
            {items.map((item) => (
              <li key={item.id} className="flex items-center gap-3">
                <button
                  type="button"
                  className="underline"
                  onClick={() => void onOpen(item.id)}
                >
                  Card scanned {new Date(item.scannedAt).toLocaleTimeString()}
                </button>
                <button
                  type="button"
                  className="rounded border px-2 py-0.5 text-xs"
                  onClick={() => openNoteForm(item.id)}
                >
                  Add triage note
                </button>
              </li>
            ))}
          </ul>
          {noteCardId && (
            <form
              className="space-y-2 rounded border border-zinc-700 p-3"
              onSubmit={(e) => {
                e.preventDefault();
                void onSaveNote();
              }}
            >
              <p className="font-medium">Triage note (stored encrypted)</p>
              <div className="flex items-center gap-2">
                <label htmlFor="note-time">Time</label>
                <input
                  id="note-time"
                  type="time"
                  value={noteTime}
                  onChange={(e) => setNoteTime(e.target.value)}
                  className="rounded bg-zinc-800 px-2 py-1"
                />
                <label htmlFor="note-role">Role</label>
                <select
                  id="note-role"
                  value={noteRole}
                  onChange={(e) => setNoteRole(e.target.value)}
                  className="rounded bg-zinc-800 px-2 py-1"
                >
                  {RESPONDER_ROLES.map((role) => (
                    <option key={role} value={role}>
                      {role.replace(/_/g, " ")}
                    </option>
                  ))}
                </select>
              </div>
              <fieldset className="flex flex-wrap gap-2">
                <legend className="sr-only">Interventions</legend>
                {INTERVENTIONS.map((value) => (
                  <label key={value} className="flex items-center gap-1">
                    <input
                      type="checkbox"
                      checked={noteInterventions.includes(value)}
                      onChange={() => toggleIntervention(value)}
                    />
                    <span>{value.replace(/_/g, " ")}</span>
                  </label>
                ))}
              </fieldset>
              <label htmlFor="note-text" className="block">
                Notes
              </label>
              <textarea
                id="note-text"
                value={noteText}
                maxLength={NOTE_TEXT_MAX}
                rows={3}
                onChange={(e) => setNoteText(e.target.value)}
                className="w-full rounded bg-zinc-800 px-2 py-1"
              />
              <div className="flex items-center gap-2">
                <button
                  type="submit"
                  disabled={savingNote}
                  className="rounded border px-3 py-1"
                >
                  {savingNote ? "Saving…" : "Save note"}
                </button>
                <button
                  type="button"
                  className="rounded border px-3 py-1"
                  onClick={() => setNoteCardId(null)}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
          {noteStatus && <p role="status">{noteStatus}</p>}
          <button
            type="button"
            className="rounded border px-3 py-1"
            onClick={() => void onEnd()}
          >
            End shift and wipe vault
          </button>
        </>
      ) : (
        <div className="flex items-center gap-2">
          <label htmlFor="shift-hours">Shift length (hours)</label>
          <input
            id="shift-hours"
            type="number"
            min={1}
            max={12}
            value={hours}
            onChange={(e) =>
              setHours(Math.max(1, Math.min(12, Number(e.target.value) || 1)))
            }
            className="w-16 rounded bg-zinc-800 px-2 py-1"
          />
          <button
            type="button"
            className="rounded border px-3 py-1"
            onClick={() => void onStart()}
          >
            Start shift
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {openHtml && (
        <iframe
          title="Vaulted emergency card"
          sandbox=""
          srcDoc={openHtml}
          className="h-96 w-full rounded bg-white"
        />
      )}
    </section>
  );
}
