// The CRP conformance suite (spec.md §8): one set of bun tests any request service runs over HTTP. With a backend
// fake behind it (servers/requests' `conformance.test.ts`, one Harness per backend kind) the harness also moves items
// (`step`, `remove`) and counts adds; black-box against a running service it leaves them out and those checks are
// skipped. Every answer is checked with the protocol's schemas, as the host would.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Call, callService } from "../http.ts";
import {
  type Connection,
  CRP,
  CrpError,
  Describe,
  type ErrorCode,
  type Hook,
  LookupResult,
  type PhaseKind,
  type Scope,
  type ScopeKey,
  Signals,
  StatusResult,
  type Subject,
  SubmitResult,
  subjectKind,
  TestResult,
} from "../index.ts";

/** A request service running in front of a backend fake, which the suite drives over HTTP. */
export type Backend = {
  /** Reaches the service with the right token. */
  conn: Connection;
  /** The backend's own key, which must never show up in a URL the backend was called with. */
  key?: string;
  /** A title the fake's catalogue knows and has not added yet (the host's subject order). */
  subjects: Subject[];
  /** A title the fake does not know. */
  unknown: Subject[];
  scope: Scope;
  /** How many adds the backend has seen; absent (black-box): not counted. */
  adds?(): number;
  /** Every URL (path and query) the backend was called with; absent (black-box): not checked. */
  urls?(): string[];
  /** The walk: each step puts the fake's item for `ref` where the service should report that phase, or complete. */
  walk?: (PhaseKind | "complete")[];
  /** `ref` as the service answered it; absent (black-box): no walk. */
  step?(ref: string, to: PhaseKind | "complete"): void;
  /** Deletes the item at the backend; absent (black-box): no `gone` check. */
  remove?(ref: string): void;
  /** One webhook delivery as the backend would send it for the item; `other`: an event the host does not use. */
  hook(ref: string, event: "imported" | "renamed" | "deleted" | "other"): Hook;
  /**
   * one more request per further kind and scope field the service lists (a track, an artist, single
   * episodes, new releases only), each a title the fake knows and has not added. Every kind in `describe().kinds`
   * and every key of `scopes` must appear in the main request or a case.
   */
  cases?: { subjects: Subject[]; scope: Scope }[];
  close(): void | Promise<void>;
};

export type Harness = { name: string; start(): Backend | Promise<Backend> };

async function code(p: Promise<unknown>): Promise<ErrorCode | "none"> {
  try {
    await p;
    return "none";
  } catch (err) {
    return err instanceof CrpError ? err.code : "internal";
  }
}

/** A URL nothing listens on. */
function closedPort(): string {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const url = `http://127.0.0.1:${s.port}`;
  s.stop(true);
  return url;
}

export function conformance({ name, start }: Harness) {
  describe(`CRP conformance over HTTP: ${name}`, () => {
    let b: Backend;
    let d: Describe;
    let ref = "";
    const call = (c: Call, body: unknown = {}, conn: Connection = b.conn) => callService(conn, c, body);
    beforeAll(async () => {
      b = await start();
      d = Describe.parse(await call("describe"));
    });
    afterAll(async () => b.close());

    test("describe parses and speaks this CRP version", () => {
      expect(d.crp).toBe(CRP);
    });

    test("test: the right token passes, a wrong one is unauthorized, a closed port unreachable", async () => {
      const route = { kind: subjectKind(b.subjects[0] ?? "") };
      TestResult.parse(await call("test", route));
      expect(await code(call("test", route, { ...b.conn, secret: "wrong-token-0000" }))).toBe("unauthorized");
      expect(await code(call("test", route, { ...b.conn, url: closedPort() }))).toBe("unreachable");
      expect(await code(call("lookup", { subjects: ["nonsense"] }))).toBe("invalid");
    });

    test("lookup finds a known title, not-found for an unknown one", async () => {
      const hit = LookupResult.parse(await call("lookup", { subjects: b.subjects }));
      expect(hit).toMatchObject({ externalRef: null });
      expect(await code(call("lookup", { subjects: b.unknown }))).toBe("not-found");
    });

    test("submit twice: the same ref and one add", async () => {
      const input = { subjects: b.subjects, scope: b.scope };
      ref = SubmitResult.parse(await call("submit", input)).externalRef;
      expect(SubmitResult.parse(await call("submit", input)).externalRef).toBe(ref);
      if (b.adds) expect(b.adds()).toBe(1);
      expect(LookupResult.parse(await call("lookup", { subjects: b.subjects })).externalRef).toBe(ref);
    });

    test("status answers; with a fake, it walks the phases and reports complete", async () => {
      StatusResult.parse(await call("status", { externalRef: ref, scope: b.scope }));
      const { walk, step } = b;
      if (!walk || !step) return;
      for (const kind of d.capabilities.phases) expect(walk).toContain(kind);
      expect(walk).toContain("complete");
      for (const to of walk) {
        step(ref, to);
        const s = StatusResult.parse(await call("status", { externalRef: ref, scope: b.scope }));
        if (to === "complete") expect(s.complete).toBe(true);
        else expect({ to, kind: s.phase.kind, complete: s.complete }).toEqual({ to, kind: to, complete: false });
      }
    });

    test("ingest: import, rename and delete become the three signals (with webhooks)", async () => {
      if (!d.capabilities.webhooks) return;
      const kind = subjectKind(b.subjects[0] ?? "");
      if (!kind) throw new Error("the main subject names no kind");
      const signals = async (e: Parameters<Backend["hook"]>[1]) =>
        Signals.parse(await call("ingest", { kind, hook: b.hook(ref, e) }));
      const [imported] = await signals("imported");
      expect(imported?.type).toBe("file.imported");
      expect((await signals("renamed"))[0]?.type).toBe("file.renamed");
      expect((await signals("deleted"))[0]?.type).toBe("file.deleted");
      expect(await signals("other")).toEqual([]);
    });

    test("withdraw answers and leaves the ref there (with capabilities.withdraw)", async () => {
      if (!d.capabilities.withdraw) return;
      expect(await call("withdraw", { externalRef: ref, scope: b.scope })).toEqual({});
      StatusResult.parse(await call("status", { externalRef: ref, scope: b.scope }));
    });

    test("a removed ref is gone", async () => {
      if (!b.remove) return;
      b.remove(ref);
      expect(await code(call("status", { externalRef: ref, scope: b.scope }))).toBe("gone");
    });

    test("every kind and scope it lists is exercised", () => {
      const all = [{ subjects: b.subjects, scope: b.scope }, ...(b.cases ?? [])];
      for (const kind of d.kinds) expect(all.some((x) => subjectKind(x.subjects[0] ?? "") === kind)).toBe(true);
      const keys = (s: Scope) => Object.keys(s) as (keyof Scope)[];
      for (const key of d.scopes)
        if (key !== "seasons" || d.kinds.includes("series"))
          expect({ key, used: all.some((x) => keys(x.scope).includes(key)) }).toEqual({ key, used: true });
      // A scope field it does not list is never part of its cases (the host never sends one).
      for (const x of all) for (const k of keys(x.scope)) expect(d.scopes).toContain(k as ScopeKey);
    });

    test("each further case: found, submitted once, walked to complete", async () => {
      for (const [i, x] of (b.cases ?? []).entries()) {
        expect(LookupResult.parse(await call("lookup", { subjects: x.subjects }))).toMatchObject({
          externalRef: null,
        });
        const input = { subjects: x.subjects, scope: x.scope };
        const before = b.adds?.();
        const r = SubmitResult.parse(await call("submit", input)).externalRef;
        expect(SubmitResult.parse(await call("submit", input)).externalRef).toBe(r);
        if (b.adds) expect(b.adds()).toBe((before ?? 0) + 1);
        StatusResult.parse(await call("status", { externalRef: r, scope: x.scope }));
        if (!b.step) continue;
        b.step(r, "complete");
        expect(StatusResult.parse(await call("status", { externalRef: r, scope: x.scope })).complete).toBe(true);
      }
    });

    test("no call put the backend's key in a URL", () => {
      const { urls, key } = b;
      if (!urls || !key) return;
      expect(urls().length).toBeGreaterThan(0);
      for (const u of urls()) expect(u).not.toContain(key);
    });
  });
}
