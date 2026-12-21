// MusicBrainz for the Tidarr connector inside the request service (servers/requests): `resolve` names a release
// group (artist, title, year), `link` gives the Tidal ID a recording or an artist links to. Written from MusicBrainz'
// public web service docs (JSON, `inc=artist-credits` / `url-rels`). One call a second at most (its rule), answers
// kept a day; a failed call throws a CrpError `unreachable` and is never kept.
import { CrpError } from "@catodi/request";
import { readCapped } from "@catodi/request/http";
import type { Link, Resolve } from "./index.ts";

export const MB_BASE = "https://musicbrainz.org/ws/2";
const GAP_MS = 1100;
const KEEP_MS = 24 * 3_600_000;
const CALL_MS = 15_000;
/** CRP §3: at most 10 MB read per answer, like the connector's own calls. */
const MAX_BYTES = 10 * 1024 * 1024;
const KEEP_MAX = 500;

type O = Record<string, unknown>;
const o = (v: unknown): O => (v && typeof v === "object" && !Array.isArray(v) ? (v as O) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const TIDAL = /^https?:\/\/(?:listen\.|www\.)?tidal\.com\/(?:browse\/)?(track|artist)\/(\d{1,20})(?:[/?#]|$)/;

/** "A & B" from an artist credit, with MusicBrainz' join phrases. */
const credit = (v: unknown) =>
  list(v)
    .map((c) => `${text(o(c).name) ?? text(o(o(c).artist).name) ?? ""}${String(o(c).joinphrase ?? "")}`)
    .join("")
    .trim();

export function musicBrainz(opts: { userAgent: string; fetch?: typeof fetch; base?: string; now?: () => number }): {
  resolve: Resolve;
  link: Link;
} {
  const now = opts.now ?? Date.now;
  const kept = new Map<string, { until: number; body: unknown }>();
  let line = Promise.resolve();
  let last = 0;

  /** GET as JSON, one at a time and a second apart; null for a 404. */
  async function get(path: string, inc: string): Promise<unknown> {
    const key = `${path}?${inc}`;
    const hit = kept.get(key);
    if (hit && now() < hit.until) return hit.body;
    const turn = line.then(async () => {
      const wait = last + GAP_MS - now();
      if (wait > 0) await Bun.sleep(wait);
      last = now();
    });
    line = turn.catch(() => {});
    await turn;
    let res: Response;
    try {
      res = await (opts.fetch ?? fetch)(`${opts.base ?? MB_BASE}/${path}?inc=${inc}&fmt=json`, {
        headers: { "user-agent": opts.userAgent, accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(CALL_MS),
      });
    } catch {
      throw new CrpError("unreachable", "MusicBrainz did not answer");
    }
    if (res.status === 404 || res.status === 400) return null;
    if (!res.ok) throw new CrpError("unreachable", `MusicBrainz failed (${res.status})`);
    const text = await readCapped(res.body, MAX_BYTES).catch(() => "");
    if (text === null) throw new CrpError("internal", "MusicBrainz's answer is over 10 MB");
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {}
    kept.set(key, { until: now() + KEEP_MS, body });
    if (kept.size > KEEP_MAX) kept.delete(kept.keys().next().value as string);
    return body;
  }

  return {
    async resolve(mbid) {
      const g = o(await get(`release-group/${mbid}`, "artist-credits"));
      const title = text(g.title);
      if (!title) return null;
      const year = Number(text(g["first-release-date"])?.slice(0, 4));
      return { artist: credit(g["artist-credit"]), title, year: Number.isInteger(year) && year > 0 ? year : null };
    },
    async link(subject) {
      const m = /^mbid:(recording|artist):([0-9a-f-]{36})$/.exec(subject);
      if (!m) return null;
      const kind = m[1] as "recording" | "artist";
      const e = o(await get(`${kind}/${m[2]}`, "url-rels"));
      const name = text(kind === "recording" ? e.title : e.name);
      const id = list(e.relations)
        .map((r) => TIDAL.exec(String(o(o(r).url).resource ?? "")))
        .find((x) => x?.[1] === (kind === "recording" ? "track" : "artist"))?.[2];
      return name && id ? { tidalId: id, name } : null;
    },
  };
}
