import { expect, test } from "bun:test";
import { createFakeArr, FAKE_ARR_KEY } from "./index.ts";

// biome-ignore lint/suspicious/noExplicitAny: the tests read arbitrary arr JSON
type Json = any;

const clock = () => new Date("2026-11-24T10:00:00Z");
const client = (kind: "radarr" | "sonarr") => {
  const fake = createFakeArr({ kind, now: clock });
  const call = (path: string, init?: RequestInit) =>
    fake.fetch(`http://arr${path}`, { ...init, headers: { "x-api-key": FAKE_ARR_KEY, ...init?.headers } });
  const get = async (path: string): Promise<Json> => (await call(path)).json();
  const post = (path: string, body: unknown) => call(path, { method: "POST", body: JSON.stringify(body) });
  return { fake, call, get, post };
};

test("refuses a missing or wrong key, accepts the header or the apikey query", async () => {
  const fake = createFakeArr({ kind: "radarr" });
  expect((await fake.fetch("http://arr/api/v3/system/status")).status).toBe(401);
  expect((await fake.fetch("http://arr/api/v3/system/status", { headers: { "x-api-key": "nope" } })).status).toBe(401);
  expect((await fake.fetch(`http://arr/api/v3/system/status?apikey=${FAKE_ARR_KEY}`)).status).toBe(200);
});

test("system/status names the app", async () => {
  for (const [kind, name] of [
    ["radarr", "Radarr"],
    ["sonarr", "Sonarr"],
  ] as const) {
    const status = await (await client(kind).call("/api/v3/system/status")).json();
    expect(status).toMatchObject({ appName: name, version: expect.any(String), urlBase: "" });
  }
});

test("movie/lookup by text, tmdb and imdb; lookup/tmdb answers one or 404", async () => {
  const { call, get } = client("radarr");
  const byText = await get("/api/v3/movie/lookup?term=paper");
  expect(byText).toHaveLength(1);
  expect(byText[0]).toMatchObject({ title: "Paper Lanterns", year: 2019, tmdbId: 900001, monitored: false });
  expect(byText[0].id).toBeUndefined();
  expect((await get("/api/v3/movie/lookup?term=tmdb:900002"))[0].title).toBe("Glass Harbour");
  expect((await get("/api/v3/movie/lookup?term=imdb:tt9900003"))[0].title).toBe("Quiet Orbit");
  expect(await get("/api/v3/movie/lookup?term=nothing")).toEqual([]);
  expect((await get("/api/v3/movie/lookup/tmdb?tmdbId=900004")).title).toBe("Small Hours");
  expect((await call("/api/v3/movie/lookup/tmdb?tmdbId=1")).status).toBe(404);
});

test("adds a movie once; the lookup then carries its id; bad fields answer 400", async () => {
  const { get, post, fake } = client("radarr");
  const body = { tmdbId: 900001, title: "Paper Lanterns", qualityProfileId: 1, rootFolderPath: "/data/movies" };
  const res = await post("/api/v3/movie", { ...body, monitored: true, addOptions: { searchForMovie: true } });
  expect(res.status).toBe(201);
  const movie: Json = await res.json();
  expect(movie).toMatchObject({
    id: 1,
    path: "/data/movies/Paper Lanterns (2019)",
    added: "2026-11-24T10:00:00.000Z",
    addOptions: { searchForMovie: true },
  });
  expect((await get("/api/v3/movie/lookup?term=tmdb:900001"))[0].id).toBe(1);
  expect((await get("/api/v3/movie/1")).title).toBe("Paper Lanterns");
  expect(await get("/api/v3/movie")).toHaveLength(1);

  const dup = await post("/api/v3/movie", body);
  expect(dup.status).toBe(400);
  expect(((await dup.json()) as Json)[0].errorMessage).toMatch(/already been added/);
  expect((await post("/api/v3/movie", { ...body, tmdbId: 900002, rootFolderPath: "/nope" })).status).toBe(400);
  expect((await post("/api/v3/movie", { ...body, tmdbId: 900002, qualityProfileId: 9 })).status).toBe(400);
  expect((await post("/api/v3/movie", { ...body, tmdbId: 5 })).status).toBe(400);
  expect(fake.added).toHaveLength(1);
  expect(fake.calls.filter((c) => c.method === "POST")).toHaveLength(5);
});

test("sonarr: series/lookup by text and tvdb, add, rootfolder and qualityprofile", async () => {
  const { call, get, post } = client("sonarr");
  const [hit] = await get("/api/v3/series/lookup?term=tvdb:800001");
  expect(hit).toMatchObject({
    title: "Harbour Lights",
    tvdbId: 800001,
    seasons: [{ seasonNumber: 1 }, { seasonNumber: 2 }],
  });
  expect(await get("/api/v3/series/lookup?term=paper")).toHaveLength(1);
  const [root] = await get("/api/v3/rootfolder");
  const [profile] = await get("/api/v3/qualityprofile");
  const res = await post("/api/v3/series", {
    tvdbId: 800001,
    title: "Harbour Lights",
    qualityProfileId: profile.id,
    rootFolderPath: root.path,
    addOptions: { searchForMissingEpisodes: true },
  });
  expect(res.status).toBe(201);
  expect(await res.json()).toMatchObject({ id: 1, path: "/data/tv/Harbour Lights (2022)" });
  expect((await call("/api/v3/movie/lookup?term=x")).status).toBe(404);
});

test("stages drive the command, queue and history; PUT monitors seasons; DELETE removes", async () => {
  const { call, get, post, fake } = client("sonarr");
  await post("/api/v3/series", { tvdbId: 800002, qualityProfileId: 1, rootFolderPath: "/data/tv" });
  await post("/api/v3/command", { name: "SeriesSearch", seriesId: 1 });
  expect((await get("/api/v3/command"))[0].status).toBe("started");
  fake.stage(1, "downloading");
  expect((await get("/api/v3/command"))[0].status).toBe("completed");
  const [rec] = await get("/api/v3/queue/details?seriesId=1");
  expect(rec).toMatchObject({ seriesId: 1, status: "downloading", sizeleft: 2_400_000_000, timeleft: "00:12:30" });
  fake.stage(1, "failed");
  expect(await get("/api/v3/queue/details?seriesId=1")).toEqual([]);
  expect((await get("/api/v3/history/series?seriesId=1")).map((e: Json) => e.eventType)).toEqual([
    "downloadFailed",
    "grabbed",
  ]);
  const put = await call("/api/v3/series/1", {
    method: "PUT",
    body: JSON.stringify({ seasons: [{ seasonNumber: 1, monitored: true }] }),
  });
  expect(((await put.json()) as Json).seasons[0]).toMatchObject({ monitored: true, statistics: { episodeCount: 8 } });
  fake.stage(1, "done");
  expect((await get("/api/v3/series/1")).statistics.episodeFileCount).toBe(8);
  expect((await call("/api/v3/series/1", { method: "DELETE" })).status).toBe(200);
  expect((await call("/api/v3/series/1")).status).toBe(404);
  expect(() => fake.stage(1, "done")).toThrow();
});

test("episodes: listed per series, monitored one by one, counted in the season, EpisodeSearch runs", async () => {
  const { call, get, post, fake } = client("sonarr");
  await post("/api/v3/series", { tvdbId: 800001, qualityProfileId: 1, rootFolderPath: "/data/tv" });
  const eps = await get("/api/v3/episode?seriesId=1");
  expect(eps).toHaveLength(16);
  expect(eps[2]).toMatchObject({ id: 10_103, seasonNumber: 1, episodeNumber: 3, monitored: false, hasFile: false });
  const put = await call("/api/v3/episode/monitor", {
    method: "PUT",
    body: JSON.stringify({ episodeIds: [10_103], monitored: true }),
  });
  expect(((await put.json()) as Json[]).map((e) => [e.id, e.monitored])).toEqual([[10_103, true]]);
  expect((await get("/api/v3/series/1")).seasons[0].statistics.episodeCount).toBe(1);
  await post("/api/v3/command", { name: "EpisodeSearch", episodeIds: [10_103] });
  expect((await get("/api/v3/command"))[0].status).toBe("started");
  fake.stage(1, "queued");
  expect((await get("/api/v3/queue/details?seriesId=1"))[0]).toMatchObject({ episodeId: 10_103, seasonNumber: 1 });
  fake.stage(1, "done");
  const after = await get("/api/v3/episode?seriesId=1");
  expect(after.filter((e: Json) => e.hasFile).map((e: Json) => e.id)).toEqual([10_103]);
});
