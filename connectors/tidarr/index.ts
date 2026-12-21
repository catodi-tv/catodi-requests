// The Tidarr connector (spec.md): CRP for albums, tracks and artists over Tidarr's HTTP API, written from
// Tidarr's public README and API notes and the CRP text. Tidarr has no MusicBrainz IDs, so the host's `resolve`
// turns the release-group subject into artist, title and year (Catodi Music asks MusicBrainz), and the album is
// found by name; Tidarr has no track or artist search, so the host's `link` gives the Tidal ID MusicBrainz links to
// a recording or an artist.
//   test      GET /api/queue/status
//   lookup    GET /api/lidarr?t=music&artist=&album=  (its Newznab indexer), then the queue and history
//   submit    POST /api/save { item }   (DELETE /api/remove first when a failed item has the same id);
//             an artist's new releases only: POST /api/sync/save { item } (Tidarr's watch list, synced by its cron)
//   status    GET /api/queue/list, then GET /api/history/list for items cleared from the queue; GET /api/sync/list
// The secret goes only into the X-Api-Key header: never a URL, a log line, an error or an answer.
import {
  type Connection,
  type Connector,
  CrpError,
  type Phase,
  type StatusResult,
  type Subject,
} from "@catodi/request";
import { readCapped } from "@catodi/request/http";
import { parseNewznab, QUALITIES, type Quality, qualityFor, recommend, type TidalAlbum } from "./newznab.ts";

export { MB_BASE, musicBrainz } from "./musicbrainz.ts";
export { norm, parseNewznab, qualityFor, recommend } from "./newznab.ts";

/** What a release group is called; null when MusicBrainz does not know it. Throws a CrpError when it cannot ask. */
export type Resolve = (
  releaseGroupMbid: string,
) => Promise<{ artist: string; title: string; year: number | null } | null>;

/**
 * The Tidal ID MusicBrainz links to a recording (`mbid:recording:…`) or an artist (`mbid:artist:…`), with its name;
 * null when there is no link. Throws a CrpError when it cannot ask.
 */
export type Link = (subject: Subject) => Promise<{ tidalId: string; name: string } | null>;

/** CRP §3: at most 10 MB read per answer, 20 s per call. */
const MAX_BYTES = 10 * 1024 * 1024;
const CALL_MS = 20_000;
/** Ours → tiddl's `quality` in `/api/save` (Tidarr's own quality names). */
const TO_TIDDL: Record<Quality, string> = { high: "normal", lossless: "high", hiRes: "max" };
const DEFAULT_QUALITY: Quality = "lossless";

type Entry = { id: string | number; status: string; errorStage?: string };

async function call(conn: Connection, method: string, path: string, body?: unknown): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(conn.url.replace(/\/+$/, "") + path, {
      method,
      headers: {
        ...(conn.secret ? { "x-api-key": conn.secret } : {}),
        accept: "application/json, application/xml",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(CALL_MS),
    });
  } catch {
    throw new CrpError("unreachable", `no answer from Tidarr (${method} ${path.split("?")[0]})`);
  }
  const where = `${method} ${path.split("?")[0]}`;
  if (res.status === 401 || res.status === 403) throw new CrpError("unauthorized", "Tidarr refused the API key");
  if (res.status >= 300 && res.status < 400)
    throw new CrpError("invalid", `Tidarr answered with a redirect (${where})`);
  if (res.status === 404) throw new CrpError("not-found", `not found at Tidarr (${where})`);
  if (res.status >= 500) throw new CrpError("unreachable", `Tidarr failed (${res.status}, ${where})`);
  if (res.status >= 400) throw new CrpError("invalid", `Tidarr refused the input (${res.status}, ${where})`);
  const size = Number(res.headers.get("content-length"));
  if (size > MAX_BYTES) throw new CrpError("internal", "the answer is over 10 MB");
  return res;
}

async function text(res: Response): Promise<string> {
  const t = await readCapped(res.body, MAX_BYTES);
  if (t === null) throw new CrpError("internal", "the answer is over 10 MB");
  return t;
}

async function json(res: Response): Promise<unknown> {
  try {
    return JSON.parse(await text(res));
  } catch (err) {
    if (err instanceof CrpError) throw err;
    throw new CrpError("invalid", "Tidarr answered something that is not JSON; is this Tidarr?");
  }
}

async function queue(conn: Connection): Promise<Entry[]> {
  const body = (await json(await call(conn, "GET", "/api/queue/list"))) as { queue?: Entry[] } | null;
  if (!Array.isArray(body?.queue)) throw new CrpError("invalid", "Tidarr's queue answer has no list");
  return body.queue;
}

async function watched(conn: Connection): Promise<string[]> {
  const list = await json(await call(conn, "GET", "/api/sync/list"));
  return Array.isArray(list) ? list.map((x) => String((x as { id?: unknown })?.id)) : [];
}

async function history(conn: Connection): Promise<string[]> {
  try {
    const ids = await json(await call(conn, "GET", "/api/history/list"));
    return Array.isArray(ids) ? ids.map(String) : [];
  } catch (err) {
    // Without ENABLE_HISTORY Tidarr has no history route.
    if (err instanceof CrpError && err.code === "not-found") return [];
    throw err;
  }
}

/** CRP §4: where a queue entry is; finished is `complete`, an error is `stalled` with the stage. */
export function phaseOf(entry: Entry): { phase: Phase; complete: boolean } {
  switch (entry.status) {
    case "finished":
      return { phase: { kind: "importing" }, complete: true };
    case "error":
      return {
        phase: {
          kind: "stalled",
          reason: entry.errorStage === "post_processing" ? "Tidarr failed after the download" : "the download failed",
        },
        complete: false,
      };
    case "download":
      return { phase: { kind: "downloading", pct: 0, etaS: null }, complete: false };
    case "queue_processing":
    case "processing":
      return { phase: { kind: "importing" }, complete: false };
    default: // queue_download and older names
      return { phase: { kind: "queued" }, complete: false };
  }
}

/** What a subject is at Tidarr: the Tidal item, its kind (Tidarr's `type`) and the name to show. */
type Item = { type: "album" | "track" | "artist"; id: string; title: string; artist: string };

/** externalRef: an album's Tidal ID as in v1; `track:<id>`, `artist:<id>`, `watch:<id>` (new releases only). */
const refOf = (i: Item, watch = false) => (watch ? `watch:${i.id}` : i.type === "album" ? i.id : `${i.type}:${i.id}`);
const parseRef = (ref: string) => {
  const m = /^(track|artist|watch):(.+)$/.exec(ref);
  return { watch: m?.[1] === "watch", id: m ? (m[2] as string) : ref };
};

export function createTidarr(resolve: Resolve, link?: Link): Connector {
  /** The Tidal item a subject means; not-found when MusicBrainz or Tidal does not know it. */
  async function find(conn: Connection, subjects: Subject[]): Promise<Item & { album?: TidalAlbum }> {
    const linked = link && subjects.find((s) => s.startsWith("mbid:recording:") || s.startsWith("mbid:artist:"));
    if (linked) {
      const hit = await link(linked);
      if (!hit || !/^\d{1,20}$/.test(hit.tidalId))
        throw new CrpError("not-found", "MusicBrainz links no Tidal item to this");
      const type = linked.startsWith("mbid:artist:") ? "artist" : "track";
      return { type, id: hit.tidalId, title: hit.name, artist: type === "artist" ? hit.name : "" };
    }
    const subject = subjects.find((s) => s.startsWith("mbid:release-group:"));
    if (!subject) throw new CrpError("invalid", "Tidarr needs an mbid subject it can use");
    const want = await resolve(subject.slice("mbid:release-group:".length));
    if (!want) throw new CrpError("not-found", "MusicBrainz does not know this release group");
    const q = new URLSearchParams({ t: "music", artist: want.artist, album: want.title });
    const album = recommend(want, parseNewznab(await text(await call(conn, "GET", `/api/lidarr?${q}`))));
    if (!album) throw new CrpError("not-found", "Tidal has no album with this artist and title");
    return { type: "album", id: album.sourceId, title: album.title, artist: album.artist, album };
  }

  return {
    describe: () => ({
      id: "tidarr",
      name: "Tidarr",
      version: "2",
      crp: 2,
      // Tracks and artists need the host's `link`; without it Tidarr serves albums only.
      kinds: link ? ["album", "track", "artist"] : ["album"],
      subjectSchemes: link ? ["mbid:release-group", "mbid:recording", "mbid:artist"] : ["mbid:release-group"],
      scopes: link ? ["releases"] : [],
      capabilities: {
        // A watch (new releases only) answers `waiting`, complete; not listed, since no download walks through it.
        phases: ["queued", "downloading", "importing", "stalled"],
        webhooks: false,
        // Tidarr cannot unmonitor: its only way back is removing the item, which withdraw never does.
        withdraw: false,
      },
    }),

    async test(conn) {
      const body = (await json(await call(conn, "GET", "/api/queue/status"))) as { isPaused?: unknown } | null;
      if (typeof body?.isPaused !== "boolean") throw new CrpError("invalid", "this does not answer like Tidarr");
      return { app: "Tidarr", version: "" };
    },

    // Tidarr has no profiles, folders or tags: the quality is the one choice, offered as the quality profile. Static:
    // the service's test reaches Tidarr through `test` already.
    options: async () => ({ qualityProfiles: QUALITIES.map((id) => ({ id, name: id })), rootFolders: [], tags: [] }),

    async lookup(conn, subjects) {
      const item = await find(conn, subjects);
      const [q, h, w] = await Promise.all([
        queue(conn),
        history(conn),
        item.type === "artist" ? watched(conn) : Promise.resolve([]),
      ]);
      const there = q.some((e) => String(e.id) === item.id && e.status !== "error") || h.includes(item.id);
      return { externalRef: there ? refOf(item) : w.includes(item.id) ? refOf(item, true) : null };
    },

    async submit(conn, input) {
      const item = await find(conn, input.subjects);
      const id = item.id;
      const url = `https://tidal.com/browse/${item.type}/${id}`;
      if (item.type === "artist" && input.scope.releases === "new") {
        // Only what comes out from now on: Tidarr's watch list, which its cron syncs (no download now).
        if (!(await watched(conn)).includes(id))
          await call(conn, "POST", "/api/sync/save", { item: { id, title: item.title, url, type: "artist" } });
        return { externalRef: refOf(item, true) };
      }
      const entry = (await queue(conn)).find((e) => String(e.id) === id);
      // One item per id at Tidarr: a running one is the same download, a failed one is removed and sent again. One it
      // downloaded before is downloaded again: the library lacks it, or it was asked for again (broken, better).
      if (entry && entry.status !== "error") return { externalRef: refOf(item) };
      if (entry) await call(conn, "DELETE", "/api/remove", { id });
      const want = QUALITIES.includes(input.options.qualityProfile as Quality)
        ? (input.options.qualityProfile as Quality)
        : DEFAULT_QUALITY;
      await call(conn, "POST", "/api/save", {
        item: {
          id,
          artist: item.artist,
          title: item.title,
          type: item.type,
          // Tracks and artists: Tidarr has no quality list for them; the wanted one, Tidal gives the best it has.
          quality: TO_TIDDL[item.album ? qualityFor(item.album, want) : want],
          status: "queue_download",
          url,
          loading: false,
          error: false,
        },
      });
      return { externalRef: refOf(item) };
    },

    async status(conn, input): Promise<StatusResult> {
      const { watch, id } = parseRef(input.externalRef);
      // A watch asks for nothing yet: complete while it is on the list (CRP §3), waiting for the next release.
      if (watch) {
        if ((await watched(conn)).includes(id)) return { phase: { kind: "waiting", releaseAt: null }, complete: true };
        throw new CrpError("gone", "Tidarr no longer watches this artist");
      }
      const entry = (await queue(conn)).find((e) => String(e.id) === id);
      if (entry) return { ...phaseOf(entry) };
      // Cleared from the queue ("remove finished"): done when the history knows it, else gone.
      if ((await history(conn)).includes(id)) return { phase: { kind: "importing" }, complete: true };
      throw new CrpError("gone", "Tidarr no longer knows this download");
    },
  };
}
