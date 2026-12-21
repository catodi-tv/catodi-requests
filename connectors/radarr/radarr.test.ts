import { expect, test } from "bun:test";
import { createFakeArr, FAKE_ARR_KEY } from "@catodi/fake-arr";
import { CrpError } from "@catodi/request";
import { arr, queuePhase, spanSeconds } from "./arr.ts";
import { radarr, signals } from "./index.ts";

const OPTIONS = { qualityProfile: null, rootFolder: null, tags: ["1"], extra: {} };

function serve(fetch: (req: Request) => Response | Promise<Response>) {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  return { conn: { url: `http://127.0.0.1:${s.port}`, secret: "k-secret-1" }, stop: () => s.stop(true) };
}

test("time spans and queue records become phases", () => {
  expect(spanSeconds("1.02:03:04")).toBe(93_784);
  expect(spanSeconds("00:12:30")).toBe(750);
  expect(spanSeconds(null)).toBeNull();
  const r = { size: 100, sizeleft: 25, status: "downloading", trackedDownloadStatus: "ok", timeleft: "00:01:00" };
  expect(queuePhase([r])).toEqual({ kind: "downloading", pct: 75, etaS: 60 });
  expect(queuePhase([{ ...r, trackedDownloadState: "importBlocked", status: "completed" }])).toEqual({
    kind: "stalled",
    reason: "download import blocked",
  });
  expect(queuePhase([{ status: "completed", trackedDownloadState: "importPending" }])).toEqual({ kind: "importing" });
  expect(queuePhase([{ status: "queued" }])).toEqual({ kind: "queued" });
});

test("arr(): no redirect followed, 5xx unreachable, a 400 carries the arr's message, the key only in a header", async () => {
  const seen: { key: string | null; url: string }[] = [];
  const s = serve((req) => {
    seen.push({ key: req.headers.get("x-api-key"), url: req.url });
    const p = new URL(req.url).pathname;
    if (p === "/moved") return Response.redirect("http://elsewhere.invalid/", 302);
    if (p === "/boom") return new Response("", { status: 503 });
    return Response.json([{ propertyName: "x", errorMessage: "Root folder does not exist" }], { status: 400 });
  });
  const code = (p: Promise<unknown>) =>
    p.then(
      () => "none",
      (e) => (e as CrpError).code,
    );
  expect(await code(arr(s.conn, "/moved"))).toBe("invalid");
  expect(await code(arr(s.conn, "/boom"))).toBe("unreachable");
  await expect(arr(s.conn, "/bad")).rejects.toThrow("Root folder does not exist");
  expect(seen.every((r) => r.key === "k-secret-1" && !r.url.includes("k-secret"))).toBe(true);
  s.stop();
});

test("test() refuses another app at the URL", async () => {
  const fake = createFakeArr({ kind: "sonarr" });
  const s = serve(fake.handle);
  const err = await radarr.test({ ...s.conn, secret: FAKE_ARR_KEY }).catch((e) => e);
  expect(err).toBeInstanceOf(CrpError);
  expect(err.code).toBe("invalid");
  s.stop();
});

test("submit adds with the target's options, unsearched, then starts one search; a movie with a file is searched again, and 4K moves it to the 4K profile", async () => {
  const fake = createFakeArr({ kind: "radarr" });
  const s = serve(fake.handle);
  const conn = { ...s.conn, secret: FAKE_ARR_KEY };
  const input = {
    subjects: ["tmdb:movie:900002"],
    scope: {},
    options: { ...OPTIONS, extra: { minimumAvailability: "announced" } },
  };
  const { externalRef } = await radarr.submit(conn, input);
  const add = fake.calls.find((c) => c.method === "POST" && c.path === "/api/v3/movie")?.body;
  expect(add).toMatchObject({
    qualityProfileId: 1,
    rootFolderPath: "/data/movies",
    minimumAvailability: "announced",
    tags: [1],
    addOptions: { searchForMovie: false },
  });
  expect(fake.calls.filter((c) => c.path === "/api/v3/command")).toHaveLength(1);
  fake.stage(Number(externalRef), "done");
  // Asked again (broken): a fresh search, the file and the entry untouched.
  await radarr.submit(conn, input);
  expect(fake.calls.filter((c) => c.path === "/api/v3/command")).toHaveLength(2);
  expect(fake.calls.filter((c) => c.method === "PUT" || c.method === "DELETE")).toHaveLength(0);
  // Asked again for better quality: the entry moves to the 4K profile, then a search.
  await radarr.submit(conn, { ...input, options: { ...input.options, qualityProfile4k: "2" }, quality: "4k" });
  expect(fake.calls.find((c) => c.method === "PUT")?.body).toMatchObject({ qualityProfileId: 2, monitored: true });
  expect(fake.calls.filter((c) => c.path === "/api/v3/command")).toHaveLength(3);
  expect(fake.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
  expect(await radarr.lookup(conn, ["imdb:tt9900002"])).toEqual({ externalRef });
  s.stop();
});

test("a failed download with nothing in the queue is stalled; an upgrade import names the file it replaces", async () => {
  const fake = createFakeArr({ kind: "radarr" });
  const s = serve(fake.handle);
  const conn = { ...s.conn, secret: FAKE_ARR_KEY };
  const { externalRef } = await radarr.submit(conn, {
    subjects: ["tmdb:movie:900003"],
    scope: {},
    options: OPTIONS,
  });
  fake.stage(Number(externalRef), "failed");
  expect((await radarr.status(conn, { externalRef, scope: {} })).phase).toEqual({
    kind: "stalled",
    reason: "the last download failed",
  });
  const [imported] = signals({ body: fake.webhook("upgrade", Number(externalRef)) });
  expect(imported).toMatchObject({
    type: "file.imported",
    path: "/data/movies/Quiet Orbit (2023)/Quiet Orbit (2023).mkv",
    replaces: "/data/movies/Quiet Orbit (2023)/Quiet Orbit (2023).avi",
  });
  expect(signals({ body: { eventType: "Grab" } })).toEqual([]);
  expect(signals({ body: "nonsense" })).toEqual([]);
  s.stop();
});

test("quality 4k picks the 4K profile; without it (or without a 4K profile) the normal one", async () => {
  for (const [quality, four, want] of [
    ["4k", "2", 2],
    [undefined, "2", 1],
    ["4k", null, 1],
  ] as const) {
    const fake = createFakeArr({ kind: "radarr" });
    const s = serve(fake.handle);
    await radarr.submit(
      { ...s.conn, secret: FAKE_ARR_KEY },
      {
        subjects: ["tmdb:movie:900002"],
        scope: {},
        options: { ...OPTIONS, qualityProfile: "1", qualityProfile4k: four },
        ...(quality ? { quality } : {}),
      },
    );
    expect(fake.calls.find((c) => c.method === "POST" && c.path === "/api/v3/movie")?.body).toMatchObject({
      qualityProfileId: want,
    });
    s.stop();
  }
});

test("connectHook: Radarr's webhook gets the movie file delete event", async () => {
  const fake = createFakeArr({ kind: "radarr" });
  const s = serve(fake.handle);
  await radarr.connectHook?.({ ...s.conn, secret: FAKE_ARR_KEY }, "http://catodi.lan:7787/api/v1/request-targets/x");
  expect(fake.notifications).toMatchObject([{ name: "Catodi", onMovieFileDelete: true, onDownload: true }]);
  s.stop();
});

test("withdraw only unmonitors the movie: no delete, the entry stays", async () => {
  const fake = createFakeArr({ kind: "radarr" });
  const s = serve(fake.handle);
  const conn = { ...s.conn, secret: FAKE_ARR_KEY };
  const { externalRef } = await radarr.submit(conn, { subjects: ["tmdb:movie:900002"], scope: {}, options: OPTIONS });
  fake.calls.length = 0;
  await radarr.withdraw?.(conn, { externalRef, scope: {} });
  expect(
    fake.calls
      .filter((c) => c.method !== "GET")
      .map((c) => [c.method, c.path, (c.body as { monitored?: boolean })?.monitored]),
  ).toEqual([["PUT", `/api/v3/movie/${externalRef}`, false]]);
  // A ref Radarr no longer has is nothing to do.
  await radarr.withdraw?.(conn, { externalRef: "999", scope: {} });
  s.stop();
});
