// The request service's config file, its routing and options, and the HTTP binding's edges, against tools/fake-arr.
import { afterAll, expect, test } from "bun:test";
import { createFakeArr, FAKE_ARR_KEY } from "@catodi/fake-arr";
import { radarr } from "@catodi/radarr";
import { type Connector, CrpError } from "@catodi/request";
import { callService, serveCrp } from "@catodi/request/http";
import { sonarr } from "@catodi/sonarr";
import { ADAPTERS, ConfigError, loadConfig } from "./config.ts";
import { type Backend, createService, mapPath, route } from "./service.ts";

const TOKEN = "service-token-0000000000000000000000000002";
const adapters = { ...ADAPTERS, tidarr: () => ({}) as Connector };
const yaml = (backends: string) => `token: ${TOKEN}\nbackends:\n${backends}`;
const RADARR = "  - { type: radarr, url: 'http://radarr:7878', apiKey: k1 }\n";

test("config: a good file gives the token and the backends, named by type unless named", () => {
  const c = loadConfig(
    yaml(`${RADARR}  - { type: radarr, name: movies-de, language: de, url: 'http://r2:7878', apiKey: k2, minimumAvailability: announced }
  - { type: sonarr, url: 'http://sonarr:8989', apiKey: k3, qualityProfile: 4, tags: [a, 7] }
`),
    "test",
    adapters,
  );
  expect(c.token).toBe(TOKEN);
  expect(c.backends.map((b) => [b.name, b.kinds, b.language])).toEqual([
    ["radarr", ["movie"], undefined],
    ["movies-de", ["movie"], "de"],
    ["sonarr", ["series"], undefined],
  ]);
  expect(c.backends[1]?.config.extra).toEqual({ minimumAvailability: "announced" });
  expect(c.backends[2]?.config).toMatchObject({ qualityProfile: "4", tags: ["a", "7"] });
  expect(c.backends[0]?.conn).toEqual({ url: "http://radarr:7878", secret: "k1" });
});

test.each([
  ["not: [yaml", /not YAML/],
  [`token: short\nbackends:\n${RADARR}`, /token: at least 32/],
  [yaml(""), /backends/],
  [yaml("  - { type: lidarr, url: 'http://x:1', apiKey: k }\n"), /backends\.0\.type/],
  [yaml("  - { type: radarr, url: 'ftp://x', apiKey: k }\n"), /backends\.0\.url/],
  [yaml(RADARR + RADARR), /backends\.1\.name: "radarr" twice/],
  [yaml(`${RADARR}  - { type: radarr, name: two, url: 'http://x:1', apiKey: k }\n`), /second backend for movie in any/],
  [
    yaml("  - { type: radarr, url: 'http://x:1', apiKey: k, seriesType: anime }\n"),
    /seriesType: not a setting of radarr/,
  ],
  [yaml("  - { type: radarr, url: 'http://x:1', apiKey: k, minimumAvailability: soon }\n"), /one of announced/],
  [yaml("  - { type: radarr, url: 'http://x:1', apiKey: k, rootFolder: movies }\n"), /rootFolder: an absolute path/],
  [`${yaml(RADARR)}extra: 1\n`, /extra/],
])("config: %# is refused with the field", (text, why) => {
  expect(() => loadConfig(text, "test", adapters)).toThrow(ConfigError);
  expect(() => loadConfig(text, "test", adapters)).toThrow(why);
});

test("config: ${NAME} takes the environment's value; an unset one is named, its value never printed", async () => {
  const env = { REQUESTS_TOKEN: TOKEN, RADARR_API_KEY: "secret-r", SONARR_API_KEY: "secret-s" };
  const text = await Bun.file(new URL("./requests.example.yaml", import.meta.url)).text();
  const c = loadConfig(text, "test", adapters, env);
  expect([c.token, c.backends.map((x) => x.conn.secret)]).toEqual([TOKEN, ["secret-r", "secret-s"]]);
  const err = (() => {
    try {
      loadConfig(text, "test", adapters, { ...env, RADARR_API_KEY: undefined, SONARR_API_KEY: "" });
    } catch (e) {
      return e as Error;
    }
  })();
  expect(err).toBeInstanceOf(ConfigError);
  expect(err?.message).toBe("not set in the environment: RADARR_API_KEY, SONARR_API_KEY");
  const tidarr = await Bun.file(new URL("./requests-tidarr.example.yaml", import.meta.url)).text();
  expect(loadConfig(tidarr, "test", ADAPTERS, { REQUESTS_TOKEN: TOKEN }).backends[0]?.conn.secret).toBe("");
});

test("config: Tidarr may go without an API key; Radarr and Sonarr may not", () => {
  const one = (type: string, key = "") =>
    `token: ${TOKEN}\nbackends:\n  - type: ${type}\n    url: http://x:1\n${key ? `    apiKey: ${key}\n` : ""}`;
  expect(loadConfig(one("tidarr"), "test", ADAPTERS).backends[0]?.conn.secret).toBe("");
  expect(loadConfig(one("tidarr", "k"), "test", ADAPTERS).backends[0]?.conn.secret).toBe("k");
  for (const type of ["radarr", "sonarr"])
    expect(() => loadConfig(one(type), "test", ADAPTERS)).toThrow(`backends.0.apiKey: required for ${type}`);
});

const b = (name: string, kinds: Backend["kinds"], language?: string) =>
  ({ name, kinds, language, connector: radarr, conn: { url: "http://x", secret: "k" } }) as Backend;

test("route: the language's backend, else the any-language one, else the only one for an any-language target", () => {
  const all = [b("en", ["movie"], "en"), b("any", ["movie"]), b("tv-de", ["series"], "de")];
  expect(route(all, { kind: "movie", language: "en" }).name).toBe("en");
  expect(route(all, { kind: "movie", language: "fr" }).name).toBe("any");
  expect(route(all, { kind: "movie" }).name).toBe("any");
  expect(route(all, { kind: "series" }).name).toBe("tv-de");
  expect(() => route(all, { kind: "series", language: "fr" })).toThrow(/series in fr/);
  expect(() => route(all, { kind: "album" })).toThrow(CrpError);
});

test("mapPath: longest from wins, unmapped paths stay", () => {
  const m = [
    { from: "/data", to: "/media" },
    { from: "/data/movies/", to: "/media/films" },
  ];
  expect(mapPath("/data/movies/A (2020)/a.mkv", m)).toBe("/media/films/A (2020)/a.mkv");
  expect(mapPath("/data/tv/x.mkv", m)).toBe("/media/tv/x.mkv");
  expect(mapPath("/database/x", m)).toBe("/database/x");
});

// --- Over HTTP, in front of a fake Radarr and Sonarr ---------------------------------------------------------------
const fakes = { radarr: createFakeArr({ kind: "radarr" }), sonarr: createFakeArr({ kind: "sonarr" }) };
const servers = Object.values(fakes).map((f) => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: f.handle }));
const url = (i: number) => `http://127.0.0.1:${servers[i]?.port}`;
const backends: Backend[] = [
  {
    name: "radarr",
    kinds: ["movie"],
    connector: radarr,
    conn: { url: url(0), secret: FAKE_ARR_KEY },
    config: {
      qualityProfile: "hd-1080p",
      qualityProfile4k: "2",
      rootFolder: "/data/movies/",
      tags: [],
      pathMap: [],
      extra: {},
    },
  },
  {
    name: "sonarr",
    kinds: ["series"],
    connector: sonarr,
    conn: { url: url(1), secret: FAKE_ARR_KEY },
    config: { tags: [], pathMap: [{ from: "/data/tv", to: "/media/series" }], extra: {} },
  },
];
const service = createService(backends, "test");
const crp = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: serveCrp({ token: TOKEN, service }) });
const conn = { url: `http://127.0.0.1:${crp.port}`, secret: TOKEN };
afterAll(() => {
  for (const s of [...servers, crp]) s.stop(true);
});
const code = (p: Promise<unknown>) =>
  p.then(
    () => "none",
    (e) => (e instanceof CrpError ? e.code : "thrown"),
  );

test("describe joins the backends; 4K only for the kinds with a 4K profile", async () => {
  const d = (await callService(conn, "describe")) as Awaited<ReturnType<typeof service.describe>>;
  expect(d).toMatchObject({ id: "catodi-requests", kinds: ["movie", "series"], quality4k: ["movie"] });
  expect(d.capabilities.webhooks).toBe(true);
});

test("submit: the config's names become the backend's IDs; 4K takes the 4K profile; refs carry the backend", async () => {
  const input = { subjects: ["tmdb:movie:900001"], scope: {}, quality: "4k" };
  const { externalRef } = (await callService(conn, "submit", input)) as { externalRef: string };
  expect(externalRef).toMatch(/^radarr:\d+$/);
  const add = fakes.radarr.calls.find((c) => c.method === "POST" && c.path === "/api/v3/movie")?.body;
  expect(add).toMatchObject({ qualityProfileId: 2, rootFolderPath: "/data/movies" });
  expect(await callService(conn, "status", { externalRef, scope: {} })).toMatchObject({ complete: false });
  // A 4K request where there is no 4K profile is refused, never added in HD.
  const tv = { subjects: ["tvdb:series:800001"], scope: {}, quality: "4k" };
  expect(await code(callService(conn, "submit", tv))).toBe("invalid");
  expect(await code(callService(conn, "status", { externalRef: "lidarr:1", scope: {} }))).toBe("gone");
  expect(await code(callService(conn, "status", { externalRef: ":1", scope: {} }))).toBe("gone");
  expect(await code(callService(conn, "status", { externalRef: "radarr", scope: {} }))).toBe("gone");
});

test("test: a name the backend does not have is invalid, with the backend's name", async () => {
  const bad = createService([{ ...(backends[0] as Backend), config: { tags: ["nope"], pathMap: [], extra: {} } }], "t");
  const err = await bad.test({ kind: "movie" }).catch((e) => e as CrpError);
  expect(err).toBeInstanceOf(CrpError);
  expect((err as CrpError).message).toMatch(/^radarr: no tag "nope"/);
});

test("a refusal never carries the backend's key, and is logged with the backend's name", async () => {
  const leaky = { ...radarr, test: async () => Promise.reject(new CrpError("invalid", `echoed ${FAKE_ARR_KEY}`)) };
  const svc = createService([{ ...(backends[0] as Backend), connector: leaky }], "t");
  const lines: object[] = [];
  const s = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: serveCrp({ token: TOKEN, service: svc, log: (msg, data) => lines.push({ msg, ...data }) }),
  });
  const err = await callService({ url: `http://127.0.0.1:${s.port}`, secret: TOKEN }, "test", { kind: "movie" }).catch(
    (e) => e as CrpError,
  );
  s.stop(true);
  expect((err as CrpError).message).toBe("radarr: echoed [key]");
  expect(lines).toEqual([
    { msg: "request service call refused", call: "test", code: "invalid", message: "radarr: echoed [key]" },
  ]);
});

test("test checks the backend the target's route reaches: an any-language target over two languages fails", async () => {
  const radarr0 = backends[0] as Backend;
  const two = createService(
    [
      { ...radarr0, name: "de", language: "de" },
      { ...radarr0, name: "it", language: "it" },
    ],
    "t",
  );
  expect(await code(two.test({ kind: "movie", language: "de" }))).toBe("none");
  // Every lookup and submit of such a target would fail, so its test does too.
  expect(await code(two.test({ kind: "movie" }))).toBe("invalid");
});

test("ingest and connectHook go to the routed backend only; paths come back mapped", async () => {
  await callService(conn, "connectHook", { kind: "series", url: "https://catodi.example/hook/1" });
  expect(fakes.sonarr.calls.some((c) => c.method === "POST" && c.path === "/api/v3/notification")).toBe(true);
  expect(fakes.radarr.calls.some((c) => c.path === "/api/v3/notification")).toBe(false);
  const { externalRef } = (await callService(conn, "submit", {
    subjects: ["tmdb:tv:700001", "tvdb:series:800001"],
    scope: {},
  })) as { externalRef: string };
  const id = Number(externalRef.split(":")[1]);
  const signals = (await callService(conn, "ingest", {
    kind: "series",
    hook: { body: fakes.sonarr.webhook("import", id) },
  })) as { type: string; path: string; externalRef: string }[];
  expect(signals[0]?.type).toBe("file.imported");
  expect(signals[0]?.path.startsWith("/media/series/")).toBe(true);
});

test("the binding: a wrong token is unauthorized, an unknown call not-found, a bad input invalid", async () => {
  expect(await code(callService({ ...conn, secret: "x".repeat(TOKEN.length) }, "describe"))).toBe("unauthorized");
  expect(await code(callService(conn, "lookup", { subjects: ["tmdb:movie:1"], extra: 1 }))).toBe("invalid");
  expect(await code(callService(conn, "options" as never))).toBe("not-found");
  expect(await code(callService(conn, "constructor" as never))).toBe("not-found");
  expect(await code(callService(conn, "disconnectHook", { kind: "album" }))).toBe("invalid");
  const plain = await fetch(`${conn.url}/crp/v2/describe`, { method: "POST" });
  expect(plain.status).toBe(401);
  expect(await plain.json()).toEqual({ code: "unauthorized", message: "wrong token" });
});

test("callService: a 5xx without a problem is unreachable, a 404 page internal, no redirect followed", async () => {
  const at = (res: Response) => ({ url: "http://svc", secret: TOKEN, f: (async () => res) as unknown as typeof fetch });
  const run = (r: Response) => {
    const x = at(r);
    return code(callService(x, "describe", {}, { fetch: x.f }));
  };
  expect(await run(new Response("bad gateway", { status: 502 }))).toBe("unreachable");
  expect(await run(new Response("nope", { status: 404 }))).toBe("internal");
  expect(await run(new Response(null, { status: 302, headers: { location: "http://evil" } }))).toBe("internal");
  expect(await run(Response.json({ code: "gone", message: "no" }, { status: 410 }))).toBe("gone");
  // A chunked answer has no length: it is counted while it streams.
  const big = new ReadableStream({
    pull: (c) => c.enqueue(new Uint8Array(1024 * 1024)),
  });
  expect(await run(new Response(big))).toBe("internal");
});

test("submit routes by the target's language: lookup and submit reach the same backend", async () => {
  const hit: string[] = [];
  const stub = (name: string, language?: string): Backend => ({
    ...b(name, ["movie"], language),
    config: { tags: [], pathMap: [], extra: {} },
    connector: {
      ...radarr,
      lookup: async () => {
        hit.push(`lookup:${name}`);
        return { externalRef: null };
      },
      submit: async () => {
        hit.push(`submit:${name}`);
        return { externalRef: "1" };
      },
    },
  });
  const svc = createService([stub("radarr"), stub("movies-de", "de")], "t");
  // An any-language host target: both calls go to the any-language backend.
  await svc.lookup({ subjects: ["tmdb:movie:1"] });
  const { externalRef } = await svc.submit({ subjects: ["tmdb:movie:1"], scope: {} });
  expect(hit).toEqual(["lookup:radarr", "submit:radarr"]);
  expect(externalRef).toBe("radarr:1");
  // The German target routes both to its own backend.
  await svc.submit({ subjects: ["tmdb:movie:1"], scope: {}, language: "de" });
  expect(hit.at(-1)).toBe("submit:movies-de");
});
