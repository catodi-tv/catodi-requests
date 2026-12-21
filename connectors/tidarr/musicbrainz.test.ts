import { expect, test } from "bun:test";
import { CrpError } from "@catodi/request";
import { musicBrainz } from "./musicbrainz.ts";

const GROUP = "a1a1a1a1-0000-4000-8000-000000000001";
const REC = "b2b2b2b2-0000-4000-8000-000000000001";

test("resolve names a release group, link finds the Tidal track; answers are kept, a 503 is unreachable", async () => {
  const seen: string[] = [];
  let clock = 0;
  const fetch = (async (url: string, init: RequestInit) => {
    seen.push(url);
    expect(new Headers(init.headers).get("user-agent")).toBe("Test/1");
    if (url.includes("release-group/"))
      return Response.json({
        title: "Northern Lights",
        "first-release-date": "2021-03-01",
        "artist-credit": [{ name: "Ana", joinphrase: " & " }, { artist: { name: "Bo" } }],
      });
    if (url.includes("recording/"))
      return Response.json({
        title: "Glow",
        relations: [{ url: { resource: "https://tidal.com/browse/track/12345" } }],
      });
    return new Response("down", { status: 503 });
  }) as unknown as typeof globalThis.fetch;
  const mb = musicBrainz({ userAgent: "Test/1", fetch, now: () => (clock += 2000) });
  expect(await mb.resolve(GROUP)).toEqual({ artist: "Ana & Bo", title: "Northern Lights", year: 2021 });
  expect(await mb.resolve(GROUP)).toEqual({ artist: "Ana & Bo", title: "Northern Lights", year: 2021 });
  expect(seen.length).toBe(1);
  expect(await mb.link(`mbid:recording:${REC}`)).toEqual({ tidalId: "12345", name: "Glow" });
  expect(await mb.link("mbid:release-group:x")).toBeNull();
  const err = await mb.link(`mbid:artist:${REC}`).catch((e) => e);
  expect(err).toBeInstanceOf(CrpError);
  expect((err as CrpError).code).toBe("unreachable");
});
