# Agent guide

The request service of [Catodi](https://github.com/catodi-tv/catodi); [README.md](README.md) has the layout, and which
files are copies and where their source is. `CLAUDE.md` is a symlink to this file.

- **Specs:** read `servers/requests/spec.md`, the connector's `spec.md` and `protocols/request/spec.md` before a change;
  a change to what one says updates it too.
- **Checks:** `bun run lint:fix`, then `bun run check` (lint, typecheck, all tests) before a change is done.
- **Tests run on fakes only** (`tools/fake-arr`, `tools/fake-tidarr`), never a real Radarr, Sonarr, Tidarr or
  MusicBrainz. A bug is fixed at its root cause, with a regression test.
- **Our own code and names:** they come from the protocol's model. A backend's names stay inside its connector and its
  fake, written from that backend's public API docs, never from its code.
- **Protocol changes start in catodi:** `protocols/request` here is a copy.
- **Secrets:** tokens and API keys never go into git, a URL, a log line or an error message.
- **Lean:** few dependencies, small code, no setting without a real need. Before v1 breaking changes are fine and there
  is no compatibility code. A new production dependency goes into `THIRD-PARTY-NOTICES.md`.
- **Commits:** a subject of at most 72 characters that says what changed.
