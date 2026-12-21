import { expect, test } from "bun:test";
import { createFakeArr, FAKE_ARR_KEY } from "@catodi/fake-arr";
import { signals, sonarr } from "./index.ts";

const OPTIONS = { qualityProfile: null, rootFolder: null, tags: [], extra: {} };

test("arr.ts is the same file in both connectors", async () => {
  const mine = await Bun.file(new URL("./arr.ts", import.meta.url)).text();
  const radarr = await Bun.file(new URL("../radarr/arr.ts", import.meta.url)).text();
  expect(mine).toBe(radarr);
});

function start() {
  const fake = createFakeArr({ kind: "sonarr" });
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: fake.handle });
  return { fake, conn: { url: `http://127.0.0.1:${s.port}`, secret: FAKE_ARR_KEY }, stop: () => s.stop(true) };
}

test("submit monitors the scope's seasons on top, never unmonitors, and searches those seasons", async () => {
  const { fake, conn, stop } = start();
  const input = (seasons?: number[]) => ({
    subjects: ["tmdb:tv:700001", "tvdb:series:800001"],
    scope: seasons ? { seasons } : {},
    options: { ...OPTIONS, extra: { seriesType: "anime" } },
  });
  const { externalRef } = await sonarr.submit(conn, input([2]));
  const add = fake.calls.find((c) => c.method === "POST" && c.path === "/api/v3/series")?.body;
  expect(add).toMatchObject({
    seriesType: "anime",
    seasons: [
      { seasonNumber: 1, monitored: false },
      { seasonNumber: 2, monitored: true },
    ],
    addOptions: { searchForMissingEpisodes: false },
  });
  expect(fake.calls.filter((c) => c.path === "/api/v3/command").map((c) => c.body)).toEqual([
    { name: "SeasonSearch", seriesId: 1, seasonNumber: 2 },
  ]);
  expect(await sonarr.submit(conn, input([1]))).toEqual({ externalRef });
  expect(await sonarr.lookup(conn, ["imdb:tt8800001"])).toEqual({ externalRef });
  const series = fake.added[0] as unknown as { seasons: { monitored: boolean }[] };
  expect(series.seasons.map((x) => x.monitored)).toEqual([true, true]);
  await sonarr.submit(conn, input());
  expect(fake.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
  expect(fake.calls.at(-1)?.body).toEqual({ name: "SeriesSearch", seriesId: 1 });
  stop();
});

test("status: an unaired scope waits for its next airing; a finished scope is complete", async () => {
  const { fake, conn, stop } = start();
  const { externalRef } = await sonarr.submit(conn, {
    subjects: ["tvdb:series:800002"],
    scope: {},
    options: OPTIONS,
  });
  fake.stage(Number(externalRef), "unreleased");
  const s = await sonarr.status(conn, { externalRef, scope: {} });
  expect(s.phase.kind).toBe("waiting");
  expect(s.phase.kind === "waiting" && s.phase.releaseAt).toBeTruthy();
  fake.stage(Number(externalRef), "done");
  expect((await sonarr.status(conn, { externalRef, scope: { seasons: [1] } })).complete).toBe(true);
  stop();
});

test("webhooks: an episode import carries the series' subjects; delete and rename", () => {
  const { fake, stop } = start();
  fake.added.push({
    id: 1,
    tmdbId: 700001,
    title: "Harbour Lights",
    year: 2022,
    path: "/data/tv/Harbour Lights (2022)",
  });
  const [imported] = signals({ body: fake.webhook("import", 1) });
  expect(imported).toEqual({
    type: "file.imported",
    path: "/data/tv/Harbour Lights (2022)/Season 1/Harbour Lights - S01E01.mkv",
    replaces: null,
  });
  expect(signals({ body: fake.webhook("delete", 1) })).toEqual([
    { type: "file.deleted", path: "/data/tv/Harbour Lights (2022)/Season 1/Harbour Lights - S01E01.mkv" },
  ]);
  expect(signals({ body: fake.webhook("rename", 1) })[0]?.type).toBe("file.renamed");
  stop();
});

test("single episodes: only those monitored, one EpisodeSearch, complete once they have files", async () => {
  const { fake, conn, stop } = start();
  const scope = {
    episodes: [
      { season: 1, episode: 3 },
      { season: 2, episode: 1 },
    ],
  };
  const input = { subjects: ["tvdb:series:800001"], scope, options: OPTIONS };
  const { externalRef } = await sonarr.submit(conn, input);
  const add = fake.calls.find((c) => c.method === "POST" && c.path === "/api/v3/series")?.body as {
    seasons: { monitored: boolean }[];
  };
  expect(add.seasons.every((s) => !s.monitored)).toBe(true);
  const ids = [10_103, 10_201];
  expect(fake.calls.find((c) => c.path === "/api/v3/episode/monitor")?.body).toEqual({
    episodeIds: ids,
    monitored: true,
  });
  expect(fake.calls.filter((c) => c.path === "/api/v3/command").map((c) => c.body)).toEqual([
    { name: "EpisodeSearch", episodeIds: ids },
  ]);
  // Again: nothing to monitor, the same series, one more search.
  expect(await sonarr.submit(conn, input)).toEqual({ externalRef });
  expect(fake.calls.filter((c) => c.path === "/api/v3/episode/monitor")).toHaveLength(1);
  expect((await sonarr.status(conn, { externalRef, scope })).phase.kind).toBe("searching");
  fake.stage(1, "downloading");
  expect((await sonarr.status(conn, { externalRef, scope })).phase.kind).toBe("downloading");
  fake.stage(1, "unreleased");
  expect((await sonarr.status(conn, { externalRef, scope })).phase.kind).toBe("waiting");
  fake.stage(1, "done");
  expect(await sonarr.status(conn, { externalRef, scope })).toMatchObject({ complete: true });
  stop();
});

test("an episode Sonarr does not list is invalid", async () => {
  const { conn, stop } = start();
  const scope = { episodes: [{ season: 1, episode: 99 }] };
  const err = await sonarr.submit(conn, { subjects: ["tvdb:series:800002"], scope, options: OPTIONS }).catch((e) => e);
  expect(err).toMatchObject({ code: "invalid" });
  stop();
}, 15_000);

test("a 4K request adds with the 4K profile; an existing series moves to it (a request again), HD keeps the profile", async () => {
  const { fake, conn, stop } = start();
  const options = { ...OPTIONS, qualityProfile: "1", qualityProfile4k: "2" };
  const input = (seasons: number[]) => ({
    subjects: ["tmdb:tv:700001", "tvdb:series:800001"],
    scope: { seasons },
    options,
    quality: "4k" as const,
  });
  await sonarr.submit(conn, input([1]));
  expect(fake.calls.find((c) => c.method === "POST" && c.path === "/api/v3/series")?.body).toMatchObject({
    qualityProfileId: 2,
  });
  // An HD request for more seasons: monitored by a PUT that keeps the entry's profile.
  await sonarr.submit(conn, { ...input([2]), options, quality: undefined });
  const puts = () => fake.calls.filter((c) => c.method === "PUT" && c.path.startsWith("/api/v3/series/"));
  expect(puts()[0]?.body).toMatchObject({ qualityProfileId: 2 });
  // 4K for the series it has (asked again for better quality): the entry moves to that 4K profile.
  await sonarr.submit(conn, { ...input([1]), options: { ...options, qualityProfile4k: "9" } });
  expect(puts()[1]?.body).toMatchObject({ qualityProfileId: 9, monitored: true });
  expect(fake.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
  expect(fake.calls.filter((c) => c.method === "POST" && c.path === "/api/v3/series")).toHaveLength(1);
  stop();
});

test("connectHook: one Catodi webhook made, then updated in place; disconnect removes only it", async () => {
  const { fake, conn, stop } = start();
  // Someone's own Connect entry stays untouched throughout.
  await fetch(`${conn.url}/api/v3/notification`, {
    method: "POST",
    headers: { "x-api-key": FAKE_ARR_KEY, "content-type": "application/json" },
    body: JSON.stringify({ name: "Discord", implementation: "Discord" }),
  });
  const url = (s: string) => `http://catodi.lan:7787/api/v1/request-targets/tg_1/hooks/${s}`;
  await sonarr.connectHook?.(conn, url("aaaaaaaaaaaaaaaaaaaaaaaa"));
  await sonarr.connectHook?.(conn, url("bbbbbbbbbbbbbbbbbbbbbbbb"));
  const ours = fake.notifications.filter((n) => n.name === "Catodi");
  expect(ours).toHaveLength(1);
  expect(ours[0]).toMatchObject({
    implementation: "Webhook",
    onDownload: true,
    onUpgrade: true,
    onRename: true,
    onEpisodeFileDelete: true,
    fields: [
      { name: "url", value: url("bbbbbbbbbbbbbbbbbbbbbbbb") },
      { name: "method", value: 1 },
    ],
  });
  // The key travels only in the header: never in a path, a query or the webhook it sets up.
  expect(fake.calls.some((c) => `${c.path}${c.query}${JSON.stringify(c.body ?? "")}`.includes(FAKE_ARR_KEY))).toBe(
    false,
  );
  await sonarr.disconnectHook?.(conn);
  expect(fake.notifications.map((n) => n.name)).toEqual(["Discord"]);
  stop();
});

test("withdraw unmonitors the scope's seasons, the series only once none stays; never deletes", async () => {
  const { fake, conn, stop } = start();
  const input = { subjects: ["tvdb:series:800001"], scope: {}, options: OPTIONS };
  const { externalRef } = await sonarr.submit(conn, input);
  fake.calls.length = 0;
  type Put = { monitored: boolean; seasons: { seasonNumber: number; monitored: boolean }[] };
  const puts = () => fake.calls.filter((c) => c.method === "PUT").map((c) => c.body as Put);
  await sonarr.withdraw?.(conn, { externalRef, scope: { seasons: [1] } });
  expect(puts().map((b) => [b.monitored, b.seasons.map((x) => x.monitored)])).toEqual([[true, [false, true]]]);
  await sonarr.withdraw?.(conn, { externalRef, scope: { seasons: [2] } });
  expect(puts().at(-1)?.monitored).toBe(false);
  expect(fake.calls.some((c) => c.method === "DELETE")).toBe(false);
  stop();
});
