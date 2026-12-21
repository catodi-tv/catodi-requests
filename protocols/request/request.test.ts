import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { conformance } from "./conformance/index.ts";
import { createFakeService } from "./fake.ts";
import { readCapped, serveCrp } from "./http.ts";
import {
  Describe,
  LookupResult,
  Phase,
  Scope,
  Signal,
  Signals,
  Subject,
  Subjects,
  schemeOf,
  subjectKind,
  unsupported,
} from "./index.ts";
import { FILE, render } from "./schema.ts";

test.each([
  ["tmdb:movie:603", "tmdb:movie", "movie"],
  ["tmdb:tv:1399", "tmdb:tv", "series"],
  ["tvdb:series:81189", "tvdb:series", "series"],
  ["imdb:tt0133093", "imdb", null],
  ["mbid:release-group:1b022e01-4da6-387b-8658-8678046e4cef", "mbid:release-group", "album"],
  ["mbid:recording:2c1d6a6f-8b5d-4a0e-9a3b-0d7c3b8c1e11", "mbid:recording", "track"],
  ["mbid:artist:5b11f4ce-a62d-471e-81fc-a69a8278c7da", "mbid:artist", "artist"],
])("subject %s", (s, scheme, kind) => {
  expect(Subject.safeParse(s).success).toBe(true);
  expect(schemeOf(s)).toBe(scheme as never);
  expect(subjectKind(s)).toBe(kind as never);
});

test.each([
  "tmdb:movie:0",
  "tmdb:movie:0603",
  "TMDB:movie:603",
  "tmdb:film:603",
  "tmdb:movie:603 ",
  "imdb:0133093",
  "tvdb:series:",
  "mbid:release-group:1B022E01-4da6-387b-8658-8678046e4cef",
])("not a subject: %s", (s) => {
  expect(Subject.safeParse(s).success).toBe(false);
  expect(schemeOf(s)).toBeNull();
  expect(subjectKind(s)).toBeNull();
});

test("subjects: at least one, none twice", () => {
  expect(Subjects.safeParse([]).success).toBe(false);
  expect(Subjects.safeParse(["tmdb:tv:1", "tmdb:tv:1"]).success).toBe(false);
  expect(Subjects.safeParse(["tmdb:tv:1", "tvdb:series:2"]).success).toBe(true);
});

test("scope: seasons ascending and unique, nothing unknown", () => {
  expect(Scope.safeParse({}).success).toBe(true);
  expect(Scope.safeParse({ seasons: [0, 1, 4] }).success).toBe(true);
  expect(Scope.safeParse({ language: "de" }).success).toBe(false);
  expect(Scope.safeParse({ seasons: [2, 1] }).success).toBe(false);
  expect(Scope.safeParse({ seasons: [1, 1] }).success).toBe(false);
  expect(Scope.safeParse({ seasons: [] }).success).toBe(false);
  expect(Scope.safeParse({ quality: "hd" }).success).toBe(false);
  expect(Scope.safeParse({ variant: "4k" }).success).toBe(false);
});

test("scope: single episodes ascending and outside whole seasons; an artist's releases", () => {
  const e = (season: number, episode: number) => ({ season, episode });
  expect(Scope.safeParse({ episodes: [e(1, 2), e(1, 5), e(2, 1)] }).success).toBe(true);
  expect(Scope.safeParse({ seasons: [1], episodes: [e(2, 1)] }).success).toBe(true);
  expect(Scope.safeParse({ seasons: [1], episodes: [e(1, 3)] }).success).toBe(false);
  expect(Scope.safeParse({ episodes: [e(1, 5), e(1, 2)] }).success).toBe(false);
  expect(Scope.safeParse({ episodes: [e(1, 2), e(1, 2)] }).success).toBe(false);
  expect(Scope.safeParse({ episodes: [e(1, 0)] }).success).toBe(false);
  expect(Scope.safeParse({ episodes: [] }).success).toBe(false);
  expect(Scope.safeParse({ episodes: [{ ...e(1, 1), title: "Pilot" }] }).success).toBe(false);
  expect(Scope.safeParse({ releases: "new" }).success).toBe(true);
  expect(Scope.safeParse({ releases: "some" }).success).toBe(false);
});

test("scopes: nothing a service does not list is sent", () => {
  expect(unsupported({ scopes: ["seasons"] }, { seasons: [1] })).toEqual([]);
  expect(unsupported({ scopes: ["seasons"] }, { episodes: [{ season: 1, episode: 2 }] })).toEqual(["episodes"]);
  expect(unsupported({ scopes: [] }, { releases: "new" })).toEqual(["releases"]);
  expect(unsupported({ scopes: ["releases"] }, { releases: "new" })).toEqual([]);
});

test("phases: own fields checked, unknown fields dropped, unknown kinds read as queued", () => {
  expect(Phase.safeParse({ kind: "downloading", pct: 42.5, etaS: 600 }).success).toBe(true);
  expect(Phase.safeParse({ kind: "downloading", pct: 101, etaS: null }).success).toBe(false);
  expect(Phase.parse({ kind: "queued", pct: 1 })).toEqual({ kind: "queued" });
  expect(Phase.safeParse({ kind: "waiting", releaseAt: "2027-01-01T00:00:00Z" }).success).toBe(true);
  expect(Phase.parse({ kind: "seeding", ratio: 2 })).toEqual({ kind: "queued" });
  expect(Phase.safeParse({ pct: 1 }).success).toBe(false);
});

test("answers from a newer connector still parse (spec §7)", () => {
  const describe = {
    id: "radarr",
    name: "Radarr",
    version: "1.0.0",
    crp: 2,
    kinds: ["movie", "book"],
    subjectSchemes: ["tmdb:movie", "isbn"],
    capabilities: {
      phases: ["queued", "seeding"],
      webhooks: true,
      withdraw: false,
      extra: 1,
    },
    scopes: ["seasons", "volumes"],
    newField: true,
  };
  const d = Describe.parse(describe);
  expect(d.kinds).toEqual(["movie"]);
  expect(d.subjectSchemes).toEqual(["tmdb:movie"]);
  expect(d.capabilities).toEqual({
    phases: ["queued"],
    webhooks: true,
    withdraw: false,
  });
  expect(d.scopes).toEqual(["seasons"]);
  expect("newField" in d).toBe(false);
  expect(Describe.safeParse({ ...describe, kinds: ["book"] }).success).toBe(false);
  // A service of another protocol number fails pairing.
  expect(Describe.safeParse({ ...describe, crp: 1 }).success).toBe(false);
  expect(LookupResult.parse({ externalRef: null, score: 3 })).toEqual({ externalRef: null });
});

test("signals", () => {
  expect(
    Signal.safeParse({
      type: "file.imported",
      externalRef: "12",
      subjects: ["tmdb:movie:603"],
      path: "/movies/The Matrix (1999)/The Matrix (1999).mkv",
      replaces: null,
    }).success,
  ).toBe(true);
  expect(Signal.safeParse({ type: "file.renamed", from: "/a", to: "/b" }).success).toBe(true);
  expect(Signal.safeParse({ type: "file.grabbed", path: "/a" }).success).toBe(false);
  // A delivery drops the types this host does not know, but a known type must still be whole.
  expect(
    Signals.parse([
      { type: "file.grabbed", path: "/a" },
      { type: "file.deleted", path: "/b" },
    ]),
  ).toEqual([{ type: "file.deleted", path: "/b" }]);
  expect(Signals.safeParse([{ type: "file.deleted" }]).success).toBe(false);
});

test("crp-v2.schema.json is current (run `bun protocols/request/schema.ts`)", () => {
  // Compared as data: Biome may lay the file out differently.
  expect(JSON.parse(readFileSync(FILE, "utf8"))).toEqual(JSON.parse(render()));
});

test("readCapped reads a streamed body up to the cap, null past it", async () => {
  const body = (...parts: string[]) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of parts) c.enqueue(new TextEncoder().encode(p));
        c.close();
      },
    });
  expect(await readCapped(body("ab", "cd"), 4)).toBe("abcd");
  expect(await readCapped(body("ab", "cde"), 4)).toBeNull();
  expect(await readCapped(null, 4)).toBe("");
});

// Black-box: the suite needs only a service's address and token; the checks that move a backend's items are skipped.
conformance({
  name: "the reference fake, black-box",
  start() {
    const fake = createFakeService({
      kinds: ["movie"],
      webhooks: false,
      catalogue: { "tmdb:movie:603": { name: "x", year: null } },
    });
    const token = "conformance-token-00000000000000000000";
    const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: serveCrp({ token, service: fake.service }) });
    return {
      conn: { url: `http://127.0.0.1:${s.port}`, secret: token },
      subjects: ["tmdb:movie:603"],
      unknown: ["tmdb:movie:1"],
      scope: {},
      hook: () => ({ body: null }),
      close: () => s.stop(true),
    };
  },
});
