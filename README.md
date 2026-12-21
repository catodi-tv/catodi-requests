# Catodi requests

The request service of [Catodi](https://github.com/catodi-tv/catodi): it speaks the Catodi request protocol (CRP,
`protocols/request`) over HTTP and hands requests to Radarr, Sonarr or Tidarr. One image,
`ghcr.io/catodi-tv/catodi-requests`, and two household services by config: next to Catodi for films and series, next
to Catodi Music for albums.

To run it in your household, follow [docs.catodi.tv/requests](https://docs.catodi.tv/requests/): Catodi's compose
files already contain the service.

| Folder | What |
|---|---|
| `servers/requests` | The service ([spec](servers/requests/spec.md)), its example config files and its Dockerfile |
| `connectors/*` | The Radarr, Sonarr and Tidarr connectors |
| `protocols/request` | CRP, a copy from Catodi (below) |
| `tools/fake-arr`, `tools/fake-tidarr` | Fakes the tests run against; never a real backend |

## Working on it

```sh
bun install
bun run check    # lint, typecheck and all tests
docker buildx build -f servers/requests/Dockerfile -t catodi-requests .
```

A push to `main` publishes the image as `:latest` and as `:<first 12 characters of the commit>`, once the checks pass;
the service reports the same 12 characters as its version.

## Copies

Some files exist here and in [catodi-tv/catodi](https://github.com/catodi-tv/catodi). Change the source, then copy:

| Files | Source | Copy |
|---|---|---|
| `protocols/request/` | [catodi](https://github.com/catodi-tv/catodi/tree/main/protocols/request) | here |
| `servers/requests/requests.example.yaml`, `requests-tidarr.example.yaml` | here | catodi's [docs site](https://github.com/catodi-tv/catodi/tree/main/sites/docs.catodi.tv/public) |

CI compares them with catodi's `main` (`tools/check-copies.sh`) and says which side to update. It never holds back the
image; run it again once the other repo has followed.

## Licence

[AGPL-3.0-or-later](LICENSE). Issues and ideas are welcome; code contributions wait for v1
([CONTRIBUTING.md](CONTRIBUTING.md)).
