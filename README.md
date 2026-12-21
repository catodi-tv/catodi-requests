# Catodi requests

The request service of [Catodi](https://github.com/catodi-tv/catodi): it speaks the Catodi request protocol (CRP,
`protocols/request`) over HTTP and hands requests to Radarr, Sonarr or Tidarr. One image (`catodi-requests`), two
household services by config: next to Catodi for films and series, next to Catodi Music for albums.

| Folder | What |
|---|---|
| `servers/requests` | The service, its config file (`requests.example.yaml`) and its Dockerfile |
| `connectors/*` | The Radarr, Sonarr and Tidarr connectors |
| `protocols/request` | A vendored copy of CRP from the Catodi repo (keep it in step with the copy there) |
| `tools/fake-arr`, `tools/fake-tidarr` | Fakes the tests run against; never a real backend |

```sh
bun install
cd servers/requests && bun run typecheck && bun test
```
