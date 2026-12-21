// The fake arr on a local port, for running the server by hand or in a smoke test:
//   bun tools/fake-arr/serve.ts radarr|sonarr [port]    (defaults: radarr, 7878 / 8989; key: FAKE_ARR_KEY)
// Without a key: GET /_calls lists the requests it got; POST /_stage?id=1&stage=downloading moves an added item
// (stages in index.ts), so a hand or browser run can walk a request through its phases.
import { createFakeArr, FAKE_ARR_KEY, type Kind, type Stage } from "./index.ts";

const kind = (process.argv[2] ?? "radarr") as Kind;
if (kind !== "radarr" && kind !== "sonarr") throw new Error("usage: serve.ts radarr|sonarr [port]");
const port = Number(process.argv[3] ?? (kind === "radarr" ? 7878 : 8989));
const fake = createFakeArr({ kind });

Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch: (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/_calls") return Response.json(fake.calls);
    if (url.pathname === "/_stage" && req.method === "POST") {
      try {
        fake.stage(Number(url.searchParams.get("id")), url.searchParams.get("stage") as Stage);
        return new Response(null, { status: 204 });
      } catch (err) {
        return new Response(String(err), { status: 404 });
      }
    }
    return fake.handle(req);
  },
});
console.log(`fake ${kind} on http://127.0.0.1:${port} (X-Api-Key: ${FAKE_ARR_KEY})`);
