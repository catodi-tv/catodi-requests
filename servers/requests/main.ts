// Starts the request service (spec.md): CRP over HTTP on port 8780 in front of the backends of one config file
// (`/config/requests.yaml`, or the path given). A bad file stops it with the field and what it takes.
import { readFileSync } from "node:fs";
import { MAX_INPUT, serveCrp } from "@catodi/request/http";
import { ConfigError, loadConfig } from "./config.ts";
import { createService } from "./service.ts";

export const PORT = 8780;
const log = (level: string, msg: string, data: object) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), level, msg, ...data }));
const path = process.argv[2] ?? "/config/requests.yaml";
const version = process.env.CATODI_BUILD ?? "dev";

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig(readFileSync(path, "utf8"), version);
} catch (err) {
  const why = err instanceof ConfigError ? err.message : `cannot read ${path}: ${(err as Error).message}`;
  console.error(`requests: the config file ${path} is not usable:\n${why}`);
  process.exit(1);
}
const crp = serveCrp({
  token: config.token,
  service: createService(config.backends, version),
  log: (msg, data) => log("warn", msg, data),
});
Bun.serve({
  port: PORT,
  maxRequestBodySize: MAX_INPUT,
  fetch: (req) => (new URL(req.url).pathname === "/health" ? new Response("ok") : crp(req)),
});
log("info", "listening", { port: PORT, backends: config.backends.map((b) => b.name) });
// As PID 1 Bun ignores both without a handler, and Docker kills it after 10 s. Nothing here needs saving.
for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => process.exit(0));
