# DM Tools

> **Retired.** Story planning moved to an Obsidian vault, and the TTRPG Codex DM
> page creates campaign entries in bulk by itself. Version 3.3.2 is the last
> release; the text below describes it.

DM Tools adds a private story planner and reviewed planning imports to TTRPG
Codex. The DM overview shows planning totals, shortcuts and recent items.
Its texts, in English and Czech, live in `message-catalog.v1` files under
`locales/` and follow the reader's language through the host's `ui.i18n`.

Planner and Import Center controls use the host's required `ui.controls.v1`
[shared UI contract](https://github.com/pjunak/ttrpg-codex/blob/main/docs/reference/UI_FOUNDATIONS.md). The host owns
fields, searchable choices, actions, notices and dialog/tab interaction; this
package owns planning geometry, imports and draft/save policy.

## Plan a campaign

Organize plotlines and quests into a tree, then connect sibling events and
branches with directed story flow. Add references, planned consequences and
shared DM notes without turning the planner into a combat or session engine.

Select cards to read or edit them, move groups, connect flow, and review subtree
deletion. The planner warns before leaving and keeps a recovery copy in the
current browser tab across reloads and forced add-on replacement. Resume it for
review, download the text or explicitly discard it; recovery never saves to the
campaign automatically. A read-only map panel links locations to related plans.

See the [planner guide](docs/PLANNER.md) for controls, shortcuts, draft recovery
and navigation. The [graph contract](docs/GRAPH.md) explains ownership, atomic
writes and conflict handling.

## Import planning

In the Import Center, choose or drop a JSON file, review the proposed changes
and warnings, then apply the exact reviewed plan. **Download planning data**
saves the current plans as an importable merge document, the baseline for
writing new content by hand or with an agent. `go run ./cmd/check-plan` runs
the importer's validation on a file offline. Providers advertise supported
formats through `codex.import-adapter` v2. Ambiguous formats are blocked;
missing import providers do not prevent ordinary planner editing.

The planning worker validates the complete candidate and applies its single-use
review through one host transaction. Concurrent changes require another review;
there is no silent merge.

- [Import Center workflow, update rules and recovery](docs/IMPORTING.md)
- [Prepare context, generate and check planning JSON](docs/AGENT_GENERATION.md)
- [Complete annotated story example](docs/examples/planning-context.json),
  [a planning export](docs/examples/planning-export.json) and
  [a complete-record update](docs/examples/planning-update.json)

## Data and ownership

The permanent add-on namespace is `dm-tools`. Its six schema-v3 collections are:

| Collection | Purpose |
| --- | --- |
| `planning_items` | Plotlines, quests, events and branches |
| `planning_flow_links` | Directed flow between siblings |
| `planning_references` | Named planning, campaign and external references |
| `planning_consequences` | Planned annotations on items or flows |
| `dm_notes` | Separate DM marginalia with shared anchors |
| `planning_views` | Card positions for each canvas |

TypeScript owns the UI; a native Go worker owns import review and commit.
The host supplies access control, schemas, transactions and persistence through
the public Add-on API v3. No host-private DOM or graph objects are used.

## Develop and package

Use Node.js 26 and the Go version in [go.mod](go.mod). The repository builds
from a plain clone; the host's worker SDK and package inspector are ordinary Go
module requirements. To develop against an unreleased host change, run
`go work init . ../ttrpg-codex` (the `go.work` file is ignored).

```text
npm ci
npx playwright install chromium
npm run check
go run ./cmd/build-package
```

The fast gate (`npm run check:fast`) rejects authored JavaScript, checks browser
source plus Node tools and tests without generated output, runs type-aware lint
against their explicit TypeScript projects, checks formatting, and runs fast Go quality
checks. The complete gate compiles the UI, runs the same strict checks,
runs unit and Chromium rendering tests, and runs Go tests. The package
command independently builds the UI and declared Windows/Linux workers, then
creates a checksummed ZIP under `dist/`. `web/`, `worker/` and `dist/` are ignored
build output, recreated from source; never edit or commit them. CI checks that
building preserves tracked source and can package with no prior UI build.
Regression coverage includes
planning target validation in Go and the browser, reviewed import replacement
and stale-target conflicts, and atomic deletion/undo that preserves consequence
prose while clearing removed planning targets.

Run `npm run check:dependencies` separately when network access is available to
audit the committed npm lockfile for high-severity dependency findings.

Inspect the built archive with the host's inspector:

```text
go tool -modfile=go.tools.mod codex-addon-inspect dist/dm-tools-<version>.zip
```

Install through upload, inspection, permission review, approval and activation.
Source changes do not update an installed generation. Future work is tracked
in the host's [backlog](https://github.com/pjunak/ttrpg-codex/blob/main/docs/BACKLOG.md).


## Install and update from tested commits

Successful main builds publish the inspected ZIP to a permanent
[commit release](https://github.com/pjunak/addon-dm-tools/releases). Each release identifies
the source commit even when the package version is unchanged. CI uses GitHub's
automatic repository token; it does not deploy to anyone's server.

In your website, open **Settings → Add-ons → Add add-on → GitHub**, enter
`pjunak/addon-dm-tools` and use **Latest published package**. For an installed ZIP, use
**Update source** to link the same repository. **Check for updates** offers the
latest tested package; **Download and review** leads to explicit permission and
compatibility review before **Approve and activate**. Publishing never forces
an update on an installation.

Public release downloads do not require a GitHub token.

Existing Actions-build sources remain supported, but their artifacts expire.
Switch an existing source to **Latest published package** to use durable releases.
