# obsidian-bases-adapter

Read an Obsidian **`.base`** the way Bases itself would — the same files, the same order, the
same groups, the same limit — without opening a leaf or rendering anything. And register your
own Bases view type, so a `.base` can ask for it by `type:`.

```ts
import { getBaseRows, isBasesAvailable, registerBasesView } from "obsidian-bases-adapter";

if (isBasesAvailable(this.app)) {
  const { columns, rows, groups } = await getBaseRows(this.app, "Books.base", "All books");
  // rows are already sorted and limited as the view says; groups follow its `groupBy`
}
```

## Why this exists

The core Bases plugin has no public API. A plugin that wants to reuse a base a user already
wrote — as a source of candidates, as a query, as a table to render differently — has to reach
into private internals, and every plugin doing that reinvents the same fragile sequence.

This package is that sequence, in one file, with two things attached: a written record of every
invariant it relies on (all observed on a running Obsidian, none guessed), and a canary that
checks them against a real Obsidian at every upgrade.

## Install

```sh
npm install obsidian-bases-adapter
```

`obsidian` is a peer dependency, and only its **types** are used: the built module imports no
value from it, so your bundler has nothing extra to externalise.

## API

| Function | What it does |
| --- | --- |
| `isBasesAvailable(app)` | True when the Bases plugin is enabled **and** the internals this package uses are present. Gate every other call on it. |
| `onCorePluginChange(app, cb)` | Calls back when a core plugin is enabled or disabled, so the check above can be re-run. Bases can be turned on after your plugin loaded, and nothing else says so. Returns an unsubscribe. |
| `listBaseViews(app, basePath)` | The view names defined in a `.base`, in file order (first = default). |
| `getBaseFiles(app, basePath, viewName?, contextFilePath?)` | The files a view matches. |
| `getBaseRows(app, basePath, viewName?, contextFilePath?)` | `{ columns, rows, groups, groupBy, problems }` — the view's own columns, its rows sorted and limited, and its groups when it defines `groupBy`. |
| `queryBase(app, yaml, { anchor, viewName?, contextFilePath? })` | The same result for a query given as `.base` YAML, parsed in memory and written nowhere: a query composed on the fly. `anchor` is any `.base` of yours, only read to reach Bases' parser. |
| `registerBasesView(app, viewId, registration)` | Registers a custom view type. Returns the function that deregisters it — call it on unload. |

`contextFilePath` is the note that resolves `this.file` in the view's filters and formulas,
which is what an embedded base uses. Omit it and `this.file` is null.

Every call throws `BasesUnavailableError` when the internals are not where it expects them, so a
consumer can degrade politely instead of breaking at load time.

`problems` lists the filter expressions that did not parse and the errors thrown while
evaluating them, with the number of files. Bases drops those silently — a filter in error
matches nothing — so an empty result with problems is a broken query, not an empty one:

```ts
const { rows, problems } = await queryBase(app, [
  "filters:",
  "  and:",
  '    - fileClass == "Task"',
  '    - Delegate.contains(link("Julien Morel"))',
  "views:",
  "  - type: table",
  "    name: Delegated",
  "    order: [file.name, Status, DueDate]",
].join("\n"), { anchor: "System/query.base" });
```

## What is guaranteed, and what is not

Nothing here is public API on Obsidian's side. What this package offers instead:

- **the invariants are written down** — read the header of `src/index.ts`: each one names what
  was observed, and why the sequence cannot be rearranged;
- **a canary tests the built artifact**, not a copy of the logic. It bundles `dist/` and
  evaluates it inside a running Obsidian, then calls the same functions you would;
- **failures are loud and local**. When Obsidian moves, `src/index.ts` is the only file expected
  to change.

Verified against **Obsidian 1.15.1** (November 2026), on macOS. The sequence was originally proven
against 1.13.2 on the Fileclass plugin, which is where this code comes from.

## The verification protocol

CI can typecheck and build, but it cannot run Obsidian, so the canary is a local step:

```sh
npm run build
open -na Obsidian --args --remote-debugging-port=9222   # then open test/fixture-vault/
npm run test:canary
```

No plugin needs enabling — the core Bases plugin is enough. Exit codes: `0` all good, `1` a
check failed (the internals moved), `2` the harness could not reach Obsidian.

The canary connects to the window whose vault is the fixture vault, so other vaults may stay
open in the same Obsidian. The fixture vault is deliberately small and deterministic: three books, one movie, one author,
one base with a filter, a two-key sort, a `groupBy`, so a single run says whether filtering,
ordering, grouping and value-reading all still hold.

## Releasing

The first publish is manual, because npm's trusted publishing is configured on a package that
already exists:

```sh
npm login            # opens a browser; the credential stays on your machine
npm publish --access public
```

Then, once on npmjs.com → the package → **Settings → Trusted publisher → GitHub Actions**, with
this repository and the workflow filename `publish.yml`. After that, publishing a GitHub release
publishes the package: no npm token is stored anywhere, and the tarball carries provenance
naming the commit and the workflow that built it.

Before any release, run the canary against the Obsidian version you mean to support, and record
that version in this README.

## License

MIT
