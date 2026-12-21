// Catodi Request Protocol (CRP), version 2 (spec.md, architecture §11): what a host (core/requests) and a request
// service (servers/requests) say to each other over HTTP (the wire shapes, crp-v2.schema.json), and the in-process
// `Connector` a service runs for each backend (connectors/radarr, connectors/sonarr, connectors/tidarr).
import { z } from "zod";

/** The one protocol number. Raise it on a breaking change; a version only gains optional fields and enum values (spec §7). */
export const CRP = 2;

// Forward compatibility (spec §7): inputs (host → connector) are strict; answers (connector → host) are plain
// objects, so unknown fields are dropped, and lists of enum values drop the values this host does not know.
const known = <T extends z.ZodType>(item: T, min = 0, max = 100) =>
  z.preprocess(
    (a) => (Array.isArray(a) ? a.filter((v) => item.safeParse(v).success) : a),
    z.array(item).min(min).max(max),
  );

// --- Subjects -----------------------------------------------------------------------------------------------------

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const N = "[1-9][0-9]{0,9}";

/** Every subject scheme CRP knows, with the media kind it names (null: the ID alone does not say). */
export const SCHEMES = {
  "tmdb:movie": { pattern: `tmdb:movie:${N}`, kind: "movie" },
  "tmdb:tv": { pattern: `tmdb:tv:${N}`, kind: "series" },
  "tvdb:series": { pattern: `tvdb:series:${N}`, kind: "series" },
  imdb: { pattern: "imdb:tt[0-9]{7,10}", kind: null },
  "mbid:release-group": { pattern: `mbid:release-group:${UUID}`, kind: "album" },
  "mbid:recording": { pattern: `mbid:recording:${UUID}`, kind: "track" },
  "mbid:artist": { pattern: `mbid:artist:${UUID}`, kind: "artist" },
} as const;
export type Scheme = keyof typeof SCHEMES;
export const Scheme = z.enum(Object.keys(SCHEMES) as [Scheme, ...Scheme[]]);

const SUBJECT = new RegExp(
  `^(${Object.values(SCHEMES)
    .map((s) => s.pattern)
    .join("|")})$`,
);

/** What is asked for, by a public ID: `tmdb:movie:603`, `tvdb:series:81189`, `imdb:tt0133093`. Lowercase only. */
export const Subject = z.string().max(80).regex(SUBJECT);
export type Subject = z.infer<typeof Subject>;

export const MediaKind = z.enum(["movie", "series", "album", "track", "artist"]);
export type MediaKind = z.infer<typeof MediaKind>;

/** The scheme of a subject, or null when it is not one. */
export function schemeOf(subject: string): Scheme | null {
  // Only the last part has no colon, so what comes before it is the scheme.
  return SUBJECT.test(subject) ? (subject.slice(0, subject.lastIndexOf(":")) as Scheme) : null;
}

/** The media kind a subject names, or null (not a subject, or an IMDb ID, which names movies and series alike). */
export function subjectKind(subject: string): MediaKind | null {
  const scheme = schemeOf(subject);
  return scheme ? SCHEMES[scheme].kind : null;
}

/** The subject first, then the other IDs the host knows for the same thing; a connector uses the first it supports. */
export const Subjects = z
  .array(Subject)
  .min(1)
  .max(5)
  .refine((s) => new Set(s).size === s.length, "no subject twice");

// --- Scope --------------------------------------------------------------------------------------------------------

/** One episode of a series, by its season and its number in that season. */
export const Episode = z.strictObject({ season: z.int().min(0).max(1000), episode: z.int().min(1).max(10000) });
export type Episode = z.infer<typeof Episode>;
const before = (a: Episode, b: Episode) => a.season < b.season || (a.season === b.season && a.episode < b.episode);

/** What an artist request asks for: every album there is, or only what comes out from now on. */
export const Releases = z.enum(["all", "new"]);
export type Releases = z.infer<typeof Releases>;

/** A BCP 47 base code (`de`, `pt-BR`). */
export const Language = z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/);

/**
 * Which part of the subject: some seasons (absent: all), single episodes (besides or instead of whole seasons),
 * an artist's releases. A host sends `episodes` and `releases` only to a connector
 * that lists them in `describe().scopes`.
 */
export const Scope = z
  .strictObject({
    seasons: z
      .array(z.int().min(0).max(1000))
      .min(1)
      .max(100)
      .refine((s) => s.every((n, i) => i === 0 || n > (s[i - 1] as number)), "ascending, no season twice")
      .optional(),
    episodes: z
      .array(Episode)
      .min(1)
      .max(500)
      .refine((e) => e.every((x, i) => i === 0 || before(e[i - 1] as Episode, x)), "ascending, no episode twice")
      .optional(),
    releases: Releases.optional(),
  })
  .refine(
    (s) => !s.episodes || !s.seasons || s.episodes.every((e) => !s.seasons?.includes(e.season)),
    "no episode of a season asked for whole",
  );
export type Scope = z.infer<typeof Scope>;

/** The scope fields a connector honours (`describe().scopes`). */
export const ScopeKey = z.enum(["seasons", "episodes", "releases"]);
export type ScopeKey = z.infer<typeof ScopeKey>;

// --- Phases -------------------------------------------------------------------------------------------------------

/** Where a submitted request is at the backend. Display only: the host's status never follows a phase. */
export const PhaseKind = z.enum(["queued", "searching", "downloading", "importing", "waiting", "not-found", "stalled"]);
const PhaseOf = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("queued") }),
  z.object({ kind: z.literal("searching") }),
  z.object({
    kind: z.literal("downloading"),
    pct: z.number().min(0).max(100),
    etaS: z.int().min(0).nullable(),
  }),
  z.object({ kind: z.literal("importing") }),
  z.object({ kind: z.literal("waiting"), releaseAt: z.iso.datetime().nullable() }),
  z.object({ kind: z.literal("not-found") }),
  z.object({ kind: z.literal("stalled"), reason: z.string().max(200) }),
]);
/** A phase kind this host does not know (a newer connector) reads as `queued` (spec §4). */
export const Phase = z.preprocess(
  (p) =>
    p && typeof p === "object" && "kind" in p && typeof p.kind === "string" && !PhaseKind.safeParse(p.kind).success
      ? { kind: "queued" }
      : p,
  PhaseOf,
);
export type Phase = z.infer<typeof PhaseOf>;
export type PhaseKind = z.infer<typeof PhaseKind>;

/** Where a request service (host side: its token) or a backend (in a service: its API key) is. The URL has no credentials, query or fragment; a path prefix is fine. */
export const Connection = z.strictObject({
  url: z
    .url({ protocol: /^https?$/ })
    .max(512)
    .refine((u) => !/[?#@]/.test(u.replace(/^https?:\/\//, "")), "no credentials, query or fragment"),
  secret: z.string().min(1).max(256),
});
export type Connection = z.infer<typeof Connection>;

// --- Calls --------------------------------------------------------------------------------------------------------

export const Describe = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  name: z.string().max(60),
  version: z.string().max(40),
  crp: z.literal(CRP),
  kinds: known(MediaKind, 1),
  subjectSchemes: known(Scheme, 1),
  capabilities: z.object({
    phases: known(PhaseKind),
    webhooks: z.boolean(),
    /** It answers `withdraw` (unmonitors what a cancelled request asked for). */
    withdraw: z.boolean(),
  }),
  /** The scope fields it honours; the host sends no other. */
  scopes: known(ScopeKey),
  /** The kinds a request may ask in 4K (`ServiceSubmit.quality`); absent or empty: none. */
  quality4k: known(MediaKind).optional(),
});
export type Describe = z.infer<typeof Describe>;

/** The scope fields of `scope` a service without them must not get (spec §2): empty when it may send it. */
export function unsupported(d: Pick<Describe, "scopes">, scope: Scope): ScopeKey[] {
  return ScopeKey.options.filter((k) => scope[k] !== undefined && !d.scopes.includes(k));
}

export const TestResult = z.object({ app: z.string().max(60), version: z.string().max(40) });
export type TestResult = z.infer<typeof TestResult>;

/** `externalRef` non-null: already added at the backend. An unknown subject is `not-found`. */
export const LookupResult = z.object({ externalRef: z.string().max(200).nullable() });
export type LookupResult = z.infer<typeof LookupResult>;

/**
 * HTTP `submit`: the subjects, the scope, `4k` for the 4K profile (else the normal one), and the host target's route
 * language, by which the service picks the backend. The options are the service's (its config file).
 */
export const ServiceSubmit = z.strictObject({
  subjects: Subjects,
  scope: Scope,
  quality: z.literal("4k").optional(),
  language: Language.optional(),
});
export type ServiceSubmit = z.infer<typeof ServiceSubmit>;

/**
 * HTTP (§3): the host target a call is for, so a service with several backends picks the one that serves
 * this kind in this language. Absent language: the host target takes any language.
 */
export const Route = z.strictObject({ kind: MediaKind, language: Language.optional() });
export type Route = z.infer<typeof Route>;

export const SubmitResult = z.object({ externalRef: z.string().min(1).max(200) });
export type SubmitResult = z.infer<typeof SubmitResult>;

export const StatusInput = z.strictObject({ externalRef: z.string().min(1).max(200), scope: Scope });
export type StatusInput = z.infer<typeof StatusInput>;

export const StatusResult = z.object({ phase: Phase, complete: z.boolean() });
export type StatusResult = z.infer<typeof StatusResult>;

/** A webhook delivery as the host received it: the parsed JSON body (no connector reads a header). */
export const Hook = z.strictObject({ body: z.unknown() });
export type Hook = z.infer<typeof Hook>;

/** HTTP inputs (§3): lookup in the route's language, and the hook calls with their route. */
export const LookupCall = z.strictObject({ subjects: Subjects, language: Language.optional() });
export type LookupCall = z.infer<typeof LookupCall>;
export const IngestCall = Route.extend({ hook: Hook });
export type IngestCall = z.infer<typeof IngestCall>;
export const HookCall = Route.extend({ url: z.url({ protocol: /^https?$/ }).max(1024) });
export type HookCall = z.infer<typeof HookCall>;

/** What a webhook tells the host. Paths are as the backend sees them; the host maps them (spec.md, path map). */
const SignalOf = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("file.imported"),
    path: z.string().min(1).max(4096),
    replaces: z.string().min(1).max(4096).nullable(),
  }),
  z.object({ type: z.literal("file.renamed"), from: z.string().max(4096), to: z.string().max(4096) }),
  z.object({ type: z.literal("file.deleted"), path: z.string().max(4096) }),
]);
/** One delivery's signals; a signal type this host does not know is dropped (spec §5). */
export const Signals = z.preprocess(
  (a) => (Array.isArray(a) ? a.filter((s) => !(s && typeof s === "object" && !SIGNAL_TYPES.has(s.type))) : a),
  z.array(SignalOf),
);
export const Signal = SignalOf;
export type Signal = z.infer<typeof SignalOf>;
const SIGNAL_TYPES = new Set<unknown>(SignalOf.options.map((o) => o.shape.type.value));

// --- Errors -------------------------------------------------------------------------------------------------------

/**
 * unauthorized: the secret is wrong. unreachable: network, timeout or a 5xx. invalid: the backend refused the
 * input. not-found: the backend's catalogue does not know the subject. gone: the externalRef is no longer there.
 * internal: a bug in the connector.
 */
export const ErrorCode = z.enum(["unauthorized", "unreachable", "invalid", "not-found", "gone", "internal"]);
export type ErrorCode = z.infer<typeof ErrorCode>;

/** The body of a failed call (HTTP binding) and what CrpError carries in process. Messages are for admins only. */
export const Problem = z.object({ code: ErrorCode, message: z.string().max(500) });
export type Problem = z.infer<typeof Problem>;

export class CrpError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CrpError";
  }
}

// --- In process: a connector inside a request service (never on the wire) ---------------------------------------

const Named = z.object({ id: z.string().max(64), name: z.string().max(200) });

/** What a backend offers to pick from when a target is set up (the admin form's lists). */
export const Choices = z.object({
  qualityProfiles: z.array(Named).max(200),
  rootFolders: z.array(z.object({ path: z.string().max(1024) })),
  tags: z.array(Named).max(500),
});
export type Choices = z.infer<typeof Choices>;

/** One more choice a connector needs (Radarr's minimum availability, Sonarr's series type): a key the request
 * service's config file may set, and its values. In process only; absent in the config: the connector's default. */
export type ExtraOption = { key: string; values: string[] };

/** What the admin picked for one target. IDs are the backend's, as strings. */
export const TargetOptions = z.strictObject({
  qualityProfile: z.string().max(64).nullable(),
  /** The profile for a request that asked for 4K; absent or null: the target offers no 4K. */
  qualityProfile4k: z.string().max(64).nullable().optional(),
  rootFolder: z.string().max(1024).nullable(),
  tags: z.array(z.string().max(64)).max(20),
  extra: z.record(z.string(), z.union([z.string().max(40), z.boolean()])),
});
export type TargetOptions = z.infer<typeof TargetOptions>;

/** `submit` as a connector takes it: the service's options for the backend instead of the route. */
export const SubmitInput = ServiceSubmit.omit({ language: true }).extend({ options: TargetOptions });
export type SubmitInput = z.infer<typeof SubmitInput>;

// --- The connector ------------------------------------------------------------------------------------------------

/**
 * A connector, in process inside a request service (spec §3.1). Every call may throw a CrpError; anything else counts
 * as `internal`. It gives each backend call 20 s.
 */
export interface Connector {
  describe(): Describe;
  /** The extra keys the service's config file may set for this backend. */
  extraOptions?: ExtraOption[];
  test(conn: Connection): Promise<TestResult>;
  options(conn: Connection): Promise<Choices>;
  lookup(conn: Connection, subjects: Subject[]): Promise<LookupResult>;
  submit(conn: Connection, input: SubmitInput): Promise<SubmitResult>;
  status(conn: Connection, input: StatusInput): Promise<StatusResult>;
  ingest?(conn: Connection, hook: Hook): Promise<Signal[]>;
  /** Sets up the backend's webhook to `url` (one entry named "Catodi", made or updated, never twice). */
  connectHook?(conn: Connection, url: string): Promise<void>;
  /**
   * Unmonitors what `scope` asked for at `externalRef` (a cancelled request). Never deletes a file, never removes
   * the item, never changes the backend's settings; a ref it no longer has is nothing to do.
   */
  withdraw?(conn: Connection, input: StatusInput): Promise<void>;
  /** Removes that "Catodi" entry only; nothing else the backend notifies. */
  disconnectHook?(conn: Connection): Promise<void>;
}

/** Every wire shape (the HTTP binding, spec §3), by name, for the JSON Schema file (schema.ts). */
export const SHAPES = {
  Subject,
  Episode,
  Scope,
  Phase,
  Describe,
  TestResult,
  LookupResult,
  ServiceSubmit,
  Route,
  LookupCall,
  IngestCall,
  HookCall,
  SubmitResult,
  StatusInput,
  StatusResult,
  Hook,
  Signal,
  Signals,
  Problem,
} as const;
