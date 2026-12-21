# Sonarr connector

CRP (`protocols/request/spec.md`) over Sonarr's v3 API, written from the public Servarr API docs only. Series;
subjects `tvdb:series`, then `imdb` (looked up as `series/lookup?term=tvdb:<n>` or `imdb:<tt>`). The HTTP rules and
the queue reading are `arr.ts`, a byte-for-byte copy of the Radarr connector's (connectors may not import each
other; `sonarr.test.ts` fails when they differ).

| Call | Sonarr |
|---|---|
| `test` | `system/status`; another app at the URL is `invalid` |
| `options` | quality profiles, root folder paths, tags |
| `lookup` | the lookup, then `series?tvdbId=` for an existing one |
| `submit` | the scope's seasons (absent: every season but specials) monitored on top of what is monitored, never unmonitored: add with `searchForMissingEpisodes: false` and `seriesType` from the service's config file's extra option, else `standard`, or `PUT` the existing series when a season must be turned on (`quality: "4k"` also moves it to the 4K profile); then one `SeasonSearch` per scope season, or one `SeriesSearch` |
| `submit` (single episodes) | scopes `seasons` and `episodes`. Whole seasons as above; the scope's episodes from `episode?seriesId=` (asked again up to 5 times a second apart while Sonarr fills a new series' list; one it never lists is `invalid`), the unmonitored ones turned on with `PUT episode/monitor`, then one `EpisodeSearch` with their IDs. A new series is added with no season monitored when only episodes are asked |
| `status` | complete when the scope's seasons have aired episodes and a file for each (`statistics`); else the queue records of the scope's seasons (as Radarr); nothing aired → `waiting` (the earliest `nextAiring`); else a running search, a failed last download (`stalled`) or `not-found`. A 404 → `gone`. Single episodes are read from the episode list (aired: an air date in the past or a file; complete: each aired one has a file), the queue filtered by their episode IDs, a running `EpisodeSearch` for them counts as searching |
| `withdraw` | the scope's episodes unmonitored with `PUT episode/monitor`; its seasons (absent: every season) unmonitored with `PUT series/{id}`, and the series itself once no season stays monitored; nothing deleted or removed |
| `ingest` | `Download` → `file.imported` (an upgrade's first deleted file in `replaces`), `Rename` → `file.renamed`, `EpisodeFileDelete` → `file.deleted`; anything else `[]` |

Runs inside the request service (`servers/requests`, D30); its config file supplies the options. Conformance:
`servers/requests/conformance.test.ts` over HTTP against `tools/fake-arr`.
