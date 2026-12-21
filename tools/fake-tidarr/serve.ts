// The fake Tidarr on a local port, for running Catodi Music by hand or in a smoke test:
//   bun tools/fake-tidarr/serve.ts [port]      (default 3997; key: FAKE_TIDARR_KEY, not a credential)
// Then add a request target with connector "tidarr" and that URL, and set its secret to the key.
// Test hooks (no key needed): POST /_advance { id }, POST /_finish { id }, POST /_fail { id, stage }, GET /_calls.
import { createFakeTidarr } from "./index.ts";

const port = Number(process.argv[2] ?? 3997);
const fake = createFakeTidarr({ apiKey: process.env.FAKE_TIDARR_KEY || undefined });

Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/_calls") return Response.json(fake.calls);
    if (pathname.startsWith("/_") && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { id?: string; stage?: "download" | "post_processing" };
      if (!body.id) return Response.json({ error: "id" }, { status: 400 });
      if (pathname === "/_advance") fake.advance(body.id);
      else if (pathname === "/_finish") fake.finish(body.id);
      else if (pathname === "/_fail") {
        fake.state.failAt.set(body.id, body.stage ?? "download");
        fake.finish(body.id);
      } else return Response.json({ error: "not_found" }, { status: 404 });
      return new Response(null, { status: 204 });
    }
    return fake.handle(req);
  },
});
console.log(`fake Tidarr on http://127.0.0.1:${port}`);
