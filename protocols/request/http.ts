// The CRP HTTP binding (spec.md §3): `POST {base}/crp/v2/{call}` with a JSON body and `Authorization: Bearer <token>`;
// a failed call is a non-2xx answer with a `Problem { code, message }` body. `callService` is the host's side,
// `serveCrp` a request service's (connectors/service): auth, inputs, errors; the service answers the calls.
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  type Connection,
  CrpError,
  type Describe,
  type ErrorCode,
  HookCall,
  IngestCall,
  LookupCall,
  type LookupResult,
  Problem,
  Route,
  ServiceSubmit,
  type Signal,
  StatusInput,
  type StatusResult,
  type SubmitResult,
  type TestResult,
} from "./index.ts";

/** Every call's input, by name. `describe` takes `{}`; there is no `options` (the service holds them). */
export const CALLS = {
  describe: z.strictObject({}),
  test: Route,
  lookup: LookupCall,
  submit: ServiceSubmit,
  status: StatusInput,
  withdraw: StatusInput,
  ingest: IngestCall,
  connectHook: HookCall,
  disconnectHook: Route,
} as const;
export type Call = keyof typeof CALLS;

/** A request service: what answers the calls behind `serveCrp`. Every call may throw a CrpError. */
export type Service = {
  describe(): Describe | Promise<Describe>;
  /** The backend this route reaches answers with its key, and the config's names exist there. */
  test(input: Route): Promise<TestResult>;
  lookup(input: LookupCall): Promise<LookupResult>;
  submit(input: ServiceSubmit): Promise<SubmitResult>;
  status(input: StatusInput): Promise<StatusResult>;
  /** Unmonitors what a cancelled request asked for (`capabilities.withdraw`); never deletes or removes anything. */
  withdraw(input: StatusInput): Promise<void>;
  ingest(input: IngestCall): Promise<Signal[]>;
  connectHook(input: HookCall): Promise<void>;
  disconnectHook(input: Route): Promise<void>;
};

/** §3: at most 10 MB read per answer; a hook body is at most 1 MB at the host, so 2 MB in covers every input. */
const MAX_ANSWER = 10 * 1024 * 1024;
export const MAX_INPUT = 2 * 1024 * 1024;
export const CALL_MS = 20_000;

/** A body as text, counted while it streams (a chunked body has no length): null once it passes `max` bytes. */
export async function readCapped(body: ReadableStream<Uint8Array> | null, max: number): Promise<string | null> {
  if (!body) return "";
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const chunk of body) {
    n += chunk.byteLength;
    if (n > max) {
      await body.cancel().catch(() => {});
      return null;
    }
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString("utf8");
}

const STATUS: Record<ErrorCode, number> = {
  invalid: 400,
  unauthorized: 401,
  "not-found": 404,
  gone: 410,
  internal: 500,
  unreachable: 502,
};

/**
 * One call to a request service (the host's side). Throws a CrpError: the service's Problem, `unauthorized` for a
 * 401/403 without one, `unreachable` for the network, a timeout or a 5xx without one, `internal` for the rest. The
 * answer is returned unparsed: the host validates it with the call's schema. No redirects; the token only in a header.
 */
export async function callService(
  conn: Connection,
  call: Call,
  body: unknown = {},
  opts: { fetch?: typeof fetch; ms?: number } = {},
): Promise<unknown> {
  let res: Response;
  try {
    res = await (opts.fetch ?? fetch)(`${conn.url.replace(/\/+$/, "")}/crp/v2/${call}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${conn.secret}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(opts.ms ?? CALL_MS),
    });
  } catch {
    throw new CrpError("unreachable", `no answer from the request service (${call})`);
  }
  if (Number(res.headers.get("content-length")) > MAX_ANSWER)
    throw new CrpError("internal", "the answer is over 10 MB");
  let text: string | null;
  try {
    text = await readCapped(res.body, MAX_ANSWER);
  } catch {
    throw new CrpError("unreachable", `the request service broke off (${call})`);
  }
  if (text === null) throw new CrpError("internal", "the answer is over 10 MB");
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (res.ok) return json;
  const p = Problem.safeParse(json);
  if (p.success) throw new CrpError(p.data.code, p.data.message);
  if (res.status === 401 || res.status === 403) throw new CrpError("unauthorized", "the service refused the token");
  if (res.status >= 500) throw new CrpError("unreachable", `the request service failed (${res.status})`);
  // An unknown error code (a newer service) also lands here: internal (§7).
  throw new CrpError("internal", `the request service answered ${res.status} (${call})`);
}

const problem = (code: ErrorCode, message: string) =>
  Response.json({ code, message: message.slice(0, 500) } satisfies Problem, { status: STATUS[code] });

/**
 * The service side: a fetch handler for `POST /crp/v2/{call}`. A wrong or missing token is 401 before anything is
 * read; an input that does not parse is `invalid`; a CrpError becomes its Problem, anything else `internal`.
 */
export function serveCrp(opts: { token: string; service: Service; log?: (msg: string, data: object) => void }) {
  const want = Buffer.from(`Bearer ${opts.token}`);
  return async (req: Request): Promise<Response> => {
    const call = new URL(req.url).pathname.match(/^\/crp\/v2\/([a-zA-Z]+)$/)?.[1];
    if (!call || !Object.hasOwn(CALLS, call)) return problem("not-found", "no such call");
    if (req.method !== "POST") return problem("invalid", "POST only");
    const got = Buffer.from(req.headers.get("authorization") ?? "");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return problem("unauthorized", "wrong token");
    if (Number(req.headers.get("content-length")) > MAX_INPUT) return problem("invalid", "the body is over 2 MB");
    let body: unknown;
    try {
      const text = await readCapped(req.body, MAX_INPUT);
      if (text === null) return problem("invalid", "the body is over 2 MB");
      body = text ? JSON.parse(text) : {};
    } catch {
      return problem("invalid", "the body is not JSON");
    }
    const input = CALLS[call as Call].safeParse(body);
    if (!input.success) return problem("invalid", `the ${call} input does not parse`);
    const s = opts.service;
    try {
      const i = input.data as never;
      const answer = await {
        describe: () => s.describe(),
        test: () => s.test(i),
        lookup: () => s.lookup(i),
        submit: () => s.submit(i),
        status: () => s.status(i),
        withdraw: async () => (await s.withdraw(i), {}),
        ingest: () => s.ingest(i),
        connectHook: async () => (await s.connectHook(i), {}),
        disconnectHook: async () => (await s.disconnectHook(i), {}),
      }[call as Call]();
      return Response.json(answer);
    } catch (err) {
      if (err instanceof CrpError) {
        // A refusal the admin may need to fix (a name the backend lacks); not-found and gone are everyday answers.
        if (err.code !== "not-found" && err.code !== "gone")
          opts.log?.("request service call refused", { call, code: err.code, message: err.message });
        return problem(err.code, err.message);
      }
      opts.log?.("request service call failed", { call, err: String(err) });
      return problem("internal", "the request service failed");
    }
  };
}
