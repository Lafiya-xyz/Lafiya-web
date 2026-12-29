"use client";

import { useEffect, useState } from "react";

import {
  CARD_TEXT_SIZE_LABELS,
  CARD_TEXT_SIZE_ROOT_FONT_PERCENT,
  CARD_TEXT_SIZE_STORAGE_KEY,
  CARD_TEXT_SIZES,
  DEFAULT_CARD_TEXT_SIZE,
  resolveCardTextSize,
  type CardTextSize,
} from "@/lib/clinical/card-text-size";

/**
 * Issue #1104: text-size control for the public card.
 *
 * Each step is a real link carrying `?text=<step>` so the control works with
 * JavaScript disabled (the server renders the matching root font-size). With
 * JavaScript on, the click is intercepted, the step is applied immediately and
 * persisted in localStorage — device-local, no identifiers — so the choice
 * survives offline reloads.
 */
export function TextSizeControl({
  initialSize = DEFAULT_CARD_TEXT_SIZE,
}: {
  initialSize?: CardTextSize;
}) {
  const [size, setSize] = useState<CardTextSize>(initialSize);

  useEffect(() => {
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(CARD_TEXT_SIZE_STORAGE_KEY);
    } catch {
      // Storage can be unavailable (private mode, disabled cookies); the
      // control still works for this page view.
    }
    if (stored === null) return;
    const resolved = resolveCardTextSize(stored);
    setSize(resolved);
    applyTextSize(resolved);
  }, []);

  function select(next: CardTextSize, event: React.MouseEvent) {
    event.preventDefault();
    setSize(next);
    applyTextSize(next);
    try {
      window.localStorage.setItem(CARD_TEXT_SIZE_STORAGE_KEY, next);
    } catch {
      // Persisting is best-effort; the in-memory choice still applies.
    }
  }

  return (
    <fieldset
      data-testid="card-text-size-control"
      className="rounded-lg border border-zinc-300 p-3 dark:border-zinc-700"
    >
      <legend className="px-1 text-sm font-medium text-zinc-700 dark:text-zinc-300">
        Text size
      </legend>
      <div className="mt-2 flex flex-wrap gap-2">
        {CARD_TEXT_SIZES.map((option) => (
          <a
            key={option}
            href={`?text=${option}`}
            aria-current={size === option ? "true" : undefined}
            onClick={(event) => select(option, event)}
            className={`inline-flex min-h-11 items-center justify-center rounded-full border px-4 text-sm font-medium ${
              size === option
                ? "border-zinc-950 bg-zinc-950 text-zinc-50 dark:border-zinc-50 dark:bg-zinc-50 dark:text-zinc-950"
                : "border-zinc-300 text-zinc-700 dark:border-zinc-700 dark:text-zinc-300"
            }`}
          >
            {CARD_TEXT_SIZE_LABELS[option]}
          </a>
        ))}
      </div>
      <p className="mt-2 text-xs text-zinc-600 dark:text-zinc-400">
        Changes how large the card text is. Your choice is saved on this device
        only.
      </p>
    </fieldset>
  );
}

function applyTextSize(size: CardTextSize) {
  const root = document.documentElement;
  root.style.fontSize = `${CARD_TEXT_SIZE_ROOT_FONT_PERCENT[size]}%`;
  root.setAttribute("data-card-text-size", size);
}
