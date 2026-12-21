// What Radarr and Sonarr share (the Servarr v3 API, from its public OpenAPI files): the HTTP call with CRP's rules
// and the queue, command and history reading behind a phase. Connectors may not import each other (architecture §2),
// so connectors/sonarr/arr.ts is a byte-for-byte copy of this file; sonarr's test fails when they differ.
import { type Connection, CrpError, type Phase } from "@catodi/request";
import { readCapped } from "@catodi/request/http";

// biome-ignore lint/suspicious/noExplicitAny: arr JSON is read field by field, defensively
export type Json = any;

/** CRP §3: at most 10 MB read per answer, 20 s per call. */
const MAX_BYTES = 10 * 1024 * 1024;
const CALL_MS = 20_000;

async function read(res: Response): Promise<string> {
  const text = await readCapped(res.body, MAX_BYTES);
  if (text === null) throw new CrpError("internal", "the answer is over 10 MB");
  return text;
}

/** The arr's validation errors ([{ errorMessage }] or { message }) as one admin-readable line. */
function why(text: string): string {
  try {
    const j: Json = JSON.parse(text);
    const list = Array.isArray(j) ? j.map((e: Json) => e?.errorMessage).filter(Boolean) : [j?.message ?? j?.title];
    if (list.length && list[0]) return list.join("; ").slice(0, 400);
  } catch {}
  return "the arr refused the input";
}

/**
 * One call to the arr: the key only in the X-Api-Key header, no redirects followed (the key must not leave for
 * another host). 404 answers null when `orNull`, else not-found. Every failure is a CrpError.
 */
export async function arr(
  conn: Connection,
  path: string,
  init: { method?: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown; orNull?: boolean } = {},
): Promise<Json> {
  const method = init.method ?? "GET";
  let res: Response;
  try {
    res = await fetch(conn.url.replace(/\/+$/, "") + path, {
      method,
      headers: {
        "x-api-key": conn.secret,
        accept: "application/json",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      redirect: "manual",
      signal: AbortSignal.timeout(CALL_MS),
    });
  } catch {
    throw new CrpError("unreachable", `no answer from the arr (${method} ${path.split("?")[0]})`);
  }
  const where = `${method} ${path.split("?")[0]}`;
  if (res.status === 401 || res.status === 403) throw new CrpError("unauthorized", "the arr refused the API key");
  if (res.status >= 300 && res.status < 400)
    throw new CrpError("invalid", `the arr answered with a redirect (${where}); check the URL and its base path`);
  if (res.status === 404) {
    await res.body?.cancel();
    if (init.orNull) return null;
    throw new CrpError("not-found", `not found at the arr (${where})`);
  }
  if (res.status >= 500) throw new CrpError("unreachable", `the arr failed (${res.status}, ${where})`);
  const text = await read(res);
  if (res.status >= 400) throw new CrpError("invalid", why(text));
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new CrpError("invalid", `not an arr's JSON answer (${where}); check the URL`);
  }
}

/** The one Connect entry Catodi owns in an arr (connectHook), found by this name. */
export const HOOK_NAME = "Catodi";

/**
 * Makes or updates the arr's "Catodi" webhook (Settings → Connect) to `url`, POST, with the events `on` turns on;
 * never a second one. Other Connect entries stay as they are.
 */
export async function connectHook(conn: Connection, url: string, on: Record<string, boolean>) {
  const all: Json[] = (await arr(conn, "/api/v3/notification")) ?? [];
  const mine = all.find((n) => n?.name === HOOK_NAME);
  const body = {
    ...(mine ?? {}),
    name: HOOK_NAME,
    implementation: "Webhook",
    configContract: "WebhookSettings",
    tags: mine?.tags ?? [],
    ...on,
    fields: [
      { name: "url", value: url },
      { name: "method", value: 1 },
    ],
  };
  if (mine?.id != null) await arr(conn, `/api/v3/notification/${mine.id}`, { method: "PUT", body });
  else await arr(conn, "/api/v3/notification", { method: "POST", body });
}

/** Removes the arr's "Catodi" webhook entries, and nothing else. */
export async function disconnectHook(conn: Connection) {
  const all: Json[] = (await arr(conn, "/api/v3/notification")) ?? [];
  for (const n of all.filter((x) => x?.name === HOOK_NAME && x?.id != null))
    await arr(conn, `/api/v3/notification/${n.id}`, { method: "DELETE", orNull: true });
}

/** `system/status` names the app; anything else at the URL is `invalid`. */
export async function testApp(conn: Connection, app: "Radarr" | "Sonarr") {
  const s = await arr(conn, "/api/v3/system/status");
  if (String(s?.appName).toLowerCase() !== app.toLowerCase())
    throw new CrpError("invalid", `the URL answers as ${s?.appName ?? "something else"}, not ${app}`);
  return { app: app, version: String(s.version ?? "").slice(0, 40) };
}

/** Quality profiles, root folders and tags, which both arrs have. */
export async function choices(conn: Connection) {
  const [profiles, roots, tags] = await Promise.all([
    arr(conn, "/api/v3/qualityprofile"),
    arr(conn, "/api/v3/rootfolder"),
    arr(conn, "/api/v3/tag"),
  ]);
  return {
    qualityProfiles: (profiles as Json[]).map((p) => ({ id: String(p.id), name: String(p.name) })),
    rootFolders: (roots as Json[]).map((r) => ({ path: String(r.path) })),
    tags: (tags as Json[]).map((t) => ({ id: String(t.id), name: String(t.label) })),
  };
}

/**
 * The admin's quality profile (the 4K one for a `4k` request) and root folder, or the arr's first ones when
 * the target leaves them open.
 */
export async function placement(
  conn: Connection,
  options: { qualityProfile: string | null; qualityProfile4k?: string | null; rootFolder: string | null },
  quality?: "4k",
) {
  const profile = (quality === "4k" && options.qualityProfile4k) || options.qualityProfile;
  const [profiles, roots] = await Promise.all([
    profile ? null : arr(conn, "/api/v3/qualityprofile"),
    options.rootFolder ? null : arr(conn, "/api/v3/rootfolder"),
  ]);
  const qualityProfileId = Number(profile ?? profiles?.[0]?.id);
  const rootFolderPath = options.rootFolder ?? roots?.[0]?.path;
  if (!Number.isInteger(qualityProfileId) || !rootFolderPath)
    throw new CrpError("invalid", "the arr has no quality profile or root folder to add to");
  return { qualityProfileId, rootFolderPath: String(rootFolderPath) };
}

/** `[d.]hh:mm:ss` (a .NET time span) in seconds, or null. */
export function spanSeconds(span: unknown): number | null {
  const m = typeof span === "string" ? span.match(/^(?:(\d+)\.)?(\d+):(\d{2}):(\d{2})/) : null;
  if (!m) return null;
  return Number(m[1] ?? 0) * 86_400 + Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

const BAD_STATE = new Set(["importBlocked", "failedPending", "failed"]);
const BAD_STATUS = new Set(["failed", "warning", "downloadClientUnavailable"]);

/** The phase of the queue records of one item (not empty): stalled, then downloading, importing, queued. */
export function queuePhase(records: Json[]): Phase {
  const bad = records.find(
    (r) =>
      r.trackedDownloadStatus === "warning" ||
      r.trackedDownloadStatus === "error" ||
      BAD_STATUS.has(r.status) ||
      BAD_STATE.has(r.trackedDownloadState),
  );
  if (bad) {
    const message =
      (bad.statusMessages as Json[] | undefined)?.flatMap((m) => m?.messages ?? [])[0] ??
      bad.errorMessage ??
      `download ${bad.trackedDownloadState === "importBlocked" ? "import blocked" : bad.status}`;
    return { kind: "stalled", reason: String(message).slice(0, 200) };
  }
  const downloading = records.filter((r) => r.status === "downloading");
  if (downloading.length) {
    const size = records.reduce((n, r) => n + (Number(r.size) || 0), 0);
    const left = records.reduce((n, r) => n + (Number(r.sizeleft) || 0), 0);
    const pct = size > 0 ? Math.min(100, Math.max(0, Math.round(((size - left) / size) * 1000) / 10)) : 0;
    const etas = downloading.map((r) => spanSeconds(r.timeleft)).filter((s): s is number => s !== null);
    return { kind: "downloading", pct, etaS: etas.length ? Math.max(...etas) : null };
  }
  if (records.some((r) => r.status === "completed" || ["importPending", "importing"].includes(r.trackedDownloadState)))
    return { kind: "importing" };
  return { kind: "queued" };
}

/** Whether one of the arr's commands that `mine` picks still runs (a search Catodi or the arr started). */
export async function searchRuns(conn: Connection, mine: (c: Json) => boolean): Promise<boolean> {
  const list: Json[] = (await arr(conn, "/api/v3/command")) ?? [];
  return list.some((c) => (c.status === "queued" || c.status === "started") && mine(c));
}

/** After the queue: a running search, a last download that failed, or searched and nothing found. */
export async function idlePhase(conn: Connection, running: boolean, historyPath: string): Promise<Phase> {
  if (running) return { kind: "searching" };
  const events: Json[] = (await arr(conn, historyPath)) ?? [];
  const last = [...events].sort((a, b) => Date.parse(b.date) - Date.parse(a.date))[0];
  if (last?.eventType === "downloadFailed") return { kind: "stalled", reason: "the last download failed" };
  return { kind: "not-found" };
}

/** An arr date as CRP's ISO datetime, or null. */
export const isoOrNull = (d: unknown) => {
  const t = typeof d === "string" ? Date.parse(d) : Number.NaN;
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};
