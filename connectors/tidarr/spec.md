# Tidarr connector

`connectors/tidarr` (`@catodi/tidarr`, W7.3, W8.8): CRP ([protocols/request/spec.md](../../protocols/request/spec.md))
for **albums, tracks and artists** over [Tidarr](https://github.com/cstaelen/tidarr)'s HTTP API, written from Tidarr's public README and
API notes and the CRP text. It runs in the request service (`servers/requests`); tests run it against
`tools/fake-tidarr`, never the real Tidarr.

| CRP | Tidarr |
|---|---|
| `describe` | kinds `album` (+ `track`, `artist` with `link`), schemes `mbid:release-group` (+ `mbid:recording`, `mbid:artist`), scopes `releases` (with `link`), phases queued, downloading, importing, stalled; no webhooks |
| `test` | `GET /api/queue/status` (must answer `isPaused`) |
| `options` | the three qualities as quality profiles (`high`, `lossless`, `hiRes`), without a call; nothing else to pick |
| `lookup` | `resolve` names the release group (MusicBrainz), then `GET /api/lidarr?t=music&artist=&album=` (Newznab) and the album with the same artist and title, the same year breaking ties; `externalRef` when it is in the queue or the history |
| `submit` | `POST /api/save` with the configured quality (default lossless, the best below it when Tidal has less); idempotent: a running item answers its ID; a failed one is removed (`DELETE /api/remove`) and sent again; a finished one (in the history) is downloaded again, since the host sends it only when the library lacks it or it was asked for again |
| `withdraw` | not offered (`capabilities.withdraw: false`): Tidarr can only remove an item, which CRP never asks |
| `status` | `GET /api/queue/list`: `queue_download` queued, `download` downloading (Tidarr gives no percentage: 0), `queue_processing`/`processing` importing, `finished` complete, `error` stalled with the stage; not in the queue: `GET /api/history/list` says complete, else `gone` |

- The secret goes only into `X-Api-Key`; no redirects are followed; 20 s per call, 10 MB per answer.
- Errors: 401/403 `unauthorized`, 404 `not-found`, 5xx and network `unreachable`, other 4xx `invalid`, an answer that is
  not Tidarr's `invalid`.
- Tracks and artists: `createTidarr(resolve, link)`; `link(subject)` gives the Tidal ID
  MusicBrainz links to the recording or artist (its URL relations), null → `not-found`. A track is `POST /api/save`
  with `type: "track"` (ref `track:<id>`), an artist's albums `type: "artist"` (ref `artist:<id>`), both followed
  like an album. An artist's new releases only (`releases: "new"`) is `POST /api/sync/save` with `type: "artist"`
  (ref `watch:<id>`): Tidarr's cron syncs it; `status` answers `waiting`, complete, while it is on `GET /api/sync/list`,
  `gone` once removed. Without `link` the connector serves albums only.
- ponytail: tracks and artists without a Tidal link at MusicBrainz are `not-found`. Upgrade: an ISRC search through
  Tidal's API.
- `resolve(mbid)`: null is `not-found`; it throws `unreachable` when MusicBrainz cannot be asked. In the request
  service both come from `musicbrainz.ts` (MusicBrainz' public web service, one call a second, answers kept a day).
- ponytail: matching by name; an album whose Tidal title differs from MusicBrainz' (beyond case and accents) is
  `not-found`. Upgrade: Tidal IDs from MusicBrainz URL relations.

Runs inside the request service (`servers/requests`, D30). Tests: `servers/requests/conformance.test.ts` (the CRP
suite over HTTP on the fake), `musicbrainz.test.ts` and `tidarr.test.ts` (matching, quality,
retry of a failed item, history fallback, invalid subject, the key never in a URL).
