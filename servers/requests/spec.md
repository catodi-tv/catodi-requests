# Request service

The request backends outside the Catodi servers. One small Bun process
(`servers/requests`, image `ghcr.io/catodi-tv/catodi-requests`) that speaks CRP over HTTP
(`protocols/request/spec.md` §3) to Catodi or Catodi Music and runs the existing connectors (`connectors/radarr`,
`connectors/sonarr`, `connectors/tidarr`) against the household's download apps. The Catodi servers contain no
backend code and name no backend.

## 1. Two services, one image

| Compose service | Next to | Config holds |
|---|---|---|
| `requests-arr` | Catodi ([`deploy/compose.yaml`](https://github.com/catodi-tv/catodi/blob/main/deploy/compose.yaml)) | Radarr and Sonarr |
| `requests-tidarr` | Catodi Music ([`deploy/compose.music.yaml`](https://github.com/catodi-tv/catodi/blob/main/deploy/compose.music.yaml)) | Tidarr |

Same image; the config file decides. Port 8780, `GET /health` for the container check. Without connectors the
household runs no service and the apps show no request button ([core/requests spec](https://github.com/catodi-tv/catodi/blob/main/core/requests/spec.md) §3).

## 2. The config file

YAML, mounted read-only at `/config/requests.yaml` (or the path given as the first argument). Read once at start;
a file that does not parse stops the service with one line per field (`backends.1.rootFolder: an absolute path`).
No admin UI and no other setting: a change is an edit and a restart. Example: `requests.example.yaml`.

Before parsing, every `${NAME}` in the file (outside comment lines) is replaced by the service's environment variable `NAME` (as text;
quote the field when a value holds YAML characters), so the token and the API keys can come from the host's secrets
and the file holds none. An unset or empty variable stops the service with its name (`not set in the environment:
RADARR_API_KEY`); values are never printed.

```yaml
token: ${REQUESTS_TOKEN}       # openssl rand -hex 32; what the admin types on Catodi's token page; at least 32 characters
backends:
  - type: radarr                # radarr | sonarr | tidarr
    name: movies                # optional, default the type; goes into every ref (`movies:42`)
    url: http://radarr:7878
    apiKey: ${RADARR_API_KEY}   # `${NAME}`: from the environment (above); optional for tidarr (none: no header)
    language: de                # optional: only requests in this language; absent: any language
    qualityProfile: HD-1080p    # name or ID, as the backend shows it; absent: its first
    qualityProfile4k: Ultra-HD  # optional: offers 4K for this backend's kinds
    rootFolder: /movies         # absent: its first
    tags: [catodi]              # names or IDs
    pathMap:                    # backend folder → the same folder under the Catodi server's /media
      - { from: /movies, to: /media/movies }
    minimumAvailability: released   # the connector's extra options (Radarr; Sonarr: seriesType)
```

Checked at start: the token's length, an `apiKey` for every backend but Tidarr (reached internally over http it
needs none, and then gets no `X-Api-Key` header), each field's shape, a known `type`, unique names, at most one backend per kind
and language (else: "set language"), and every extra key and value against the connector's `extraOptions`. Names
(profiles, root folder, tags) are checked at the backend on every `test` and `submit`: a name it lacks is `invalid`
with the names it has, prefixed by the backend's name.

## 3. Routing

Every call is for one host target: a kind and a language (`Route`, CRP §3). The service picks the backend that
serves the kind in exactly that language, else its any-language backend, else (a target of any language) the kind's
only backend; none is `invalid` ("no backend here serves movie in fr"). `lookup` and `submit` route by the first
subject's kind and the target's language (the call's `language`, never `scope.language`), so lookup, submit, 4K
and webhooks of one target always reach the same backend; `status` and `withdraw` by the backend name in the ref (`withdraw` is `invalid` for a backend without it, Tidarr); `ingest`,
`connectHook` and `disconnectHook` by the route the host sends. Per-language backends need one host target per
language. Errors from a backend carry its name in front (`movies: …`).

`submit` with `quality: "4k"` to a backend without `qualityProfile4k` is `invalid` (never added in HD).
`describe` joins the backends: their kinds, schemes, scopes, phases and capabilities (`webhooks` when any backend
has them), `quality4k` = the kinds of backends with a 4K profile. `test` routes like `lookup` and tests only that
backend and its names, so a target whose calls could not be routed fails its test too. ponytail: one 4K flag per kind, not per language; split the services if a household needs it.

## 4. Webhooks

The backend posts to Catodi's per-target hook URL (connectHook makes that one "Catodi" entry at the routed backend,
never at another). Catodi checks the hook secret and hands the delivery to `ingest` with the target's route; the
service reads it with that backend's connector and maps every path through its `pathMap` (longest `from` wins;
unmapped paths stay), so Catodi gets its own paths. Tidarr sends none: Catodi's sync job scans the target's
libraries once a request reports complete.

## 5. Security

The token only in `Authorization: Bearer`, compared in constant time; a wrong or missing one is 401 before the body
is read. Inputs are strict and at most 2 MB. API keys stay in the file and go only in a header to their backend
(the connectors' rule); never in an answer, a log line or an error. Logs: one JSON line per failed call (the call
and the error, never the body; a backend's key is cut out of every message, and `not-found` and `gone`, everyday
answers, are not logged).

## 6. Tests

`service.test.ts`: the config file (good, and each refusal names its field), routing, path maps, names resolved at
the fake Radarr, refs, ingest and connectHook going to the routed backend only, the binding's edges (wrong token,
unknown call, bad input, a 5xx, a redirect). `conformance.test.ts`: the CRP conformance kit over HTTP, once per
backend type, against `tools/fake-arr` and `tools/fake-tidarr`.
