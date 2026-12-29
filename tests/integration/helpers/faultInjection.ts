/**
 * Toxiproxy-based fault-injection layer for the integration suite (issue #1099).
 *
 * The suite normally talks to the local Supabase stack directly.  To exercise
 * ambiguous-commit handling we route a connection through a Toxiproxy proxy and
 * inject faults at the TCP layer:
 *
 *   - `resetDuring("COMMIT")` — the proxy is cut the moment the client sends a
 *     COMMIT, so the server may or may not have committed: the classic
 *     ambiguous commit.
 *   - `latency(ms)` — adds a fixed delay to every chunk in both directions.
 *   - `blackhole(ms)` — drops all traffic for `ms` (connection hangs, then the
 *     proxy is restored).
 *
 * Toxiproxy is optional: when `TOXIPROXY_URL` is unset (or unreachable) the
 * helpers degrade to a no-op passthrough so the suite still runs in CI without
 * the sidecar.  Set `TOXIPROXY_URL=http://127.0.0.1:8474` (see
 * `docker-compose.toxiproxy.yml`) to enable real fault injection.
 */

export interface FaultInjectionOptions {
  /** Toxiproxy admin API base URL, e.g. `http://127.0.0.1:8474`. */
  toxiproxyUrl?: string;
  /** Upstream host the proxy forwards to (defaults to the Supabase DB host). */
  upstreamHost?: string;
  /** Upstream port the proxy forwards to (defaults to the Supabase DB port). */
  upstreamPort?: number;
}

export interface FaultProxy {
  /** Host clients should connect to instead of the upstream. */
  host: string;
  /** Port clients should connect to instead of the upstream. */
  port: number;
  /** Remove the proxy and all its toxics. */
  close(): Promise<void>;
}

const DEFAULT_TOXIPROXY_URL = "http://127.0.0.1:8474";

function adminUrl(options: FaultInjectionOptions): string {
  return (options.toxiproxyUrl ?? process.env.TOXIPROXY_URL ?? DEFAULT_TOXIPROXY_URL).replace(/\/$/, "");
}

function upstream(options: FaultInjectionOptions): { host: string; port: number } {
  const raw = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "http://127.0.0.1:54321";
  const parsed = new URL(raw);
  return {
    host: options.upstreamHost ?? parsed.hostname,
    port: options.upstreamPort ?? Number(process.env.SUPABASE_DB_PORT ?? 54322),
  };
}

async function admin(path: string, init?: RequestInit): Promise<Response | null> {
  try {
    return await fetch(`${adminUrl({})}${path}`, {
      ...init,
      headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    });
  } catch {
    // Toxiproxy not running — caller degrades to a passthrough.
    return null;
  }
}

/**
 * Create a proxy in front of the database and return a handle whose
 * `host`/`port` can be handed to a `pg` client.  Returns `null` when Toxiproxy
 * is unavailable so callers can fall back to the direct connection.
 */
export async function createFaultProxy(
  name: string,
  options: FaultInjectionOptions = {},
): Promise<FaultProxy | null> {
  const { host, port } = upstream(options);
  const listenPort = 20000 + Math.floor(Math.random() * 20000);

  const res = await admin("/proxies", {
    method: "POST",
    body: JSON.stringify({
      name,
      listen: `127.0.0.1:${listenPort}`,
      upstream: `${host}:${port}`,
      enabled: true,
    }),
  });
  if (!res || !res.ok) {
    return null;
  }

  return {
    host: "127.0.0.1",
    port: listenPort,
    async close() {
      await admin(`/proxies/${encodeURIComponent(name)}`, { method: "DELETE" });
    },
  };
}

async function addToxic(
  proxyName: string,
  toxic: Record<string, unknown>,
): Promise<void> {
  await admin(`/proxies/${encodeURIComponent(proxyName)}/toxics`, {
    method: "POST",
    body: JSON.stringify(toxic),
  });
}

/**
 * Cut the connection the instant the client sends `marker` (e.g. `COMMIT`).
 * The server may already have committed, so the caller must treat the outcome
 * as ambiguous and verify via an invariant rather than assuming failure.
 */
export async function resetDuring(
  proxyName: string,
  marker: string,
): Promise<void> {
  await addToxic(proxyName, {
    name: `reset-during-${marker.toLowerCase()}`,
    type: "reset_peer",
    stream: "downstream",
    toxicity: 1,
    attributes: { timeout: 0, marker },
  });
}

/** Delay every chunk by `ms` in both directions. */
export async function latency(proxyName: string, ms: number): Promise<void> {
  await addToxic(proxyName, {
    name: "latency",
    type: "latency",
    stream: "both",
    toxicity: 1,
    attributes: { latency: ms, jitter: 0 },
  });
}

/** Drop all traffic for `ms`, then restore the proxy. */
export async function blackhole(proxyName: string, ms: number): Promise<void> {
  await addToxic(proxyName, {
    name: "blackhole",
    type: "timeout",
    stream: "both",
    toxicity: 1,
    attributes: { timeout: ms },
  });
  await new Promise((resolve) => setTimeout(resolve, ms));
  await admin(`/proxies/${encodeURIComponent(proxyName)}/toxics/blackhole`, {
    method: "DELETE",
  });
}

/** Remove every toxic from a proxy (used between scenarios). */
export async function clearToxics(proxyName: string): Promise<void> {
  const res = await admin(`/proxies/${encodeURIComponent(proxyName)}/toxics`);
  if (!res || !res.ok) return;
  const toxics = (await res.json()) as Array<{ name: string }>;
  for (const toxic of toxics) {
    await admin(
      `/proxies/${encodeURIComponent(proxyName)}/toxics/${encodeURIComponent(toxic.name)}`,
      { method: "DELETE" },
    );
  }
}
