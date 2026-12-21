// The Tidarr connector's own rules beyond the CRP suite: name matching, quality choice, retries of failed items,
// the history fallback and the secret staying out of every URL.
import { afterAll, expect, test } from "bun:test";
import { createFakeTidarr, FAKE_LINKS, FAKE_RELEASE_GROUPS, FAKE_TIDARR_KEY } from "@catodi/fake-tidarr";
import { CrpError } from "@catodi/request";
import { createTidarr, parseNewznab, qualityFor, recommend } from "./index.ts";

const fake = createFakeTidarr();
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: fake.handle });
afterAll(() => server.stop(true));
const conn = { url: `http://127.0.0.1:${server.port}/`, secret: FAKE_TIDARR_KEY };
let resolveDown = false;
const tidarr = createTidarr(async (mbid) => {
  if (resolveDown) throw new CrpError("unreachable", "MusicBrainz is down");
  return FAKE_RELEASE_GROUPS[mbid] ?? null;
});
const OPTS = { qualityProfile: null, rootFolder: null, tags: [], extra: {} };
const ADA = "mbid:release-group:a1a1a1a1-0000-4000-8000-000000000001";
const BRAM = "mbid:release-group:a1a1a1a1-0000-4000-8000-000000000003";
const code = (p: Promise<unknown>) =>
  p.then(
    () => "none",
    (e) => (e instanceof CrpError ? e.code : String(e)),
  );

test("the exact title wins over a deluxe edition; another artist or title never matches", () => {
  const albums = [
    {
      sourceId: "2",
      title: "Northern Lights (Deluxe Edition)",
      artist: "Ada Vale",
      year: 2022,
      trackCount: 14,
      qualities: [],
      explicit: false,
    },
    {
      sourceId: "1",
      title: "Northern Lights",
      artist: "Ada Vale",
      year: 2021,
      trackCount: 10,
      qualities: [],
      explicit: false,
    },
    {
      sourceId: "3",
      title: "Northern Lights",
      artist: "Ada Vale",
      year: 2019,
      trackCount: 10,
      qualities: [],
      explicit: false,
    },
  ];
  expect(recommend({ artist: "ada vale", title: "Northern Lights", year: 2021 }, albums)?.sourceId).toBe("1");
  expect(recommend({ artist: "Ada Vále", title: "northern lights", year: null }, albums)?.sourceId).toBe("1");
  expect(recommend({ artist: "Someone", title: "Northern Lights", year: 2021 }, albums)).toBeNull();
});

test("Newznab items merge per album, qualities best last, low dropped, explicit read from the title", () => {
  const xml = `<item><title>X - Y [EXPLICIT] FLAC</title><guid>7-lossless</guid><newznab:attr name="artist" value="X &amp; Z"/><newznab:attr name="album" value="Y"/><newznab:attr name="year" value="2020"/></item>
<item><title>X - Y</title><guid>7-hires_lossless</guid></item><item><title>X - Y</title><guid>7-low</guid></item><item><title>X - Y</title><guid>7-high</guid></item>`;
  const [a] = parseNewznab(xml);
  if (!a) throw new Error("no album parsed");
  expect(a).toMatchObject({ sourceId: "7", artist: "X & Z", title: "Y", year: 2020, explicit: true });
  expect(a.qualities).toEqual(["high", "lossless", "hiRes"]);
  expect(qualityFor({ ...a, qualities: ["high", "lossless"] }, "hiRes")).toBe("lossless");
  expect(qualityFor({ ...a, qualities: ["lossless"] }, "high")).toBe("lossless");
});

test("submit sends the picked quality in tiddl's words; a failed item is removed and sent again", async () => {
  const { externalRef } = await tidarr.submit(conn, {
    subjects: [BRAM],
    scope: {},
    options: { ...OPTS, qualityProfile: "hiRes" },
  });
  expect(externalRef).toBe("100003");
  expect(fake.queue.find((q) => q.id === "100003")?.quality).toBe("max");
  fake.set("100003", "error");
  expect((await tidarr.status(conn, { externalRef, scope: {} })).phase.kind).toBe("stalled");
  await tidarr.submit(conn, { subjects: [BRAM], scope: {}, options: OPTS });
  expect(fake.calls.filter((c) => c.url === "/api/remove")).toHaveLength(1);
  expect(fake.queue.find((q) => q.id === "100003")).toMatchObject({ status: "queue_download", quality: "high" });
});

test("cleared from the queue: complete when the history knows it", async () => {
  await tidarr.submit(conn, { subjects: [ADA], scope: {}, options: OPTS });
  fake.finish("100001");
  fake.removeFinished();
  expect((await tidarr.status(conn, { externalRef: "100001", scope: {} })).complete).toBe(true);
  expect((await tidarr.lookup(conn, [ADA])).externalRef).toBe("100001");
  // Submitting what is done already downloads it again (a request again: broken, better quality); nothing removed.
  const n = (url: string) => fake.calls.filter((c) => c.url === url).length;
  const [adds, removes] = [n("/api/save"), n("/api/remove")];
  await tidarr.submit(conn, { subjects: [ADA], scope: {}, options: OPTS });
  expect([n("/api/save"), n("/api/remove")]).toEqual([adds + 1, removes]);
});

test("a TMDB subject is invalid; MusicBrainz down is unreachable; another app is invalid", async () => {
  expect(await code(tidarr.lookup(conn, ["tmdb:movie:603"]))).toBe("invalid");
  resolveDown = true;
  expect(await code(tidarr.lookup(conn, [ADA]))).toBe("unreachable");
  resolveDown = false;
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ hello: 1 }) });
  expect(await code(tidarr.test({ url: `http://127.0.0.1:${other.port}`, secret: "x" }))).toBe("invalid");
  other.stop(true);
});

test("a key goes in X-Api-Key; without one (Tidarr reached internally) no such header is sent", async () => {
  const keys: (string | null)[] = [];
  const spy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      keys.push(req.headers.get("x-api-key"));
      return Response.json({});
    },
  });
  for (const secret of ["k", ""]) await tidarr.test({ url: `http://127.0.0.1:${spy.port}`, secret }).catch(() => {});
  spy.stop(true);
  expect(keys.length).toBeGreaterThan(1);
  expect(keys[0]).toBe("k");
  expect(keys.at(-1)).toBeNull();
});

test("the key never leaves in a URL", () => {
  for (const c of fake.calls) expect(c.url).not.toContain(FAKE_TIDARR_KEY);
});

test("without the host's link it serves albums only; with it a track and an artist", async () => {
  expect(tidarr.describe()).toMatchObject({ kinds: ["album"], subjectSchemes: ["mbid:release-group"], scopes: [] });
  const TRACK = "mbid:recording:b2b2b2b2-0000-4000-8000-000000000002";
  expect(await code(tidarr.lookup(conn, [TRACK]))).toBe("invalid");
  const v11 = createTidarr(
    async (mbid) => FAKE_RELEASE_GROUPS[mbid] ?? null,
    async (s) => FAKE_LINKS[s] ?? null,
  );
  expect(v11.describe()).toMatchObject({ kinds: ["album", "track", "artist"], scopes: ["releases"] });
  const { externalRef } = await v11.submit(conn, {
    subjects: [TRACK],
    scope: {},
    options: { ...OPTS, qualityProfile: "hiRes" },
  });
  expect(externalRef).toBe("track:200002");
  expect(fake.queue.find((q) => q.id === "200002")).toMatchObject({ type: "track", quality: "max" });
  // No link at MusicBrainz: not-found, nothing sent.
  expect(await code(v11.lookup(conn, ["mbid:recording:b2b2b2b2-0000-4000-8000-00000000000f"]))).toBe("not-found");
  // New releases only: on the watch list, no download now; complete while watched, gone once removed.
  const BRAM_ARTIST = "mbid:artist:c3c3c3c3-0000-4000-8000-000000000003";
  const before = fake.queue.length;
  const watch = await v11.submit(conn, {
    subjects: [BRAM_ARTIST],
    scope: { releases: "new" },
    options: OPTS,
  });
  expect(watch.externalRef).toBe("watch:300003");
  expect(fake.queue.length).toBe(before);
  expect(fake.watch).toMatchObject([{ id: "300003", type: "artist" }]);
  expect((await v11.lookup(conn, [BRAM_ARTIST])).externalRef).toBe("watch:300003");
  expect(await v11.status(conn, { externalRef: "watch:300003", scope: { releases: "new" } })).toMatchObject({
    phase: { kind: "waiting" },
    complete: true,
  });
  fake.forget("300003");
  expect(await code(v11.status(conn, { externalRef: "watch:300003", scope: {} }))).toBe("gone");
  for (const u of fake.calls) expect(u.url).not.toContain(FAKE_TIDARR_KEY);
});
