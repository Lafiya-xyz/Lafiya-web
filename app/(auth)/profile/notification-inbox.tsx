"use client";

import { useEffect, useMemo, useState } from "react";

import { formatDateTime } from "@/lib/format/datetime";
import {
  INBOX_MESSAGES,
  unreadCount,
  upsertNotification,
  type InboxNotification,
} from "@/lib/notifications/inbox";
import { createClient } from "@/lib/supabase/client";

/** Hours a patient-approved triage note stays attached to the public card. */
const ATTACH_HOURS = 24;

type TriageNote = {
  id: string;
  created_at: string;
  responder_role: string | null;
  interventions: string[];
  free_text: string | null;
  attached_until: string | null;
};

function isAttached(note: TriageNote): boolean {
  if (!note.attached_until) return false;
  return new Date(note.attached_until).getTime() > Date.now();
}

/**
 * Issue #764: in-app inbox for security and access notifications. Rows are
 * RLS-scoped to the owner; new rows arrive via Supabase Realtime without a
 * page reload.
 */
export function NotificationInbox({
  userId,
  initial,
}: {
  userId: string;
  initial: InboxNotification[];
}) {
  const [items, setItems] = useState<InboxNotification[]>(initial);
  const [notes, setNotes] = useState<TriageNote[]>([]);
  const supabase = useMemo(() => createClient(), []);
  const unread = unreadCount(items);

  useEffect(() => {
    let cancelled = false;
    async function loadNotes() {
      const { data } = await (supabase as any)
        .from("triage_notes")
        .select(
          "id, created_at, responder_role, interventions, free_text, attached_until",
        )
        .eq("patient_id", userId)
        .order("created_at", { ascending: false });
      if (!cancelled && Array.isArray(data)) {
        setNotes(data as TriageNote[]);
      }
    }
    void loadNotes();
    return () => {
      cancelled = true;
    };
  }, [supabase, userId]);

  async function setAttach(noteId: string, attach: boolean) {
    const attachedUntil = attach
      ? new Date(Date.now() + ATTACH_HOURS * 60 * 60 * 1000).toISOString()
      : null;
    setNotes((current) =>
      current.map((note) =>
        note.id === noteId ? { ...note, attached_until: attachedUntil } : note,
      ),
    );
    await (supabase as any)
      .from("triage_notes")
      .update({ attached_until: attachedUntil })
      .eq("id", noteId)
      .eq("patient_id", userId);
  }

  useEffect(() => {
    const channel = supabase
      .channel(`user_notifications:${userId}`)
      .on(
        "postgres_changes" as never,
        {
          event: "*",
          schema: "public",
          table: "user_notifications",
          filter: `user_id=eq.${userId}`,
        },
        (payload: { new: InboxNotification }) => {
          if (payload.new?.id) {
            setItems((current) => upsertNotification(current, payload.new));
          }
        },
      )
      .subscribe();
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [supabase, userId]);

  async function markRead(id: string) {
    const readAt = new Date().toISOString();
    setItems((current) =>
      current.map((item) =>
        item.id === id ? { ...item, read_at: readAt } : item,
      ),
    );
    await (supabase as any)
      .from("user_notifications")
      .update({ read_at: readAt })
      .eq("id", id);
  }

  return (
    <section
      aria-labelledby="notification-inbox-heading"
      data-testid="notification-inbox"
      className="rounded-lg border border-zinc-300 p-5 dark:border-zinc-700"
    >
      <h2 id="notification-inbox-heading" className="font-semibold">
        Notifications{" "}
        <span
          data-testid="notification-unread-count"
          aria-live="polite"
          className="text-sm font-normal text-zinc-600 dark:text-zinc-400"
        >
          ({unread} unread)
        </span>
      </h2>
      {items.length === 0 ? (
        <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
          No notifications yet.
        </p>
      ) : (
        <ul className="mt-3 flex flex-col gap-2" aria-live="polite">
          {items.map((item) => (
            <li
              key={item.id}
              data-testid="notification-item"
              className={`flex flex-wrap items-center justify-between gap-2 text-sm ${
                item.read_at
                  ? "text-zinc-600 dark:text-zinc-400"
                  : "font-semibold"
              }`}
            >
              <span>
                {item.read_at ? null : (
                  <span className="sr-only">Unread: </span>
                )}
                {INBOX_MESSAGES[item.type]}{" "}
                <time dateTime={item.created_at} className="font-normal">
                  {formatDateTime(item.created_at)}
                </time>
              </span>
              {item.read_at ? null : (
                <button
                  type="button"
                  onClick={() => void markRead(item.id)}
                  className="rounded-full border border-zinc-950 px-3 py-1 text-xs focus:ring-2 focus:ring-zinc-400 focus:outline-none dark:border-zinc-50"
                >
                  Mark as read
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-5 border-t border-zinc-200 pt-4 dark:border-zinc-800">
        <h3 className="font-semibold">Responder triage notes</h3>
        <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
          Notes are private to you unless you attach them to your card.
        </p>
        {notes.length === 0 ? (
          <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
            No triage notes yet.
          </p>
        ) : (
          <ul
            className="mt-3 flex flex-col gap-3"
            data-testid="triage-note-list"
          >
            {notes.map((note) => {
              const attached = isAttached(note);
              return (
                <li
                  key={note.id}
                  data-testid="triage-note-item"
                  className="rounded-md border border-zinc-200 p-3 text-sm dark:border-zinc-800"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      <time dateTime={note.created_at}>
                        {formatDateTime(note.created_at)}
                      </time>
                      {note.responder_role ? ` · ${note.responder_role}` : ""}
                    </span>
                    <button
                      type="button"
                      data-testid="triage-note-attach-toggle"
                      aria-pressed={attached}
                      onClick={() => void setAttach(note.id, !attached)}
                      className="rounded-full border border-zinc-950 px-3 py-1 text-xs focus:ring-2 focus:ring-zinc-400 focus:outline-none dark:border-zinc-50"
                    >
                      {attached
                        ? "Remove from card"
                        : `Attach to card for ${ATTACH_HOURS}h`}
                    </button>
                  </div>
                  {note.interventions.length > 0 ? (
                    <p className="mt-2">{note.interventions.join(", ")}</p>
                  ) : null}
                  {note.free_text ? (
                    <p className="mt-1 whitespace-pre-wrap">{note.free_text}</p>
                  ) : null}
                  {attached ? (
                    <p className="mt-2 text-xs text-zinc-600 dark:text-zinc-400">
                      Visible to the next responder who scans your card until{" "}
                      {formatDateTime(note.attached_until as string)}.
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
