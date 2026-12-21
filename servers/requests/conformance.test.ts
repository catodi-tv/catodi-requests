// The CRP conformance suite over HTTP (protocols/request spec §8): the request service in front of each backend
// fake, one backend per run, as the host reaches it.
import { createFakeArr, FAKE_ARR_KEY, type Stage } from "@catodi/fake-arr";
import {
  createFakeTidarr,
  FAKE_LINKS,
  FAKE_RELEASE_GROUPS,
  FAKE_TIDARR_KEY,
  type QueueStatus,
} from "@catodi/fake-tidarr";
import { radarr } from "@catodi/radarr";
import type { Connector, Hook } from "@catodi/request";
import { type Backend, conformance } from "@catodi/request/conformance";
import { serveCrp } from "@catodi/request/http";
import { sonarr } from "@catodi/sonarr";
import { createTidarr } from "@catodi/tidarr";
import { createService } from "./service.ts";

const TOKEN = "service-token-0000000000000000000000000001";
const STAGE = {
  queued: "queued",
  searching: "searching",
  downloading: "downloading",
  importing: "importing",
  waiting: "unreleased",
  "not-found": "notfound",
  stalled: "stalled",
  complete: "done",
} as const satisfies Record<string, Stage>;
/** The backend's own ref inside the service's (`radarr:42` → `42`). */
const own = (ref: string) => ref.slice(ref.indexOf(":") + 1);

/** The service on a free port in front of one backend; `close` stops both. */
function serve(name: string, connector: Connector, url: string, secret: string) {
  const service = createService(
    [
      {
        name,
        kinds: connector.describe().kinds,
        connector,
        conn: { url, secret },
        config: { tags: [], pathMap: [], extra: {} },
      },
    ],
    "test",
  );
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: serveCrp({ token: TOKEN, service }) });
  return { conn: { url: `http://127.0.0.1:${s.port}`, secret: TOKEN }, stop: () => s.stop(true) };
}

function arr(kind: "radarr" | "sonarr"): Omit<Backend, "subjects" | "unknown" | "scope" | "cases"> & { stop(): void } {
  const fake = createFakeArr({ kind });
  const backend = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: fake.handle });
  const svc = serve(kind, kind === "radarr" ? radarr : sonarr, `http://127.0.0.1:${backend.port}`, FAKE_ARR_KEY);
  const path = kind === "radarr" ? "/api/v3/movie" : "/api/v3/series";
  return {
    conn: svc.conn,
    key: FAKE_ARR_KEY,
    adds: () => fake.calls.filter((c) => c.method === "POST" && c.path === path).length,
    urls: () => fake.calls.map((c) => c.path + c.query),
    walk: Object.keys(STAGE) as (keyof typeof STAGE)[],
    step: (ref, to) => fake.stage(Number(own(ref)), STAGE[to]),
    remove: (ref) => fake.remove(Number(own(ref))),
    hook: (ref, event): Hook => ({
      body: fake.webhook(
        ({ imported: "import", renamed: "rename", deleted: "delete", other: "test" } as const)[event],
        Number(own(ref)),
      ),
    }),
    stop: () => {
      svc.stop();
      backend.stop(true);
    },
    close() {
      this.stop();
    },
  };
}

conformance({
  name: "radarr",
  start: () => ({
    ...arr("radarr"),
    subjects: ["tmdb:movie:900001", "imdb:tt9900001"],
    unknown: ["tmdb:movie:1"],
    scope: {},
  }),
});

conformance({
  name: "sonarr",
  start: () => ({
    ...arr("sonarr"),
    subjects: ["tmdb:tv:700001", "tvdb:series:800001", "imdb:tt8800001"],
    unknown: ["tvdb:series:1"],
    scope: { seasons: [1] },
    // single episodes of the other fake series.
    cases: [
      {
        subjects: ["tmdb:tv:700002", "tvdb:series:800002"],
        scope: {
          episodes: [
            { season: 1, episode: 2 },
            { season: 1, episode: 5 },
          ],
        },
      },
    ],
  }),
});

const TIDAL = {
  queued: "queue_download",
  downloading: "download",
  importing: "processing",
  stalled: "error",
  complete: "finished",
} as const satisfies Record<string, QueueStatus>;
/** Tidarr's own refs carry a kind prefix too (`album:…`): drop the service's and that one. */
const tidarrRef = (ref: string) => own(ref).replace(/^\w+:/, "");

conformance({
  name: "tidarr",
  start() {
    const fake = createFakeTidarr();
    const backend = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: fake.handle });
    const connector = createTidarr(
      async (mbid) => FAKE_RELEASE_GROUPS[mbid] ?? null,
      async (subject) => FAKE_LINKS[subject] ?? null,
    );
    const svc = serve("tidarr", connector, `http://127.0.0.1:${backend.port}`, FAKE_TIDARR_KEY);
    return {
      conn: svc.conn,
      key: FAKE_TIDARR_KEY,
      subjects: ["mbid:release-group:a1a1a1a1-0000-4000-8000-000000000001"],
      unknown: ["mbid:release-group:a1a1a1a1-0000-4000-8000-000000000009"],
      scope: {},
      // a track, an artist's albums, and another artist's new releases only.
      cases: [
        { subjects: ["mbid:recording:b2b2b2b2-0000-4000-8000-000000000001"], scope: {} },
        { subjects: ["mbid:artist:c3c3c3c3-0000-4000-8000-000000000001"], scope: { releases: "all" } },
        { subjects: ["mbid:artist:c3c3c3c3-0000-4000-8000-000000000003"], scope: { releases: "new" } },
      ],
      adds: () =>
        fake.calls.filter((c) => c.method === "POST" && (c.url === "/api/save" || c.url === "/api/sync/save")).length,
      urls: () => fake.calls.map((c) => c.url),
      walk: Object.keys(TIDAL) as (keyof typeof TIDAL)[],
      step: (ref, to) => fake.set(tidarrRef(ref), TIDAL[to as keyof typeof TIDAL]),
      remove: (ref) => fake.forget(tidarrRef(ref)),
      hook: () => ({ body: null }),
      close: () => {
        svc.stop();
        backend.stop(true);
      },
    };
  },
});
