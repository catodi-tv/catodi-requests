import { expect, test } from "bun:test";
import { createFakeTidarr, FAKE_TIDARR_KEY } from "./index.ts";

test("refuses a wrong key, searches like Tidarr's Newznab indexer, walks a job to finished", async () => {
  const fake = createFakeTidarr();
  const get = (path: string, key = FAKE_TIDARR_KEY) => fake.fetch(`http://t${path}`, { headers: { "x-api-key": key } });
  expect((await get("/api/queue/status", "nope")).status).toBe(403);
  const xml = await (await get("/api/lidarr?t=music&artist=Cleo+Marsh&album=Paper+Boats")).text();
  expect(xml.match(/<item>/g)).toHaveLength(4);
  expect(xml).toContain("100004-hires_lossless");
  const save = await fake.fetch("http://t/api/save", {
    method: "POST",
    headers: { "x-api-key": FAKE_TIDARR_KEY },
    body: JSON.stringify({ item: { id: "100004", url: "https://tidal.com/browse/album/100004", type: "album" } }),
  });
  expect(save.status).toBe(201);
  fake.finish("100004");
  expect(fake.queue[0]?.status).toBe("finished");
  expect(fake.history).toEqual(["100004"]);
  fake.forget("100004");
  expect([fake.queue.length, fake.history.length]).toEqual([0, 0]);
});

test("a failing stage ends in error with that stage", async () => {
  const fake = createFakeTidarr();
  await fake.fetch("http://t/api/save", {
    method: "POST",
    headers: { "x-api-key": FAKE_TIDARR_KEY },
    body: JSON.stringify({ item: { id: "100001", url: "u", type: "album" } }),
  });
  fake.state.failAt.set("100001", "post_processing");
  fake.finish("100001");
  expect(fake.queue[0]).toMatchObject({ status: "error", errorStage: "post_processing" });
  expect(fake.history).toEqual([]);
});
