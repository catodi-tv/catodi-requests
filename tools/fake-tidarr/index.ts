// A fake Tidarr for tests and local runs: Catodi Music must never talk to the real one. It mirrors the parts of
// Tidarr's public API the connector uses (Tidarr's README and docs/API_DOCUMENTATION.md, cstaelen/tidarr):
//   auth        X-Api-Key header (or ?apikey=); a wrong key answers 403
//   GET    /api/lidarr?t=music&artist=&album=   Newznab RSS, every album four times (hires_lossless, lossless,
//               high, low), guid "<albumId>-<quality>", newznab:attr artist, album, year, tracks, type
//   GET    /api/lidarr?t=search&q=
//   POST   /api/save          { item: { id, url, type, quality, status: "queue_download", ... } } → 201
//   DELETE /api/remove        { id } → 204
//   GET    /api/queue/list    { total, offset, limit, queue: [{ id, type, title, artist, quality, status, url,
//               loading, error, errorStage? }] }, newest first
//   GET    /api/queue/status  { isPaused, batchCount, batchResumeAt }
//   GET    /api/history/list  ids of finished items (ENABLE_HISTORY=true)
//   GET    /api/sync/list     the watch list: [{ id, title, url, type }]
//   POST   /api/sync/save     { item: { id, title, url, type } } → 201   (artists: new releases, synced by cron)
//   DELETE /api/sync/remove   { id } → 204
// The album catalogue is made up, and so are the MusicBrainz release-group IDs next to it (tests resolve them with
// FAKE_RELEASE_GROUPS instead of asking MusicBrainz). Nothing here is a real credential.

export const FAKE_TIDARR_KEY = "fake-tidarr-key-0001";

export type FakeAlbum = {
  id: string;
  artist: string;
  title: string;
  releaseDate: string | null;
  numberOfTracks: number;
  explicit: boolean;
  type: "ALBUM" | "EP" | "SINGLE";
};

export type QueueStatus = "queue_download" | "download" | "queue_processing" | "processing" | "finished" | "error";
export type QueueItem = {
  id: string;
  type: string;
  title: string;
  artist: string;
  quality: string;
  status: QueueStatus;
  url: string;
  loading: boolean;
  error: boolean;
  errorStage?: "download" | "post_processing";
};

export const FAKE_ALBUMS: FakeAlbum[] = [
  {
    id: "100001",
    artist: "Ada Vale",
    title: "Northern Lights",
    releaseDate: "2021-03-05",
    numberOfTracks: 10,
    explicit: false,
    type: "ALBUM",
  },
  {
    id: "100002",
    artist: "Ada Vale",
    title: "Northern Lights (Deluxe Edition)",
    releaseDate: "2022-01-14",
    numberOfTracks: 14,
    explicit: false,
    type: "ALBUM",
  },
  {
    id: "100003",
    artist: "Bram Okafor",
    title: "Loud Rooms",
    releaseDate: "2019-09-20",
    numberOfTracks: 11,
    explicit: true,
    type: "ALBUM",
  },
  {
    id: "100004",
    artist: "Cleo Marsh",
    title: "Paper Boats",
    releaseDate: "2023-06-02",
    numberOfTracks: 5,
    explicit: false,
    type: "EP",
  },
];

/** Made-up recording and artist IDs and the Tidal items MusicBrainz would link to them (the host's `link`). */
export const FAKE_LINKS: Record<string, { tidalId: string; name: string }> = {
  "mbid:recording:b2b2b2b2-0000-4000-8000-000000000001": { tidalId: "200001", name: "Aurora Road" },
  "mbid:recording:b2b2b2b2-0000-4000-8000-000000000002": { tidalId: "200002", name: "Low Tide" },
  "mbid:artist:c3c3c3c3-0000-4000-8000-000000000001": { tidalId: "300001", name: "Ada Vale" },
  "mbid:artist:c3c3c3c3-0000-4000-8000-000000000003": { tidalId: "300003", name: "Bram Okafor" },
};

/** Made-up release-group IDs for the fake catalogue, as MusicBrainz would name them; the last one Tidal lacks. */
export const FAKE_RELEASE_GROUPS: Record<string, { artist: string; title: string; year: number | null }> = {
  "a1a1a1a1-0000-4000-8000-000000000001": { artist: "Ada Vale", title: "Northern Lights", year: 2021 },
  "a1a1a1a1-0000-4000-8000-000000000003": { artist: "Bram Okafor", title: "Loud Rooms", year: 2019 },
  "a1a1a1a1-0000-4000-8000-000000000004": { artist: "Cleo Marsh", title: "Paper Boats", year: 2023 },
  "a1a1a1a1-0000-4000-8000-000000000009": { artist: "Nobody Known", title: "Not On Tidal", year: 2020 },
};

const QUALITIES = [
  ["hires_lossless", "FLAC 24bit"],
  ["lossless", "FLAC"],
  ["high", "AAC-320"],
  ["low", "MP3-96"],
] as const;

const NEXT: Partial<Record<QueueStatus, QueueStatus>> = {
  queue_download: "download",
  download: "queue_processing",
  queue_processing: "processing",
  processing: "finished",
};

const xml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c] ?? c);
const words = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

function item(a: FakeAlbum, base: string, quality: string, name: string) {
  const year = a.releaseDate ? a.releaseDate.slice(0, 4) : "";
  const title = `${a.artist} - ${a.title}${year ? ` (${year})` : ""} ${a.explicit ? "[EXPLICIT]" : ""} ${name} [WEB]-Tidarr (${a.numberOfTracks} tracks)`;
  return `    <item>
      <title>${xml(title)}</title>
      <guid isPermaLink="false">${a.id}-${quality}</guid>
      <link>${base}/album/${a.id}</link>
      <enclosure url="${base}/api/lidarr/download/${a.id}/${quality}" length="1" type="application/x-nzb"/>
      <newznab:attr name="artist" value="${xml(a.artist)}"/>
      <newznab:attr name="album" value="${xml(a.title)}"/>
      <newznab:attr name="category" value="3040"/>
      ${year ? `<newznab:attr name="year" value="${year}"/>` : ""}
      <newznab:attr name="tracks" value="${a.numberOfTracks}"/>
      <newznab:attr name="type" value="${a.type}"/>
    </item>`;
}

export function createFakeTidarr(opts: { apiKey?: string; albums?: FakeAlbum[] } = {}) {
  const apiKey = opts.apiKey ?? FAKE_TIDARR_KEY;
  const albums = opts.albums ?? FAKE_ALBUMS;
  const queue: QueueItem[] = [];
  const history: string[] = [];
  const watch: { id: string; title: string; url: string; type: string }[] = [];
  /** Every call: method, path with query, and whether the right key came along. Never the key itself. */
  const calls: { method: string; url: string; authorised: boolean }[] = [];
  const state = { down: false, failAt: new Map<string, "download" | "post_processing">() };

  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const find = (id: string) => queue.find((q) => q.id === id);

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const key = req.headers.get("x-api-key") ?? url.searchParams.get("apikey");
    const authorised = key === apiKey;
    calls.push({ method: req.method, url: `${url.pathname}${url.search}`, authorised });
    if (!authorised) return json({ error: "Invalid API key" }, 403);
    const route = `${req.method} ${url.pathname}`;

    if (route === "GET /api/lidarr") {
      const p = url.searchParams;
      const q = p.get("q") ?? [p.get("artist"), p.get("album")].filter(Boolean).join(" ");
      const want = words(q);
      const hits = want.length
        ? albums.filter((a) => {
            const have = new Set(words(`${a.artist} ${a.title}`));
            return want.every((w) => have.has(w));
          })
        : [];
      const base = url.origin;
      const items = hits.flatMap((a) => QUALITIES.map(([q, n]) => item(a, base, q, n))).join("\n");
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:newznab="http://www.newzbin.com/DTD/2010/feeds/attributes/">
  <channel>
    <title>Tidarr</title>
    <newznab:response offset="0" total="${hits.length}"/>
${items}
  </channel>
</rss>`,
        { headers: { "content-type": "application/xml" } },
      );
    }
    if (route === "POST /api/save") {
      const body = (await req.json().catch(() => null)) as { item?: Partial<QueueItem> } | null;
      const it = body?.item;
      if (!it?.id || !it.url || !it.type) return json({ error: "Invalid item" }, 400);
      if (find(it.id)) return json({ error: "Item already in queue" }, 500);
      queue.push({
        id: it.id,
        type: it.type,
        title: it.title ?? "",
        artist: it.artist ?? "",
        quality: it.quality ?? "high",
        status: "queue_download",
        url: it.url,
        loading: false,
        error: false,
      });
      return new Response(null, { status: 201 });
    }
    if (route === "DELETE /api/remove") {
      const body = (await req.json().catch(() => null)) as { id?: string } | null;
      const i = queue.findIndex((q) => q.id === body?.id);
      if (i >= 0) queue.splice(i, 1);
      return new Response(null, { status: 204 });
    }
    if (route === "GET /api/queue/list") {
      const all = [...queue].reverse();
      return json({ total: all.length, offset: 0, limit: null, queue: all });
    }
    if (route === "GET /api/queue/status") return json({ isPaused: false, batchCount: 0, batchResumeAt: null });
    if (route === "GET /api/history/list") return json(history);
    if (route === "GET /api/sync/list") return json(watch);
    if (route === "POST /api/sync/save") {
      const body = (await req.json().catch(() => null)) as { item?: Partial<(typeof watch)[number]> } | null;
      const it = body?.item;
      if (!it?.id || !it.url || !it.type) return json({ error: "Invalid item" }, 400);
      if (!watch.some((w) => w.id === it.id))
        watch.push({ id: it.id, title: it.title ?? "", url: it.url, type: it.type });
      return new Response(null, { status: 201 });
    }
    if (route === "DELETE /api/sync/remove") {
      const body = (await req.json().catch(() => null)) as { id?: string } | null;
      const i = watch.findIndex((w) => w.id === body?.id);
      if (i >= 0) watch.splice(i, 1);
      return new Response(null, { status: 204 });
    }
    return json({ error: "Not found" }, 404);
  }

  return {
    handle,
    /** A `fetch` for tests that need no port: only this fake answers; `down` makes it fail like a closed port. */
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      if (state.down) throw new TypeError("fetch failed");
      return handle(new Request(input as string, init));
    }) as typeof fetch,
    queue,
    history,
    watch,
    calls,
    state,
    /** One step along queue_download → download → queue_processing → processing → finished (or `failAt`). */
    advance(id: string) {
      const q = find(id);
      if (!q) return;
      const stage = state.failAt.get(id);
      if (stage && q.status === (stage === "download" ? "download" : "processing")) {
        Object.assign(q, { status: "error", error: true, loading: false, errorStage: stage });
        return;
      }
      const next = NEXT[q.status];
      if (next) Object.assign(q, { status: next, loading: next !== "finished" });
      if (next === "finished") history.push(id);
    },
    /** Runs a job to its end. */
    finish(id: string) {
      for (let i = 0; i < 5; i++) this.advance(id);
    },
    /** Puts a queued item at a status directly (the conformance walk). */
    set(id: string, status: QueueStatus) {
      const q = find(id);
      if (!q) return;
      Object.assign(q, { status, loading: status !== "finished" && status !== "error", error: status === "error" });
      if (status === "error") q.errorStage = "download";
      if (status === "finished" && !history.includes(id)) history.push(id);
    },
    /** Tidarr's "remove finished": the item leaves the queue, its id stays in the history. */
    removeFinished() {
      for (let i = queue.length - 1; i >= 0; i--) if (queue[i]?.status === "finished") queue.splice(i, 1);
    },
    /** Gone for good: out of the queue and the history (someone cleared both). */
    forget(id: string) {
      const i = queue.findIndex((q) => q.id === id);
      if (i >= 0) queue.splice(i, 1);
      const h = history.indexOf(id);
      if (h >= 0) history.splice(h, 1);
      const w = watch.findIndex((x) => x.id === id);
      if (w >= 0) watch.splice(w, 1);
    },
  };
}

export type FakeTidarr = ReturnType<typeof createFakeTidarr>;
