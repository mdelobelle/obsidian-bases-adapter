/*
 * The canary — run it at every Obsidian upgrade.
 *
 *   npm run build && npm run test:canary
 *
 * This package reads private internals of the core Bases plugin, which have no compatibility
 * promise. One test therefore matters more than the rest: does the **built artifact**, given a
 * known `.base` in a known vault, still return the files, the order, the groups and the limit
 * that a rendered Bases view shows?
 *
 * So the canary does not re-implement the call sequence to check it (the mistake that makes a
 * test agree with itself). It bundles `dist/` and evaluates it inside a running Obsidian, then
 * calls the same functions a consuming plugin calls, on that Obsidian's own `app`. What passes
 * here is what ships.
 *
 * Exit codes: 0 all good · 1 a check failed (the internals moved — src/index.ts is the only
 * file expected to need changing) · 2 the harness could not reach Obsidian.
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { connect } from "./cdp.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, "../dist/index.js");
const FIXTURE = "fixture-vault";
const BASE = "canary.base";
const VIEW = "Books by status";

// What a rendered Bases view shows for `canary.base`: rating DESC then name ASC, grouped by
// status ASC, with `delta` (a Movie) and `emma` (a bookAuthor) filtered out.
const EXPECTED_FILES = ["Notes/alpha.md", "Notes/beta.md", "Notes/gamma.md"];
const EXPECTED_ROW_ORDER = ["alpha", "gamma", "beta"];
const EXPECTED_GROUPS = { read: ["alpha", "gamma"], reading: ["beta"] };
const EXPECTED_VIEWS = ["Books by status"];

let failures = 0;
const check = (name, ok, detail) => {
	console.log(`${ok ? "  ✓" : "  ✗"} ${name}`);
	if (!ok) {
		failures++;
		if (detail !== undefined) console.log(`      ${JSON.stringify(detail)}`);
	}
};
const sameArray = (a, b) => Array.isArray(a) && JSON.stringify(a) === JSON.stringify(b);

if (!existsSync(dist)) {
	console.error(`No build to test: ${dist}\nRun \`npm run build\` first.`);
	process.exit(2);
}

// The published module imports no value from `obsidian`, so bundling it to an IIFE gives
// something a renderer can evaluate as-is and hand its own `app`.
//
// The footer is not decoration: esbuild's IIFE starts with `"use strict"`, and a strict-mode
// indirect eval keeps its `var` declarations in a scope of its own — so the bundle's global
// name never reached `window`, and the first run of this canary looked like a broken package.
// (esbuild's own dotted `globalName: "window.x"` is worse here: it emits `var window;` and
// then assigns to that local.)
const bundled = await build({
	entryPoints: [dist],
	bundle: true,
	format: "iife",
	globalName: "__basesAdapter",
	footer: { js: "window.__basesAdapter = __basesAdapter;" },
	platform: "browser",
	write: false,
	logLevel: "silent",
});
const source = bundled.outputFiles[0].text;

let cdp;
try {
	cdp = await connect(FIXTURE);
} catch (err) {
	console.error(err.message);
	process.exit(2);
}

try {
	const vault = await cdp.evaluate(() => window.app?.vault?.adapter?.getBasePath?.() ?? null);
	if (!vault || !vault.endsWith(FIXTURE)) {
		console.error(
			`Obsidian is open on ${vault ?? "(unknown)"}.\n` +
				`Open the vault at ${resolve(here, FIXTURE)} and run again ` +
				`(no plugin needed — the core Bases plugin is enough).`
		);
		process.exit(2);
	}

	// Load the artifact into the renderer, once.
	const loaded = await cdp.evaluate((src) => {
		(0, eval)(src);
		return typeof window.__basesAdapter?.getBaseRows === "function";
	}, source);
	if (!loaded) {
		console.error("The bundle evaluated but exposed nothing — check the IIFE footer.");
		process.exit(2);
	}

	console.log(`\nobsidian-bases-adapter canary — vault ${vault}`);

	const available = await cdp.evaluate(() => window.__basesAdapter.isBasesAvailable(window.app));
	check("the Bases internals this package needs are present", available === true, { available });
	if (!available) process.exit(1);

	const views = await cdp.evaluate(
		async (base) => await window.__basesAdapter.listBaseViews(window.app, base),
		BASE
	);
	check("listBaseViews names the views of the file", sameArray(views, EXPECTED_VIEWS), { views });

	const files = await cdp.evaluate(
		async ([base, view]) =>
			(await window.__basesAdapter.getBaseFiles(window.app, base, view)).map((f) => f.path).sort(),
		[BASE, VIEW]
	);
	check("getBaseFiles matches the view's filter", sameArray(files, EXPECTED_FILES), { files });

	const result = await cdp.evaluate(
		async ([base, view]) => {
			const r = await window.__basesAdapter.getBaseRows(window.app, base, view);
			return {
				columns: r.columns,
				rows: r.rows.map((row) => ({ name: row.file.basename, values: row.values })),
				groups: (r.groups ?? []).map((g) => ({ key: g.key, rows: g.rows.map((x) => x.file.basename) })),
				groupBy: r.groupBy,
				problems: r.problems,
			};
		},
		[BASE, VIEW]
	);
	check(
		"getBaseRows sorts as the view does (rating DESC, then name ASC)",
		sameArray(result.rows.map((r) => r.name), EXPECTED_ROW_ORDER),
		{ rows: result.rows.map((r) => r.name) }
	);
	check(
		"the view's own columns come back, in order",
		sameArray(result.columns, ["file.name", "note.rating", "note.status"]),
		{ columns: result.columns }
	);
	check(
		"groupBy is read from the view",
		result.groupBy?.property === "note.status" || result.groupBy?.property === "status",
		{ groupBy: result.groupBy }
	);
	const groups = Object.fromEntries((result.groups ?? []).map((g) => [g.key, g.rows]));
	check(
		"rows are grouped the way the view groups them",
		JSON.stringify(groups) === JSON.stringify(EXPECTED_GROUPS),
		{ groups }
	);
	check(
		"an empty value reads as null, not as the string \"null\"",
		result.rows.every((r) => Object.values(r.values).every((v) => v !== "null")),
		{ values: result.rows.map((r) => r.values) }
	);

	check("a valid base reports no problem", Array.isArray(result.problems) && result.problems.length === 0, { problems: result.problems });

	// A query composed on the fly: the YAML of canary.base, parsed in memory with canary.base as
	// the anchor, must give exactly what the file gives.
	const adHoc = await cdp.evaluate(
		async ([base, view]) => {
			const yaml = await window.app.vault.adapter.read(base);
			const r = await window.__basesAdapter.queryBase(window.app, yaml, { anchor: base, viewName: view });
			return {
				columns: r.columns,
				rows: r.rows.map((row) => ({ name: row.file.basename, values: row.values })),
				groups: (r.groups ?? []).map((g) => ({ key: g.key, rows: g.rows.map((x) => x.file.basename) })),
				groupBy: r.groupBy,
				problems: r.problems,
			};
		},
		[BASE, VIEW]
	);
	check(
		"queryBase on the same YAML gives the file's rows, columns and groups",
		JSON.stringify({ ...adHoc, problems: undefined }) === JSON.stringify({ ...result, problems: undefined }),
		{ adHoc }
	);

	const broken = await cdp.evaluate(async (base) => {
		const run = async (expr) =>
			(
				await window.__basesAdapter.queryBase(
					window.app,
					`filters:\n  and:\n    - ${JSON.stringify(expr)}\nviews:\n  - type: table\n    name: q\n`,
					{ anchor: base }
				)
			);
		const unparsable = await run('rating > (3');
		const unknownFn = await run('file.name.notAFunction()');
		return {
			unparsable: { rows: unparsable.rows.length, problems: unparsable.problems },
			unknownFn: { rows: unknownFn.rows.length, problems: unknownFn.problems },
		};
	}, BASE);
	check(
		"queryBase reports a filter that does not parse, instead of an empty result alone",
		broken.unparsable.rows === 0 && broken.unparsable.problems.length === 1 && broken.unparsable.problems[0].startsWith("rating > (3"),
		broken.unparsable
	);
	check(
		"queryBase reports an evaluation error, with the number of files",
		broken.unknownFn.rows === 0 && broken.unknownFn.problems.length === 1 && /notAFunction/.test(broken.unknownFn.problems[0]),
		broken.unknownFn
	);

	// Registering a view type: the other half of the surface, and the half that would fail
	// loudly at load time in a consuming plugin.
	const registered = await cdp.evaluate(() => {
		const id = "canary-probe-view";
		try {
			const off = window.__basesAdapter.registerBasesView(window.app, id, {
				name: "Canary probe",
				icon: "table",
				factory: () => ({ type: id, load() {}, onDataUpdated() {} }),
			});
			const instance = window.app.internalPlugins.getPluginById("bases").instance;
			const seen = typeof instance.getViewFactory === "function" && !!instance.getViewFactory(id);
			off();
			const gone = !instance.getViewFactory(id);
			return { seen, gone };
		} catch (e) {
			return { error: e.message };
		}
	});
	check("registerBasesView registers, and its handle deregisters", registered.seen && registered.gone, registered);

	console.log(
		failures === 0
			? "\nAll canaries passed — the internals are where this package expects them.\n"
			: `\n${failures} canary failure(s) — Bases internals have moved.\n`
	);
} finally {
	await cdp.close?.();
}
process.exit(failures === 0 ? 0 : 1);
