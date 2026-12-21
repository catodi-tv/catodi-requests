// The Sonarr connector (spec.md): CRP over Sonarr's v3 API, written from the public Servarr docs only.
import {
  type Connection,
  type Connector,
  CrpError,
  type Hook,
  type Scope,
  type Signal,
  type Subject,
} from "@catodi/request";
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

const SEARCHES = new Set(["SeriesSearch", "SeasonSearch", "EpisodeSearch"]);

/** The series at Sonarr for the first subject it can use (tvdb, then imdb); not-found when its catalogue has none. */
async function find(conn: Connection, subjects: Subject[]) {
  const tvdb = subjects.find((s) => s.startsWith("tvdb:series:"))?.slice(12);
  const imdb = subjects.find((s) => s.startsWith("imdb:"))?.slice(5);
  if (!tvdb && !imdb) throw new CrpError("invalid", "Sonarr needs a tvdb:series or imdb subject");
  const term = tvdb ? `tvdb:${tvdb}` : `imdb:${imdb}`;
  const hits: Json[] = (await arr(conn, `/api/v3/series/lookup?term=${encodeURIComponent(term)}`)) ?? [];
  const hit = hits.find((h) => h?.tvdbId > 0 && (tvdb ? String(h.tvdbId) === tvdb : h.imdbId === imdb));
  if (!hit) throw new CrpError("not-found", "Sonarr does not know this series");
  const [existing]: Json[] = (await arr(conn, `/api/v3/series?tvdbId=${Number(hit.tvdbId)}`)) ?? [];
  return { hit, existing: existing?.id ? existing : null };
}

type Season = { seasonNumber: number; monitored?: boolean; statistics?: Json };
const seasonsOf = (s: Json): Season[] => (Array.isArray(s?.seasons) ? s.seasons : []);

/** The scope's whole seasons; absent: every season but the specials, or none when single episodes are asked. */
const wanted = (s: Json, scope: Scope) =>
  new Set(
    scope.seasons ??
      (scope.episodes
        ? []
        : seasonsOf(s)
            .map((x) => x.seasonNumber)
            .filter((n) => n > 0)),
  );

type Ep = { id: number; seasonNumber: number; episodeNumber: number; monitored?: boolean; hasFile?: boolean } & Json;
const episodesOf = async (conn: Connection, seriesId: number): Promise<Ep[]> =>
  ((await arr(conn, `/api/v3/episode?seriesId=${seriesId}`)) ?? []).filter((e: Json) => Number.isInteger(e?.id));

/** The episodes of the scope's single episodes, as Sonarr lists them. */
const pick = (eps: Ep[], scope: Scope) =>
  eps.filter((e) => scope.episodes?.some((x) => x.season === e.seasonNumber && x.episode === e.episodeNumber));

/**
 * The scope's single episodes at Sonarr. Right after an add Sonarr fills the episode list in the background, so it
 * asks again a few times. ponytail: 5 tries a second apart; a longer wait would pass the host's 20 s per call.
 */
async function episodeIds(conn: Connection, seriesId: number, scope: Scope, waitMs = 1000): Promise<Ep[]> {
  for (let i = 0; ; i++) {
    const found = pick(await episodesOf(conn, seriesId), scope);
    if (found.length === scope.episodes?.length) return found;
    if (i >= 4) {
      const miss = scope.episodes?.find(
        (x) => !found.some((e) => e.seasonNumber === x.season && e.episodeNumber === x.episode),
      );
      throw new CrpError("invalid", `Sonarr does not list season ${miss?.season} episode ${miss?.episode}`);
    }
    await Bun.sleep(waitMs);
  }
}

const pathOf = (file: Json, folder: unknown): string | null =>
  file?.path ?? (file?.relativePath && folder ? `${folder}/${file.relativePath}` : null);

/** Sonarr's webhook payloads (Connect → Webhook) as signals; events Catodi does not use answer []. */
export function signals(hook: Hook): Signal[] {
  const b: Json = hook.body;
  const folder = b?.series?.path;
  switch (b?.eventType) {
    case "Download": {
      const path = pathOf(b.episodeFile, folder);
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
      return ((b.renamedEpisodeFiles as Json[]) ?? [])
        .filter((f) => f?.previousPath && f?.path)
        .map((f) => ({ type: "file.renamed", from: String(f.previousPath), to: String(f.path) }));
    case "EpisodeFileDelete": {
      const path = pathOf(b.episodeFile, folder);
      return path ? [{ type: "file.deleted", path }] : [];
    }
    default:
      return [];
  }
}

export const sonarr: Connector = {
  describe: () => ({
    id: "sonarr",
    name: "Sonarr",
    version: "1",
    crp: 2,
    kinds: ["series"],
    subjectSchemes: ["tvdb:series", "imdb"],
    scopes: ["seasons", "episodes"],
    capabilities: {
      phases: ["queued", "searching", "downloading", "importing", "waiting", "not-found", "stalled"],
      webhooks: true,
      withdraw: true,
    },
  }),
  // How Sonarr numbers episodes: by season (most shows, the default), by air date (daily shows) or absolute (anime).
  extraOptions: [{ key: "seriesType", values: ["standard", "daily", "anime"] }],

  test: (conn) => testApp(conn, "Sonarr"),

  options: choices,

  async lookup(conn, subjects) {
    const { existing } = await find(conn, subjects);
    return { externalRef: existing ? String(existing.id) : null };
  },

  // Idempotent (CRP §3): monitors the scope's seasons on top of what is monitored, never unmonitors, then searches.
  async submit(conn, { subjects, scope, options, quality }) {
    const { hit, existing } = await find(conn, subjects);
    const want = wanted(existing ?? hit, scope);
    const seasons = (s: Json) =>
      seasonsOf(s).map((x) => ({ ...x, monitored: Boolean(x.monitored) || want.has(x.seasonNumber) }));
    let series = existing;
    // 4K for a series Sonarr has already (a request again for better quality): it moves to the 4K profile.
    const profile = quality === "4k" && existing ? Number(options.qualityProfile4k) : null;
    if (
      series &&
      (!series.monitored ||
        (profile && series.qualityProfileId !== profile) ||
        seasonsOf(series).some((x) => want.has(x.seasonNumber) && !x.monitored))
    )
      series = await arr(conn, `/api/v3/series/${series.id}`, {
        method: "PUT",
        body: {
          ...series,
          monitored: true,
          seasons: seasons(series),
          ...(profile ? { qualityProfileId: profile } : {}),
        },
      });
    if (!series)
      series = await arr(conn, "/api/v3/series", {
        method: "POST",
        body: {
          ...hit,
          ...(await placement(conn, options, quality)),
          monitored: true,
          seasons: seasons(hit),
          seasonFolder: true,
          seriesType: options.extra.seriesType ?? "standard",
          tags: options.tags.map(Number).filter(Number.isInteger),
          addOptions: { searchForMissingEpisodes: false },
        },
      });
    if (!series?.id) throw new CrpError("internal", "Sonarr's answer has no series id");
    const commands: Json[] = scope.seasons
      ? scope.seasons.map((seasonNumber) => ({ name: "SeasonSearch", seriesId: series.id, seasonNumber }))
      : scope.episodes
        ? []
        : [{ name: "SeriesSearch", seriesId: series.id }];
    if (scope.episodes) {
      // Each asked episode monitored on its own (never unmonitored), then one search for them all.
      const eps = await episodeIds(conn, series.id, scope);
      const off = eps.filter((e) => !e.monitored).map((e) => e.id);
      if (off.length)
        await arr(conn, "/api/v3/episode/monitor", { method: "PUT", body: { episodeIds: off, monitored: true } });
      commands.push({ name: "EpisodeSearch", episodeIds: eps.map((e) => e.id) });
    }
    for (const body of commands) await arr(conn, "/api/v3/command", { method: "POST", body });
    return { externalRef: String(series.id) };
  },

  async status(conn, { externalRef, scope }) {
    const id = Number(externalRef);
    const series: Json = Number.isSafeInteger(id) ? await arr(conn, `/api/v3/series/${id}`, { orNull: true }) : null;
    if (!series) throw new CrpError("gone", `Sonarr no longer has series ${externalRef}`);
    const want = wanted(series, scope);
    const mine = seasonsOf(series).filter((s) => want.has(s.seasonNumber));
    // episodeCount: the monitored episodes that have aired (or have a file); every one of them on disk is complete.
    let aired = mine.reduce((n, s) => n + (Number(s.statistics?.episodeCount) || 0), 0);
    let done = mine.every(
      (s) => (Number(s.statistics?.episodeFileCount) || 0) >= (Number(s.statistics?.episodeCount) || 0),
    );
    // Single episodes are read from the episode list (aired: an air date in the past, or a file).
    const eps = scope.episodes ? pick(await episodesOf(conn, id), scope) : [];
    const now = Date.now();
    const out = eps.filter((e) => e.hasFile || Date.parse(e.airDateUtc) <= now);
    aired += out.length;
    done &&= out.every((e) => e.hasFile);
    if (aired > 0 && done) return { phase: { kind: "importing" }, complete: true };
    const epIds = new Set(eps.map((e) => e.id));
    const queue: Json[] = ((await arr(conn, `/api/v3/queue/details?seriesId=${id}`)) ?? []).filter((r: Json) => {
      const season = r.seasonNumber ?? r.episode?.seasonNumber;
      const episode = r.episodeId ?? r.episode?.id;
      return (season === undefined && episode === undefined) || want.has(season) || epIds.has(episode);
    });
    if (queue.length) return { phase: queuePhase(queue), complete: false };
    if (aired === 0) {
      const next = [...mine.map((s) => isoOrNull(s.statistics?.nextAiring)), ...eps.map((e) => isoOrNull(e.airDateUtc))]
        .filter((d): d is string => d !== null)
        .sort()[0];
      return {
        phase: { kind: "waiting", releaseAt: next ?? isoOrNull(series.nextAiring) },
        complete: false,
      };
    }
    const running = await searchRuns(
      conn,
      (c) =>
        SEARCHES.has(c.name ?? c.commandName) &&
        (Number(c.body?.seriesId) === id || (c.body?.episodeIds ?? []).some((e: unknown) => epIds.has(Number(e)))),
    );
    return {
      phase: await idlePhase(conn, running, `/api/v3/history/series?seriesId=${id}`),
      complete: false,
    };
  },

  // Unmonitors the scope's episodes, or its seasons (absent: every season); the series itself only once none of its
  // seasons stays monitored. Files and the entry stay.
  async withdraw(conn, { externalRef, scope }) {
    const id = Number(externalRef);
    const series: Json = Number.isSafeInteger(id) ? await arr(conn, `/api/v3/series/${id}`, { orNull: true }) : null;
    if (!series) return;
    if (scope.episodes) {
      const on = pick(await episodesOf(conn, id), scope).filter((e) => e.monitored);
      if (on.length)
        await arr(conn, "/api/v3/episode/monitor", {
          method: "PUT",
          body: { episodeIds: on.map((e) => e.id), monitored: false },
        });
      if (!scope.seasons) return;
    }
    const off = scope.seasons ? new Set(scope.seasons) : null;
    const seasons = seasonsOf(series).map((x) => (!off || off.has(x.seasonNumber) ? { ...x, monitored: false } : x));
    const monitored = seasons.some((x) => x.monitored);
    if (seasons.some((x, i) => x.monitored !== seasonsOf(series)[i]?.monitored) || series.monitored !== monitored)
      await arr(conn, `/api/v3/series/${id}`, { method: "PUT", body: { ...series, monitored, seasons } });
  },

  ingest: async (_conn, hook) => signals(hook),
  // The events signals() reads: imports and upgrades (Download), renames and file deletes.
  connectHook: (conn, url) =>
    connectHook(conn, url, {
      onGrab: false,
      onDownload: true,
      onUpgrade: true,
      onRename: true,
      onEpisodeFileDelete: true,
    }),
  disconnectHook: (conn) => disconnectHook(conn),
};
