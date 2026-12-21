# Radarr connector

CRP (`protocols/request/spec.md`) over Radarr's v3 API, written from the public Servarr API docs only. Movies;
subjects `tmdb:movie`, then `imdb`. Every call sends the key in `X-Api-Key` only, follows no redirect, reads at most
10 MB and gives up after 20 s (`arr.ts`, shared byte for byte with the Sonarr connector).

| Call | Radarr |
|---|---|
| `test` | `system/status`; another app at the URL is `invalid` |
| `options` | quality profiles, root folder paths, tags |
| `lookup` | `movie/lookup/tmdb` (or `/imdb`), then `movie?tmdbId=` for an existing one |
| `submit` | add with `searchForMovie: false` (the service's config file's profile and folder, or Radarr's first ones; `minimumAvailability` from the service's config file's extra option, else `released`), or monitor the existing movie (`quality: "4k"` also moves it to the 4K profile); then always a `MoviesSearch` command, also with a file (a request again: Radarr grabs only an upgrade). Never unmonitors, never deletes a file |
| `status` | `hasFile` → complete; else the queue (`queue/details?movieId=`): stalled (a warning, error or blocked import), downloading (`pct`, `etaS` from `timeleft`), importing, queued; else not available yet → `waiting` (digital, physical or cinema date); else a running search → `searching`; a last `downloadFailed` in history → `stalled`; else `not-found`. A 404 on the movie → `gone` |
| `withdraw` | `PUT movie/{id}` with `monitored: false` when it is monitored; nothing else (no delete, the entry and its file stay); a missing movie is nothing to do |
| `ingest` | webhook `Download` → `file.imported` (an upgrade's first deleted file in `replaces`, the rest `file.deleted`), `Rename` → `file.renamed`, `MovieFileDelete` → `file.deleted`; anything else `[]` |

Errors: 401/403 `unauthorized`; network, timeout, 5xx `unreachable`; 3xx and other 4xx `invalid` (with Radarr's
validation message); 404 `not-found`. Runs inside the request service (`servers/requests`, D30); its config file supplies the options. Conformance: `servers/requests/conformance.test.ts` over HTTP against `tools/fake-arr`.
