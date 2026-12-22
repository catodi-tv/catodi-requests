// The reference fake request service (architecture §11): an in-memory CRP service for host tests, behind
// `serveCrp`. Its catalogue is given, `stage`/`finish` move an item along, and `hook` builds the webhook body its
// `ingest` turns into a `file.imported` signal (paths as the host sees them: no path map). Never a real backend.
import type { Service } from "./http.ts";
import { CrpError, type MediaKind, type Phase, PhaseKind, type Scope, type Subject, subjectKind } from "./index.ts";

export type FakeTitle = { name: string; year: number | null; seasons?: number[] };
type Item = { ref: string; subjects: Subject[]; scope: Scope; phase: Phase; complete: boolean };

export function createFakeService(opts: {
  /** By subject; any of a request's subjects finds it. */
  catalogue: Record<string, FakeTitle>;
  kinds: MediaKind[];
  webhooks?: boolean;
  /** `test` answers `unauthorized`, as a service whose backend key is wrong. */
  wrongKey?: boolean;
}) {
  const name = "Fake requests";
  const webhooks = opts.webhooks ?? true;
  const items: Item[] = [];
  const calls: { call: keyof Service; input: unknown }[] = [];
  const title = (subjects: Subject[]) => {
    const t = subjects.map((s) => opts.catalogue[s]).find(Boolean);
    if (!t) throw new CrpError("not-found", `${name}: unknown ${subjects[0]}`);
    return t;
  };
  const held = (subjects: Subject[]) => items.find((i) => i.subjects.some((s) => subjects.includes(s)));
  const byRef = (ref: string) => {
    const i = items.find((x) => x.ref === ref);
    if (!i) throw new CrpError("gone", `${name}: no ${ref}`);
    return i;
  };
  const hooks = async () => {
    if (!webhooks) throw new CrpError("invalid", `${name}: sends no webhooks`);
  };
  const log = <T>(call: keyof Service, input: T) => void calls.push({ call, input });

  const service: Service = {
    describe: () => ({
      id: "fake-requests",
      name,
      version: "fake",
      crp: 2,
      kinds: opts.kinds,
      subjectSchemes: ["tmdb:movie", "tmdb:tv", "tvdb:series", "imdb", "mbid:release-group"],
      capabilities: {
        phases: PhaseKind.options,
        webhooks,
        withdraw: true,
      },
      scopes: opts.kinds.includes("series") ? ["seasons"] : [],
      quality4k: [],
    }),
    async test() {
      log("test", {});
      if (opts.wrongKey) throw new CrpError("unauthorized", `${name}: the backend refused its key`);
      return { app: name, version: "fake" };
    },
    async lookup(input) {
      log("lookup", input);
      title(input.subjects);
      const i = held(input.subjects);
      return { externalRef: i?.ref ?? null };
    },
    async submit(input) {
      log("submit", input);
      title(input.subjects);
      if (!subjectKind(input.subjects[0] ?? "")) throw new CrpError("invalid", "the first subject names no kind");
      const i = held(input.subjects);
      if (i) return { externalRef: i.ref };
      const ref = `fake:${items.length + 1}`;
      items.push({ ref, subjects: input.subjects, scope: input.scope, phase: { kind: "searching" }, complete: false });
      return { externalRef: ref };
    },
    async status(input) {
      log("status", input);
      const i = byRef(input.externalRef);
      return { phase: i.phase, complete: i.complete };
    },
    async withdraw(input) {
      log("withdraw", input);
    },
    async ingest(input) {
      log("ingest", input);
      const b = input.hook.body as { externalRef: string; path: string };
      byRef(b.externalRef);
      return [{ type: "file.imported", path: b.path, replaces: null }];
    },
    connectHook: async (input) => {
      log("connectHook", input);
      return hooks();
    },
    disconnectHook: async (input) => {
      log("disconnectHook", input);
      return hooks();
    },
  };

  return {
    service,
    items,
    calls,
    /** The item for a subject, once submitted. */
    item: (subject: Subject) => {
      const i = held([subject]);
      if (!i) throw new Error(`${name} holds no ${subject}`);
      return i;
    },
    stage(ref: string, phase: Phase) {
      byRef(ref).phase = phase;
    },
    finish(ref: string) {
      byRef(ref).complete = true;
    },
    /** The webhook body the backend posts to the host's hook URL when a file of `ref` lands at `path`. */
    hook: (ref: string, path: string) => ({ externalRef: ref, path }),
  };
}
export type FakeService = ReturnType<typeof createFakeService>;
