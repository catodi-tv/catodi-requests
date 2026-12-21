// The request service (spec.md): the backends of one config file behind one CRP endpoint. A call goes to the backend
// that serves the kind in the language (the route); its options come from the config (names resolved at the
// backend), its refs carry the backend's name (`movies:42`) so `status` finds it again, and webhook paths are mapped
// to the host's folders.
import {
  type Connection,
  type Connector,
  CrpError,
  type Describe,
  type MediaKind,
  type Route,
  type Signal,
  subjectKind,
  type TargetOptions,
} from "@catodi/request";
import type { Service } from "@catodi/request/http";

/** One backend's settings from the config file (config.ts): names or IDs, as the admin wrote them. */
export type BackendConfig = {
  qualityProfile?: string;
  qualityProfile4k?: string;
  rootFolder?: string;
  tags: string[];
  pathMap: { from: string; to: string }[];
  extra: Record<string, string | boolean>;
};

export type Backend = {
  name: string;
  kinds: MediaKind[];
  /** Only requests in this language; undefined: any language without a backend of its own. */
  language?: string;
  connector: Connector;
  conn: Connection;
  config: BackendConfig;
};

/**
 * The backend for a route: the one of the kind in exactly that language, else the kind's any-language one, else
 * (a host target of any language) the kind's only backend.
 */
export function route(backends: Backend[], { kind, language }: Route): Backend {
  const of = backends.filter((b) => b.kinds.includes(kind));
  const hit =
    of.find((b) => language && b.language === language) ??
    of.find((b) => !b.language) ??
    (!language && of.length === 1 ? of[0] : undefined);
  if (!hit) throw new CrpError("invalid", `no backend here serves ${kind}${language ? ` in ${language}` : ""}`);
  return hit;
}

const uniq = <T>(xs: T[]) => [...new Set(xs)];
const strip = (p: string) => p.replace(/\/+$/, "");

/** A backend path as the host sees it, through the path map (longest `from` wins); unmapped paths stay as they are. */
export function mapPath(path: string, map: BackendConfig["pathMap"]): string {
  const hit = map
    .filter((m) => path === strip(m.from) || path.startsWith(`${strip(m.from)}/`))
    .sort((a, b) => b.from.length - a.from.length)[0];
  return hit ? strip(hit.to) + path.slice(strip(hit.from).length) : path;
}

/** The backend's choices for the config's names: IDs for profiles and tags, the path for the root folder. */
export async function optionsOf(b: Backend): Promise<TargetOptions> {
  const c = b.config;
  const named = c.qualityProfile || c.qualityProfile4k || c.rootFolder || c.tags.length;
  const ch = named ? await b.connector.options(b.conn) : null;
  const norm = (s: string) => strip(s).toLowerCase();
  const pick = (items: { id: string; name: string }[] | undefined, want: string | undefined, what: string) => {
    if (!want) return null;
    const hit = items?.find((x) => norm(x.id) === norm(want) || norm(x.name) === norm(want));
    if (!hit)
      throw new CrpError(
        "invalid",
        `${b.name}: no ${what} "${want}" (it has: ${(items ?? []).map((x) => x.name).join(", ")})`.slice(0, 400),
      );
    return hit.id;
  };
  const roots = ch?.rootFolders.map((r) => ({ id: r.path, name: r.path }));
  return {
    qualityProfile: pick(ch?.qualityProfiles, c.qualityProfile, "quality profile"),
    qualityProfile4k: pick(ch?.qualityProfiles, c.qualityProfile4k, "quality profile"),
    rootFolder: pick(roots, c.rootFolder, "root folder"),
    tags: c.tags.map((t) => pick(ch?.tags, t, "tag") as string),
    extra: c.extra,
  };
}

/**
 * A backend's error with its name in front, so the admin knows which one (messages are for admins, CRP §6). The
 * message reaches the host's admin screens, so the backend's key is cut out should a backend ever echo it.
 */
async function named<T>(b: Backend, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof CrpError)) throw err;
    const msg = b.conn.secret ? err.message.replaceAll(b.conn.secret, "[key]") : err.message;
    throw new CrpError(err.code, msg.startsWith(`${b.name}:`) ? msg : `${b.name}: ${msg}`);
  }
}

export function createService(backends: Backend[], version: string): Service {
  const described = backends.map((b) => ({ b, d: b.connector.describe() }));
  const wrap = (b: Backend, ref: string | null) => (ref === null ? null : `${b.name}:${ref}`);
  const kindOf = (subjects: string[]) => {
    const kind = subjectKind(subjects[0] ?? "");
    if (!kind) throw new CrpError("invalid", "the first subject names no kind");
    return kind;
  };

  function byRef(ref: string) {
    const at = ref.indexOf(":");
    const b = at < 1 ? undefined : backends.find((x) => x.name === ref.slice(0, at));
    if (!b) throw new CrpError("gone", `no backend here holds ${ref}`);
    return { b, ref: ref.slice(at + 1) };
  }

  /** The routed backend's webhook calls; `invalid` when it sends none (Tidarr). */
  function hooked(r: Route) {
    const b = route(backends, r);
    if (!b.connector.describe().capabilities.webhooks || !b.connector.connectHook || !b.connector.disconnectHook)
      throw new CrpError("invalid", `${b.name}: sends no webhooks`);
    return b;
  }

  const describe: Describe = {
    id: "catodi-requests",
    name: "Catodi requests",
    version,
    crp: 2,
    kinds: uniq(described.flatMap((x) => x.d.kinds)),
    subjectSchemes: uniq(described.flatMap((x) => x.d.subjectSchemes)),
    capabilities: {
      phases: uniq(described.flatMap((x) => x.d.capabilities.phases)),
      webhooks: described.some((x) => x.d.capabilities.webhooks),
      withdraw: described.some((x) => x.d.capabilities.withdraw),
    },
    scopes: uniq(described.flatMap((x) => x.d.scopes)),
    // ponytail: per kind, not per language; a 4K profile on one language's backend offers 4K for the kind.
    quality4k: uniq(described.flatMap((x) => (x.b.config.qualityProfile4k ? x.d.kinds : ([] as MediaKind[])))),
  };

  return {
    describe: () => describe,

    /** The backend the target's route reaches (as lookup and submit will) answers with its key, and has its names. */
    async test(r) {
      const b = route(backends, r);
      await named(b, async () => {
        await b.connector.test(b.conn);
        await optionsOf(b);
      });
      return { app: "Catodi requests", version };
    },

    async lookup({ subjects, language }) {
      const b = route(backends, { kind: kindOf(subjects), language });
      const r = await named(b, () => b.connector.lookup(b.conn, subjects));
      return { ...r, externalRef: wrap(b, r.externalRef) };
    },

    async submit(input) {
      // The target's route, like lookup and the hooks.
      const b = route(backends, { kind: kindOf(input.subjects), language: input.language });
      return named(b, async () => {
        const { quality, language: _route, ...rest } = input;
        if (quality && !b.config.qualityProfile4k) throw new CrpError("invalid", "no 4K quality profile here");
        const r = await b.connector.submit(b.conn, {
          ...rest,
          options: await optionsOf(b),
          ...(quality ? { quality } : {}),
        });
        return { externalRef: wrap(b, r.externalRef) as string };
      });
    },

    async status({ externalRef, scope }) {
      const { b, ref } = byRef(externalRef);
      return named(b, () => b.connector.status(b.conn, { externalRef: ref, scope }));
    },

    /** Unmonitors at the backend the ref names; `invalid` for one that cannot (Tidarr). */
    async withdraw({ externalRef, scope }) {
      const { b, ref } = byRef(externalRef);
      if (!b.connector.withdraw) throw new CrpError("invalid", `${b.name}: cannot withdraw`);
      await named(b, async () => b.connector.withdraw?.(b.conn, { externalRef: ref, scope }));
    },

    /** One delivery from the routed backend (the host's target URL is set up there only); paths mapped to the host's. */
    async ingest({ hook, ...r }) {
      const b = route(backends, r);
      const signals = (await named(b, async () => (await b.connector.ingest?.(b.conn, hook)) ?? [])) as Signal[];
      const m = (p: string) => mapPath(p, b.config.pathMap);
      return signals.map(
        (s): Signal =>
          s.type === "file.imported"
            ? { ...s, path: m(s.path), replaces: s.replaces && m(s.replaces) }
            : s.type === "file.renamed"
              ? { ...s, from: m(s.from), to: m(s.to) }
              : { ...s, path: m(s.path) },
      );
    },

    async connectHook({ url, ...r }) {
      const b = hooked(r);
      await named(b, async () => b.connector.connectHook?.(b.conn, url));
    },

    async disconnectHook(r) {
      const b = hooked(r);
      await named(b, async () => b.connector.disconnectHook?.(b.conn));
    },
  };
}
