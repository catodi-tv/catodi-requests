// The Radarr connector (spec.md): CRP v1 over Radarr's v3 API, written from the public Servarr docs only.
import { type Connector, CrpError, type Hook, type Signal, type Subject } from "@catodi/request";
import {
  arr,
  choices,
  connectHook,
  disconnectHook,
  idlePhase,
  isoOrNull,
  type Json,
  placement,
  queuePhase,
  searchRuns,
  testApp,
} from "./arr.ts";

const SEARCH = "MoviesSearch";

/** The movie at Radarr for the first subject it can use (tmdb, then imdb); not-found when its catalogue has none. */
async function find(conn: Parameters<Connector["test"]>[0], subjects: Subject[]) {
  const tmdb = subjects.find((s) => s.startsWith("tmdb:movie:"));
  const imdb = subjects.find((s) => s.startsWith("imdb:"));
  if (!tmdb && !imdb) throw new CrpError("invalid", "Radarr needs a tmdb:movie or imdb subject");
  const hit: Json = tmdb
    ? await arr(conn, `/api/v3/movie/lookup/tmdb?tmdbId=${tmdb.slice(11)}`, { orNull: true })
    : await arr(conn, `/api/v3/movie/lookup/imdb?imdbId=${imdb?.slice(5)}`, { orNull: true });
  if (!hit?.tmdbId) throw new CrpError("not-found", "Radarr does not know this movie");
  const [existing]: Json[] = (await arr(conn, `/api/v3/movie?tmdbId=${Number(hit.tmdbId)}`)) ?? [];
  return { hit, existing: existing?.id ? existing : null };
}

const pathOf = (file: Json, folder: unknown): string | null =>
  file?.path ?? (file?.relativePath && folder ? `${folder}/${file.relativePath}` : null);

/** Radarr's webhook payloads (Connect → Webhook) as signals; events Catodi does not use answer []. */
export function signals(hook: Hook): Signal[] {
  const b: Json = hook.body;
  const folder = b?.movie?.folderPath;
  switch (b?.eventType) {
    case "Download": {
      const path = pathOf(b.movieFile, folder);
      const deleted: string[] = ((b.deletedFiles as Json[]) ?? [])
        .map((f) => pathOf(f, folder))
        .filter((p): p is string => Boolean(p));
      if (!path) return deleted.map((p) => ({ type: "file.deleted", path: p }));
      return [
        {
          type: "file.imported",
          path,
          replaces: deleted[0] ?? null,
        },
        ...deleted.slice(1).map((p) => ({ type: "file.deleted" as const, path: p })),
      ];
    }
    case "Rename":
      return ((b.renamedMovieFiles as Json[]) ?? [])
        .filter((f) => f?.previousPath && f?.path)
        .map((f) => ({ type: "file.renamed", from: String(f.previousPath), to: String(f.path) }));
    case "MovieFileDelete": {
      const path = pathOf(b.movieFile, folder);
      return path ? [{ type: "file.deleted", path }] : [];
    }
    default:
      return [];
  }
}

export const radarr: Connector = {
  describe: () => ({
    id: "radarr",
    name: "Radarr",
    version: "1",
    crp: 2,
    kinds: ["movie"],
    subjectSchemes: ["tmdb:movie", "imdb"],
    scopes: [],
    capabilities: {
      phases: ["queued", "searching", "downloading", "importing", "waiting", "not-found", "stalled"],
      webhooks: true,
      withdraw: true,
    },
  }),
  // When Radarr may grab: once announced, in cinemas, or released (Radarr's own default, used when absent).
  extraOptions: [{ key: "minimumAvailability", values: ["announced", "inCinemas", "released"] }],

  test: (conn) => testApp(conn, "Radarr"),

  options: choices,

  async lookup(conn, subjects) {
    const { existing } = await find(conn, subjects);
    return { externalRef: existing ? String(existing.id) : null };
  },

  async submit(conn, { subjects, options, quality }) {
    const { hit, existing } = await find(conn, subjects);
    let movie = existing;
    // 4K for an entry Radarr has already (a request again for better quality): it moves to the 4K profile.
    const profile = quality === "4k" && existing ? Number(options.qualityProfile4k) : null;
    if (movie && (!movie.monitored || (profile && movie.qualityProfileId !== profile)))
      movie = await arr(conn, `/api/v3/movie/${movie.id}`, {
        method: "PUT",
        body: { ...movie, monitored: true, ...(profile ? { qualityProfileId: profile } : {}) },
      });
    if (!movie)
      movie = await arr(conn, "/api/v3/movie", {
        method: "POST",
        body: {
          ...hit,
          ...(await placement(conn, options, quality)),
          monitored: true,
          minimumAvailability: options.extra.minimumAvailability ?? "released",
          tags: options.tags.map(Number).filter(Number.isInteger),
          addOptions: { searchForMovie: false },
        },
      });
    if (!movie?.id) throw new CrpError("internal", "Radarr's answer has no movie id");
    // Always a search, also with a file: it may be broken or below what was asked (Radarr grabs only an upgrade).
    await arr(conn, "/api/v3/command", { method: "POST", body: { name: SEARCH, movieIds: [movie.id] } });
    return { externalRef: String(movie.id) };
  },

  async status(conn, { externalRef }) {
    const id = Number(externalRef);
    const movie: Json = Number.isSafeInteger(id) ? await arr(conn, `/api/v3/movie/${id}`, { orNull: true }) : null;
    if (!movie) throw new CrpError("gone", `Radarr no longer has movie ${externalRef}`);
    if (movie.hasFile) return { phase: { kind: "importing" }, complete: true };
    const queue: Json[] = (await arr(conn, `/api/v3/queue/details?movieId=${id}`)) ?? [];
    if (queue.length) return { phase: queuePhase(queue), complete: false };
    if (movie.isAvailable === false)
      return {
        phase: {
          kind: "waiting",
          releaseAt: isoOrNull(movie.digitalRelease ?? movie.physicalRelease ?? movie.inCinemas),
        },
        complete: false,
      };
    const running = await searchRuns(
      conn,
      (c) => (c.name ?? c.commandName) === SEARCH && (c.body?.movieIds ?? []).includes(id),
    );
    return {
      phase: await idlePhase(conn, running, `/api/v3/history/movie?movieId=${id}`),
      complete: false,
    };
  },

  // Unmonitors the movie: Radarr stops searching for it. Its file, if any, and the entry stay.
  async withdraw(conn, { externalRef }) {
    const id = Number(externalRef);
    const movie: Json = Number.isSafeInteger(id) ? await arr(conn, `/api/v3/movie/${id}`, { orNull: true }) : null;
    if (movie?.monitored)
      await arr(conn, `/api/v3/movie/${id}`, { method: "PUT", body: { ...movie, monitored: false } });
  },

  ingest: async (_conn, hook) => signals(hook),
  // The events signals() reads: imports and upgrades (Download), renames and file deletes.
  connectHook: (conn, url) =>
    connectHook(conn, url, {
      onGrab: false,
      onDownload: true,
      onUpgrade: true,
      onRename: true,
      onMovieFileDelete: true,
    }),
  disconnectHook: (conn) => disconnectHook(conn),
};
