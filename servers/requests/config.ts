// The request service's config file (spec.md §2): YAML, read once at start. A file that does not parse names the
// field and what it takes, and the service does not start. `${NAME}` placeholders take the environment's values first,
// so the token and API keys can come from the host's secrets instead of the file.
import { radarr } from "@catodi/radarr";
import { Connection, type Connector, Language, type MediaKind } from "@catodi/request";
import { sonarr } from "@catodi/sonarr";
import { createTidarr, musicBrainz } from "@catodi/tidarr";
import { z } from "zod";
import type { Backend } from "./service.ts";

const Name = z.union([z.string().min(1).max(200), z.int().transform(String)]);
const Path = z.string().regex(/^\//, "an absolute path").max(1024);

const BackendFields = z
  .object({
    type: z.enum(["radarr", "sonarr", "tidarr"]),
    /** Goes into every ref the host keeps (`movies:42`): change it and the host's processing requests turn gone. */
    name: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,29}$/, "lowercase letters, digits and dashes")
      .optional(),
    url: Connection.shape.url,
    /** Required except for Tidarr, which needs none when reached internally over http. */
    apiKey: z.string().min(1).max(256).optional(),
    /** Only requests in this language go here; absent: any language without a backend of its own. */
    language: Language.optional(),
    qualityProfile: Name.optional(),
    qualityProfile4k: Name.optional(),
    rootFolder: Path.optional(),
    tags: z.array(Name).max(20).default([]),
    pathMap: z
      .array(z.strictObject({ from: Path, to: Path }))
      .max(10)
      .default([]),
  })
  // The backend's own extra choices (Radarr's minimumAvailability, Sonarr's seriesType), checked against it below.
  .catchall(z.union([z.string().max(40), z.boolean()]));

export const Config = z.strictObject({
  token: z.string().min(32, "at least 32 characters (openssl rand -hex 32)").max(256),
  backends: z.array(BackendFields).min(1, "at least one backend").max(20),
});

/** The backends this service knows, by type; Tidarr names albums through MusicBrainz itself. */
export const ADAPTERS: Record<"radarr" | "sonarr" | "tidarr", (version: string) => Connector> = {
  radarr: () => radarr,
  sonarr: () => sonarr,
  tidarr: (version) => {
    const mb = musicBrainz({ userAgent: `CatodiRequests/${version} ( https://catodi.tv )` });
    return createTidarr(mb.resolve, mb.link);
  },
};

/** Backends that work without an API key (Tidarr without its own auth); the connector then sends none. */
const KEYLESS = new Set(["tidarr"]);

export class ConfigError extends Error {}

/** The text with every `${NAME}` outside comment lines replaced by the environment's value; an unset one is a ConfigError naming it. */
export function expandEnv(text: string, env: Record<string, string | undefined>): string {
  const unset = new Set<string>();
  const out = text
    .split("\n")
    .map((line) =>
      // A comment line may show a placeholder (a commented-out backend): it stays as it is.
      /^\s*#/.test(line)
        ? line
        : line.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
            const v = env[name];
            if (v === undefined || v === "") unset.add(name);
            return v ?? "";
          }),
    )
    .join("\n");
  // Names only: a value is a secret and never printed.
  if (unset.size) throw new ConfigError(`not set in the environment: ${[...unset].join(", ")}`);
  return out;
}

/** Parses the file's text into the token and the backends; a ConfigError says what is wrong, field by field. */
export function loadConfig(
  text: string,
  version = "dev",
  adapters = ADAPTERS,
  env: Record<string, string | undefined> = process.env,
): { token: string; backends: Backend[] } {
  let raw: unknown;
  const expanded = expandEnv(text, env);
  try {
    raw = Bun.YAML.parse(expanded);
  } catch (err) {
    throw new ConfigError(`not YAML: ${(err as Error).message}`);
  }
  const parsed = Config.safeParse(raw);
  if (!parsed.success)
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join(".") || "(file)"}: ${i.message}`).join("\n"));
  const backends: Backend[] = [];
  const routes = new Set<string>();
  for (const [i, b] of parsed.data.backends.entries()) {
    const {
      type,
      name = type,
      url,
      apiKey,
      language,
      qualityProfile,
      qualityProfile4k,
      rootFolder,
      tags,
      pathMap,
      ...extra
    } = b;
    const at = `backends.${i}`;
    if (backends.some((x) => x.name === name))
      throw new ConfigError(`${at}.name: "${name}" twice; give each backend of a type its own name`);
    if (!apiKey && !KEYLESS.has(type)) throw new ConfigError(`${at}.apiKey: required for ${type}`);
    const connector = adapters[type](version);
    const d = connector.describe();
    for (const kind of d.kinds) {
      const route = `${kind}/${language ?? "*"}`;
      if (routes.has(route))
        throw new ConfigError(`${at}: a second backend for ${kind} in ${language ?? "any language"}; set language`);
      routes.add(route);
    }
    const offered = new Map((connector.extraOptions ?? []).map((o) => [o.key, o.values]));
    for (const [key, value] of Object.entries(extra)) {
      const values = offered.get(key);
      if (!values) throw new ConfigError(`${at}.${key}: not a setting of ${type}`);
      if (!values.includes(String(value))) throw new ConfigError(`${at}.${key}: one of ${values.join(", ")}`);
    }
    backends.push({
      name,
      kinds: d.kinds as MediaKind[],
      language,
      connector,
      conn: { url, secret: apiKey ?? "" },
      config: { qualityProfile, qualityProfile4k, rootFolder, tags, pathMap, extra },
    });
  }
  return { token: parsed.data.token, backends };
}
