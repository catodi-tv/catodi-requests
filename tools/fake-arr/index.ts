// A fake Radarr or Sonarr (v3 API) for tests and local runs: Catodi must never talk to the real arrs in tests.
// Written only from the public Servarr API docs (the OpenAPI files behind radarr.video/docs/api and
// sonarr.tv/docs/api, read 2026-11-24) and the arrs' public webhook docs. It covers what the connectors call:
//   auth   X-Api-Key header or ?apikey=; a wrong key answers 401
//   GET    /api/v3/system/status                 SystemResource (subset)
//   GET    /api/v3/qualityprofile, /rootfolder, /tag     what an add needs to pick
//   GET    /api/v3/movie/lookup?term=            term: free text, "tmdb:<id>" or "imdb:<id>"
//   GET    /api/v3/movie/lookup/tmdb?tmdbId=, /movie/lookup/imdb?imdbId=     one or 404
//   GET    /api/v3/series/lookup?term=           term: free text, "tvdb:<id>" or "imdb:<id>"
//   GET    /api/v3/movie[?tmdbId=] | /series[?tvdbId=] [/{id}]
//   POST   /api/v3/movie | /series               minimal add → 201; duplicate or bad field → 400 with
//                                                [{ propertyName, errorMessage }] like the arrs' validation errors
//   PUT    /api/v3/movie/{id} | /series/{id}     monitoring (and Sonarr's per-season monitoring)
//   GET    /api/v3/episode?seriesId=             Sonarr: every episode with monitored, hasFile, airDateUtc
//   PUT    /api/v3/episode/monitor               Sonarr: { episodeIds, monitored } (single episodes)
//   DELETE /api/v3/movie/{id} | /series/{id}
//   POST   /api/v3/command, GET /api/v3/command  searches (EpisodeSearch with episodeIds too); a search runs while
//                                                the item is at stage "searching"
//   GET    /api/v3/queue/details?movieId= | ?seriesId=      the item's download, from its stage
//   GET    /api/v3/history/movie?movieId= | /history/series?seriesId=
//   GET    /api/v3/notification, POST it, PUT/DELETE /api/v3/notification/{id}     Connect entries (webhooks), kept
//                                                as sent with an id; `notifications` lists them
// Tests move an added item through `stage(id, …)` and build the webhook bodies the arr would send with `webhook(…)`.
// In memory, made-up catalogue (it matches the titles of tools/fixtures). Nothing here is a real credential.

export type Kind = "radarr" | "sonarr";

export const FAKE_ARR_KEY = "fake-arr-key-0001";

type Image = { coverType: "poster" | "fanart"; remoteUrl: string };

export type CatalogueMovie = {
  tmdbId: number;
  imdbId: string;
  title: string;
  year: number;
  runtime: number;
  overview: string;
};
export type CatalogueSeries = {
  tvdbId: number;
  tmdbId: number;
  imdbId: string;
  title: string;
  year: number;
  /** Seasons, specials not counted. */
  seasons: number;
  overview: string;
};

export const MOVIES: CatalogueMovie[] = [
  { tmdbId: 900001, imdbId: "tt9900001", title: "Paper Lanterns", year: 2019, runtime: 104, overview: "Made up." },
  { tmdbId: 900002, imdbId: "tt9900002", title: "Glass Harbour", year: 2021, runtime: 118, overview: "Made up." },
  { tmdbId: 900003, imdbId: "tt9900003", title: "Quiet Orbit", year: 2023, runtime: 97, overview: "Made up." },
  { tmdbId: 900004, imdbId: "tt9900004", title: "Small Hours", year: 2020, runtime: 88, overview: "Made up." },
  { tmdbId: 900005, imdbId: "tt9900005", title: "Long Night", year: 2018, runtime: 131, overview: "Made up." },
];
export const SERIES: CatalogueSeries[] = [
  {
    tvdbId: 800001,
    tmdbId: 700001,
    imdbId: "tt8800001",
    title: "Harbour Lights",
    year: 2022,
    seasons: 2,
    overview: "Made up.",
  },
  { tvdbId: 800002, tmdbId: 700002, imdbId: "tt8800002", title: "Paper Trail", year: 2017, seasons: 1, overview: "" },
];
/** Episodes in every fake season. */
export const EPISODES = 8;
/** The fake Sonarr's episode ID: series, season and number in one (seasons and numbers below 100). */
export const episodeIdOf = (seriesId: number, season: number, episode: number) =>
  seriesId * 10_000 + season * 100 + episode;

const QUALITY_PROFILES = [
  { id: 1, name: "HD-1080p" },
  { id: 2, name: "Ultra-HD" },
];
const TAGS = [{ id: 1, label: "catodi" }];

/**
 * Where an added item is: `searching` (a search command runs), `queued`, `downloading` (40 %), `importing`,
 * `stalled` (a download warning), `failed` (the download failed and left the queue), `notfound` (searched, nothing
 * grabbed), `unreleased` (nothing out yet), `done` (the files are there).
 */
export type Stage =
  | "searching"
  | "queued"
  | "downloading"
  | "importing"
  | "stalled"
  | "failed"
  | "notfound"
  | "unreleased"
  | "done";

type Added = Record<string, unknown> & { id: number; tmdbId: number; path: string };
type Options = { kind: Kind; apiKey?: string; now?: () => Date; rootFolders?: string[] };

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
const images = (id: number): Image[] => [
  { coverType: "poster", remoteUrl: `https://images.example.invalid/${id}/poster.jpg` },
  { coverType: "fanart", remoteUrl: `https://images.example.invalid/${id}/fanart.jpg` },
];
const invalid = (propertyName: string, errorMessage: string) =>
  Response.json([{ propertyName, errorMessage }], { status: 400 });
const notFound = () => new Response("Not Found", { status: 404 });
const SIZE = 4_000_000_000;

export function createFakeArr({ kind, apiKey = FAKE_ARR_KEY, now = () => new Date(), rootFolders }: Options) {
  const movie = kind === "radarr";
  const noun = movie ? "movie" : "series";
  const folders = (rootFolders ?? [movie ? "/data/movies" : "/data/tv"]).map((path, i) => ({
    id: i + 1,
    path,
    accessible: true,
    freeSpace: 1_000_000_000_000,
    unmappedFolders: [],
  }));
  const added: Added[] = [];
  const notifications: ({ id: number } & Record<string, unknown>)[] = [];
  let nextNotification = 1;
  const stages = new Map<number, Stage>();
  const commands: { id: number; name: string; body: Record<string, unknown>; queued: string }[] = [];
  /** Every request: method, path, the query string and the body; tests check that no secret is in a URL. */
  const calls: { method: string; path: string; query: string; body?: unknown }[] = [];
  const startTime = now().toISOString();
  const later = (days: number) => new Date(now().getTime() + days * 86_400_000).toISOString();
  const earlier = (days: number) => later(-days);

  const stageOf = (id: number): Stage => stages.get(id) ?? "searching";
  const fileName = (a: Added, season?: number) =>
    season === undefined
      ? `${a.title} (${a.year}).mkv`
      : `Season ${season}/${a.title} - S${String(season).padStart(2, "0")}E01.mkv`;

  /** Sonarr's season list with statistics: an episode counts once its season is monitored and has aired. */
  const seasonMonitored = (a: Added | undefined, season: number) =>
    ((a?.seasons as { seasonNumber: number; monitored: boolean }[] | undefined) ?? []).some(
      (s) => s.seasonNumber === season && s.monitored,
    );
  /** An episode is monitored with its season, or on its own (`PUT /episode/monitor`). */
  const episodeMonitored = (a: Added | undefined, season: number, episode: number) =>
    !!a &&
    (seasonMonitored(a, season) ||
      ((a.episodes as number[] | undefined) ?? []).includes(episodeIdOf(a.id, season, episode)));
  const monitoredIn = (a: Added | undefined, season: number) =>
    Array.from({ length: EPISODES }, (_, i) => i + 1).filter((n) => episodeMonitored(a, season, n));

  const seasonsOf = (c: CatalogueSeries, a?: Added) => {
    const stage = a ? stageOf(a.id) : undefined;
    return Array.from({ length: c.seasons }, (_, i) => {
      const seasonNumber = i + 1;
      const aired = stage !== "unreleased";
      const watched = seasonMonitored(a, seasonNumber);
      const episodeCount = aired ? monitoredIn(a, seasonNumber).length : 0;
      return {
        seasonNumber,
        monitored: watched,
        statistics: {
          episodeFileCount: stage === "done" ? episodeCount : 0,
          episodeCount,
          totalEpisodeCount: EPISODES,
          previousAiring: aired ? earlier(30) : null,
          nextAiring: aired ? null : later(40),
          percentOfEpisodes: stage === "done" && episodeCount ? 100 : 0,
        },
      };
    });
  };

  const resource = (c: CatalogueMovie | CatalogueSeries): Record<string, unknown> => {
    const existing = added.find((a) => a.tmdbId === c.tmdbId);
    const base = {
      title: c.title,
      originalTitle: c.title,
      sortTitle: c.title.toLowerCase(),
      year: c.year,
      overview: c.overview,
      images: images(c.tmdbId),
      titleSlug: slug(`${c.title} ${c.year}`),
      folder: `${c.title} (${c.year})`,
      monitored: false,
      tmdbId: c.tmdbId,
      imdbId: c.imdbId,
    };
    if ("runtime" in c) {
      const stage = existing ? stageOf(existing.id) : undefined;
      const extra = {
        runtime: c.runtime,
        status: stage === "unreleased" ? "announced" : "released",
        hasFile: stage === "done",
        isAvailable: stage !== "unreleased",
        digitalRelease: stage === "unreleased" ? later(60) : earlier(400),
      };
      return {
        ...base,
        ...extra,
        ...(existing
          ? {
              id: existing.id,
              path: existing.path,
              monitored: existing.monitored,
              qualityProfileId: existing.qualityProfileId,
              rootFolderPath: existing.rootFolderPath,
              added: existing.added,
              tags: existing.tags,
              ...(stage === "done"
                ? { movieFile: { id: existing.id, path: `${existing.path}/${fileName(existing)}` } }
                : {}),
            }
          : {}),
      };
    }
    const seasons = seasonsOf(c, existing);
    const files = seasons.reduce((n, s) => n + s.statistics.episodeFileCount, 0);
    return {
      ...base,
      tvdbId: c.tvdbId,
      status: "continuing",
      seriesType: existing?.seriesType ?? "standard",
      seasons: existing ? seasons : seasons.map(({ seasonNumber }) => ({ seasonNumber, monitored: false })),
      ...(existing
        ? {
            id: existing.id,
            path: existing.path,
            monitored: existing.monitored,
            qualityProfileId: existing.qualityProfileId,
            rootFolderPath: existing.rootFolderPath,
            added: existing.added,
            tags: existing.tags,
            statistics: { episodeFileCount: files, seasonCount: c.seasons },
          }
        : {}),
    };
  };

  const entryOf = (a: Added) =>
    movie ? MOVIES.find((m) => m.tmdbId === a.tmdbId) : SERIES.find((s) => s.tmdbId === a.tmdbId);
  const current = (a: Added) => resource(entryOf(a) as CatalogueMovie | CatalogueSeries);

  function lookup(term: string): Record<string, unknown>[] {
    const t = term.trim().toLowerCase();
    const [prefix, value] = t.includes(":") ? t.split(":", 2) : ["", t];
    if (movie) {
      const hit =
        prefix === "tmdb"
          ? MOVIES.filter((m) => String(m.tmdbId) === value)
          : prefix === "imdb"
            ? MOVIES.filter((m) => m.imdbId === value)
            : MOVIES.filter((m) => m.title.toLowerCase().includes(t));
      return hit.map(resource);
    }
    const hit =
      prefix === "tvdb"
        ? SERIES.filter((s) => String(s.tvdbId) === value)
        : prefix === "imdb"
          ? SERIES.filter((s) => s.imdbId === value)
          : SERIES.filter((s) => s.title.toLowerCase().includes(t));
    return hit.map(resource);
  }

  function add(body: Record<string, unknown>): Response {
    const idField = movie ? "tmdbId" : "tvdbId";
    const key = Number(body[idField]);
    const entry = movie ? MOVIES.find((m) => m.tmdbId === key) : SERIES.find((s) => s.tvdbId === key);
    if (!entry) return invalid(idField, `Unknown ${idField}`);
    if (!QUALITY_PROFILES.some((q) => q.id === body.qualityProfileId))
      return invalid("qualityProfileId", "Quality profile does not exist");
    const root = folders.find((f) => f.path === body.rootFolderPath);
    if (!root) return invalid("rootFolderPath", "Root folder does not exist");
    if (added.some((a) => a.tmdbId === entry.tmdbId)) return invalid(idField, `This ${noun} has already been added`);
    const item: Added = {
      id: added.length + 1,
      tmdbId: entry.tmdbId,
      title: entry.title,
      year: entry.year,
      path: `${root.path}/${entry.title} (${entry.year})`,
      rootFolderPath: root.path,
      qualityProfileId: body.qualityProfileId,
      monitored: body.monitored ?? true,
      tags: body.tags ?? [],
      addOptions: body.addOptions ?? {},
      added: now().toISOString(),
      ...(movie
        ? { minimumAvailability: body.minimumAvailability ?? "released" }
        : { seriesType: body.seriesType ?? "standard", seasons: body.seasons ?? [] }),
    };
    added.push(item);
    return Response.json({ ...current(item), addOptions: item.addOptions }, { status: 201 });
  }

  function update(a: Added, body: Record<string, unknown>): Response {
    if (typeof body.monitored === "boolean") a.monitored = body.monitored;
    if (!movie && Array.isArray(body.seasons))
      a.seasons = (body.seasons as { seasonNumber: number; monitored: boolean }[]).map((s) => ({
        seasonNumber: s.seasonNumber,
        monitored: Boolean(s.monitored),
      }));
    return Response.json(current(a), { status: 202 });
  }

  /** Sonarr's episode list of an added series: an episode has its file once it is monitored and the item is done. */
  function episodesOf(a: Added): Record<string, unknown>[] {
    const c = entryOf(a) as CatalogueSeries;
    const stage = stageOf(a.id);
    return Array.from({ length: c.seasons }, (_, i) => i + 1).flatMap((season) =>
      Array.from({ length: EPISODES }, (_, j) => {
        const episode = j + 1;
        const monitored = episodeMonitored(a, season, episode);
        return {
          id: episodeIdOf(a.id, season, episode),
          seriesId: a.id,
          seasonNumber: season,
          episodeNumber: episode,
          title: `Episode ${episode}`,
          airDateUtc: stage === "unreleased" ? later(40 + episode) : earlier(400 - episode),
          monitored,
          hasFile: stage === "done" && monitored,
        };
      }),
    );
  }

  /** The item's download, as the queue shows it. Sonarr lists one record per episode; one (the first monitored
   * episode) is enough here. */
  function queue(a: Added): Record<string, unknown>[] {
    const stage = stageOf(a.id);
    if (!["queued", "downloading", "importing", "stalled"].includes(stage)) return [];
    const first = movie ? undefined : episodesOf(a).find((e) => e.monitored);
    const left = stage === "queued" ? SIZE : stage === "downloading" ? SIZE * 0.6 : 0;
    return [
      {
        id: a.id * 100,
        [movie ? "movieId" : "seriesId"]: a.id,
        ...(movie || !first ? {} : { seasonNumber: first.seasonNumber, episodeId: first.id }),
        title: `${a.title}.${a.year}.1080p.WEB`,
        size: SIZE,
        sizeleft: left,
        timeleft: stage === "downloading" ? "00:12:30" : null,
        estimatedCompletionTime: stage === "downloading" ? new Date(now().getTime() + 750_000).toISOString() : null,
        status: (
          { queued: "queued", downloading: "downloading", importing: "completed", stalled: "warning" } as Record<
            string,
            string
          >
        )[stage],
        trackedDownloadStatus: stage === "stalled" ? "warning" : "ok",
        trackedDownloadState: stage === "importing" ? "importPending" : "downloading",
        statusMessages:
          stage === "stalled"
            ? [{ title: `${a.title}.${a.year}.1080p.WEB`, messages: ["The download is stalled with no connections"] }]
            : [],
        errorMessage: null,
        protocol: "torrent",
        downloadClient: "fake",
      },
    ];
  }

  function history(a: Added): Record<string, unknown>[] {
    const stage = stageOf(a.id);
    const at = (d: number) => earlier(d / 1440);
    const ev = (eventType: string, minutesAgo: number) => ({
      id: a.id * 10 + minutesAgo,
      [movie ? "movieId" : "seriesId"]: a.id,
      eventType,
      date: at(minutesAgo),
      sourceTitle: `${a.title}.${a.year}.1080p.WEB`,
      data: {},
    });
    const out: Record<string, unknown>[] = [];
    if (["queued", "downloading", "importing", "stalled", "failed", "done"].includes(stage)) out.push(ev("grabbed", 9));
    if (stage === "failed") out.push(ev("downloadFailed", 2));
    if (stage === "done") out.push(ev("downloadFolderImported", 1));
    return out.reverse(); // newest first
  }

  /** A command's status follows the item it searches for: running while the item is at `searching`. */
  const commandView = (c: (typeof commands)[number]) => {
    const ids = movie
      ? ((c.body.movieIds as number[] | undefined) ?? [])
      : c.body.episodeIds
        ? (c.body.episodeIds as number[]).map((e) => Math.floor(e / 10_000))
        : [Number(c.body.seriesId)];
    const running = ids.some((id) => stageOf(id) === "searching");
    return {
      id: c.id,
      name: c.name,
      commandName: c.name,
      body: c.body,
      queued: c.queued,
      status: running ? "started" : "completed",
      trigger: "manual",
    };
  };

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const key = req.headers.get("x-api-key") ?? url.searchParams.get("apikey");
    if (key !== apiKey) return new Response("Unauthorized", { status: 401 });
    const path = url.pathname.replace(/\/+$/, "");
    const body = req.method === "POST" || req.method === "PUT" ? await req.json().catch(() => ({})) : undefined;
    calls.push({ method: req.method, path, query: url.search, ...(body === undefined ? {} : { body }) });
    const q = (name: string) => url.searchParams.get(name) ?? "";
    const note = path.match(/^\/api\/v3\/notification(?:\/(\d+))?$/);
    if (note) {
      const id = note[1] ? Number(note[1]) : null;
      if (id === null && req.method === "GET") return Response.json(notifications);
      if (id === null && req.method === "POST") {
        const n = { ...(body as object), id: nextNotification++ };
        notifications.push(n);
        return Response.json(n, { status: 201 });
      }
      const at = notifications.findIndex((n) => n.id === id);
      if (at < 0) return new Response("Not Found", { status: 404 });
      if (req.method === "PUT") {
        notifications[at] = { ...(body as object), id: id as number };
        return Response.json(notifications[at], { status: 202 });
      }
      if (req.method === "DELETE") {
        notifications.splice(at, 1);
        return new Response(null, { status: 200 });
      }
    }
    const one = path.match(new RegExp(`^/api/v3/${noun}/(\\d+)$`));
    const byId = one ? added.find((a) => a.id === Number(one[1])) : undefined;

    if (req.method === "GET") {
      if (path === "/api/v3/system/status")
        return Response.json({
          appName: movie ? "Radarr" : "Sonarr",
          instanceName: movie ? "Radarr" : "Sonarr",
          version: "5.0.0.0",
          buildTime: "2026-01-01T00:00:00Z",
          isDebug: false,
          isProduction: true,
          isAdmin: false,
          isUserInteractive: false,
          startupPath: "/app",
          appData: "/config",
          osName: "fake",
          isDocker: true,
          isLinux: true,
          urlBase: "",
          authentication: "external",
          startTime,
          runtimeName: "fake",
        });
      if (path === "/api/v3/qualityprofile") return Response.json(QUALITY_PROFILES);
      if (path === "/api/v3/rootfolder") return Response.json(folders);
      if (path === "/api/v3/tag") return Response.json(TAGS);
      if (path === `/api/v3/${noun}/lookup`) return Response.json(lookup(q("term")));
      if (movie && (path === "/api/v3/movie/lookup/tmdb" || path === "/api/v3/movie/lookup/imdb")) {
        const [hit] = lookup(path.endsWith("tmdb") ? `tmdb:${q("tmdbId")}` : `imdb:${q("imdbId")}`);
        return hit ? Response.json(hit) : notFound();
      }
      if (path === `/api/v3/${noun}`) {
        const filter = movie ? q("tmdbId") : q("tvdbId");
        const list = added.filter(
          (a) => !filter || String(movie ? a.tmdbId : (entryOf(a) as CatalogueSeries | undefined)?.tvdbId) === filter,
        );
        return Response.json(list.map(current));
      }
      if (one) return byId ? Response.json(current(byId)) : notFound();
      if (path === "/api/v3/command") return Response.json(commands.map(commandView));
      if (!movie && path === "/api/v3/episode") {
        const a = added.find((x) => x.id === Number(q("seriesId")));
        return Response.json(a ? episodesOf(a) : []);
      }
      if (path === "/api/v3/queue/details") {
        const id = Number(movie ? q("movieId") : q("seriesId"));
        return Response.json(added.filter((a) => !id || a.id === id).flatMap(queue));
      }
      if (path === `/api/v3/history/${noun}`) {
        const a = added.find((x) => x.id === Number(movie ? q("movieId") : q("seriesId")));
        return Response.json(a ? history(a) : []);
      }
    }
    if (req.method === "POST" && path === `/api/v3/${noun}`) return add(body as Record<string, unknown>);
    if (req.method === "POST" && path === "/api/v3/command") {
      const { name, ...rest } = body as { name?: string };
      if (!name) return invalid("name", "Unknown command");
      const c = { id: commands.length + 1, name, body: { ...rest, name }, queued: now().toISOString() };
      commands.push(c);
      return Response.json(commandView(c), { status: 201 });
    }
    if (req.method === "PUT" && one) return byId ? update(byId, body as Record<string, unknown>) : notFound();
    if (!movie && req.method === "PUT" && path === "/api/v3/episode/monitor") {
      const { episodeIds, monitored } = body as { episodeIds?: unknown; monitored?: unknown };
      if (!Array.isArray(episodeIds) || typeof monitored !== "boolean") return invalid("episodeIds", "Invalid input");
      const touched = new Set<Added>();
      for (const id of episodeIds.map(Number)) {
        const a = added.find((x) => x.id === Math.floor(id / 10_000));
        if (!a) continue;
        const set = new Set((a.episodes as number[] | undefined) ?? []);
        if (monitored) set.add(id);
        else set.delete(id);
        a.episodes = [...set];
        touched.add(a);
      }
      return Response.json(
        [...touched].flatMap((a) => episodesOf(a).filter((e) => episodeIds.includes(e.id))),
        { status: 202 },
      );
    }
    if (req.method === "DELETE" && one) {
      if (!byId) return notFound();
      added.splice(added.indexOf(byId), 1);
      return Response.json({});
    }
    return notFound();
  }

  const need = (id: number) => {
    const a = added.find((x) => x.id === id);
    if (!a) throw new Error(`fake ${kind}: no item ${id}`);
    return a;
  };

  /** The JSON body the arr's webhook would POST for an event on an added item (Servarr webhook payloads). */
  function webhook(event: "import" | "upgrade" | "rename" | "delete" | "test", id: number): Record<string, unknown> {
    if (event === "test") return { eventType: "Test", instanceName: movie ? "Radarr" : "Sonarr" };
    const a = need(id);
    const c = entryOf(a) as CatalogueMovie & CatalogueSeries;
    const file = (name: string) => ({ id: 1, relativePath: name, path: `${a.path}/${name}`, size: SIZE });
    const name = movie ? fileName(a) : fileName(a, 1);
    const old = name.replace(".mkv", ".avi");
    const subject = movie
      ? { movie: { id: a.id, title: a.title, year: a.year, folderPath: a.path, tmdbId: c.tmdbId, imdbId: c.imdbId } }
      : {
          series: { id: a.id, title: a.title, path: a.path, tvdbId: c.tvdbId, tmdbId: c.tmdbId, imdbId: c.imdbId },
          episodes: [{ id: episodeIdOf(a.id, 1, 1), seasonNumber: 1, episodeNumber: 1, title: "Pilot" }],
        };
    const fileKey = movie ? "movieFile" : "episodeFile";
    if (event === "import" || event === "upgrade")
      return {
        eventType: "Download",
        ...subject,
        [fileKey]: file(name),
        isUpgrade: event === "upgrade",
        downloadClient: "fake",
        ...(event === "upgrade" ? { deletedFiles: [file(old)] } : {}),
      };
    if (event === "rename")
      return {
        eventType: "Rename",
        ...subject,
        [movie ? "renamedMovieFiles" : "renamedEpisodeFiles"]: [
          { ...file(name), previousRelativePath: old, previousPath: `${a.path}/${old}` },
        ],
      };
    return { eventType: movie ? "MovieFileDelete" : "EpisodeFileDelete", ...subject, [fileKey]: file(name) };
  }

  return {
    handle,
    fetch: (input: string, init?: RequestInit) => handle(new Request(input, init)),
    added,
    calls,
    notifications,
    /** Moves an added item to a stage (it starts at `searching`). */
    stage: (id: number, stage: Stage) => void stages.set(need(id).id, stage),
    /** Removes an added item, as someone deleting it in the arr would. */
    remove: (id: number) => void added.splice(added.indexOf(need(id)), 1),
    webhook,
  };
}

export type FakeArr = ReturnType<typeof createFakeArr>;
