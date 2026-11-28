/**
 * obsidian-bases-adapter — read a `.base` the way Bases itself would, without a leaf.
 *
 * The core Bases plugin has no public API. This module is the one place that touches its
 * private internals, so a plugin that depends on it has a single file to check when Obsidian
 * moves — and a canary (`test/canary.mjs`) that says so out loud.
 *
 * The logic of `getBaseFiles` / `getBaseRows` is a faithful port of a sequence proven at
 * runtime against Obsidian 1.13.2 (July 2026), validated by comparing outputs with a
 * really-rendered Bases view: identical results, including multi-view filters, `this.file`
 * context, sort, groupBy and limit. Do NOT refactor the sequence of private calls without
 * re-running the canary (README, "The verification protocol").
 *
 * Key invariants relied upon (all observed, none guessed):
 * - `app.embedRegistry.embedByExtension['base']` creates an embed whose constructor builds a
 *   QueryController without any workspace leaf.
 * - `embed.loadQuery()` = vault.read + Query.fromString → pure read.
 * - NEVER call `controller.setQuery()` headless: runQuery suspends until the container is
 *   shown (`isShown = !!offsetParent`). Assign `controller.query` directly instead.
 * - The BasesContext constructor creates an Entry when given a file, which is the only way to
 *   reach the (minified) Entry class.
 * - The dataset constructor already applies sort + limit; `ds.groupedData` groups the sorted
 *   flow (keyless group last).
 * - Empty values are a null-value singleton (`toString() === "null"`), detected by identity
 *   via a probe on a nonexistent property.
 * - The query class is minified and only reachable as the constructor of a loaded query; its
 *   static `fromString(yaml)` is what `loadQuery()` calls on the file's text. `queryBase` loads
 *   an anchor `.base` once to reach it, then parses the caller's YAML in memory.
 * - A filter expression that does not parse is not an error: it becomes a rule whose
 *   `formula.type` is "invalid", with a `parseError`, and matches nothing. A function unknown to
 *   a value type throws at evaluation, file by file. Both are reported as `problems`.
 *
 * Nothing here imports a value from `obsidian` — only types — so the built module can be
 * evaluated inside a running Obsidian and handed its own `app`, which is how the canary
 * tests the published artifact rather than a copy of it.
 */

import type { App, EventRef, TFile } from "obsidian";

// ---------------------------------------------------------------------------
// Structural typings for Bases private internals (minified names — we only
// type the members we use; everything else stays out of reach on purpose).
// ---------------------------------------------------------------------------

/** Value object returned by entry.getValue(); minified class, only toString is stable. */
export interface BasesValue {
    toString(): string;
}

/** Per-file query entry. `getValue` accepts 'note.x' | 'file.x' | 'formula.x' identifiers. */
export interface BasesEntry {
    file: TFile;
    getValue(identifier: string): BasesValue | null;
}

export interface BasesViewConfig {
    name: string;
    type: string;
    filters: unknown;
    groupBy?: { property: string; direction: string };
    getOrder(): string[];
    getSort(): { property: string; direction: string }[];
    getLimit(): number;
}

export interface BasesQuery {
    constructor: { fromString?(yaml: string): BasesQuery };
    views: BasesViewConfig[];
    filters: unknown;
    formulas: Record<string, unknown>;
    getViewConfig(viewName: string | null): BasesViewConfig | null;
}

interface BasesContext {
    filter: { test(entry: BasesEntry): boolean } | null;
    constructor: new (
        app: App,
        filter: unknown,
        formulas: Record<string, unknown>,
        currentFile: TFile | null
    ) => BasesContext & { _local: BasesEntry | null };
}

export interface QueryController {
    query: BasesQuery | null;
    viewName: string | null;
    currentFile: TFile | null;
    ctx: BasesContext | null;
    results: Map<TFile, BasesEntry>;
    view: unknown;
    viewContainerEl: HTMLElement;
    initialScan: boolean;
    buildBasesContext(viewFilters: unknown): BasesContext;
    notifyView(): void;
}

interface BasesEmbed {
    controller: QueryController;
    loadQuery(): Promise<BasesQuery>;
}

export interface BasesDatasetGroup {
    key: unknown;
    entries: BasesEntry[];
    hasKey(): boolean;
}

export interface BasesDataset {
    properties: string[];
    data: BasesEntry[];
    groupedData: BasesDatasetGroup[];
}

type EmbedCreator = (
    context: { app: App; containerEl: HTMLElement; sourcePath: string },
    file: TFile,
    subpath: string
) => BasesEmbed;

export interface BasesViewRegistration {
    name: string;
    icon: string;
    factory: (controller: QueryController, containerEl: HTMLElement) => unknown;
    options?: () => unknown[];
}

// ---------------------------------------------------------------------------
// Public result types
// ---------------------------------------------------------------------------

export interface BaseRow {
    file: TFile;
    /** toString() of each `order` column value; null when the value is empty. */
    values: Record<string, string | null>;
    /** Raw entry for typed access: entry.getValue('file.ctime') etc. */
    entry: BasesEntry;
}

export interface BaseGroup {
    /** String form of the group key; null for the "no value" group (always last). */
    key: string | null;
    keyValue: unknown;
    rows: BaseRow[];
}

export interface BaseQueryResult {
    /** Validated column identifiers from the view's `order:` setting. */
    columns: string[];
    groupBy: { property: string; direction: string } | null;
    /** Flat rows, sorted per the view's `sort:` and truncated per its `limit:`. */
    rows: BaseRow[];
    /** Present only when the view defines `groupBy`. */
    groups: BaseGroup[] | null;
    /**
     * Filter expressions that did not parse, and errors thrown while evaluating them (each with
     * the number of files concerned). Bases itself drops those silently — a filter in error
     * matches nothing — so an empty result with problems is a broken query, not an empty one.
     */
    problems: string[];
}

export class BasesUnavailableError extends Error {
    constructor(detail: string) {
        super(`Core Bases plugin unavailable or incompatible: ${detail}`);
        this.name = "BasesUnavailableError";
    }
}

// ---------------------------------------------------------------------------
// Feature detection
// ---------------------------------------------------------------------------

/** The headless table view built by the Bases view factory (only members we use). */
interface BasesTableView {
    config: BasesViewConfig;
    data?: BasesDataset;
}

/** The core Bases plugin instance (minified — only the members we call are typed). */
interface BasesInstance {
    getViewFactory?(
        type: string
    ): ((controller: QueryController, containerEl: HTMLElement) => BasesTableView) | undefined;
    registerView?(id: string, registration: BasesViewRegistration): void;
    deregisterView?(id: string): void;
}

/**
 * `metadataCache.isUserIgnored` exists at runtime and is absent from the published typings.
 * Typed here rather than through a `declare module "obsidian"` augmentation: a library that
 * augments its host's types imposes them on every consumer, and a consumer declaring the same
 * member itself is then one signature away from a compile error in someone else's project.
 */
interface IgnoreAware {
    metadataCache?: { isUserIgnored?(path: string): boolean };
}

/** Private Obsidian surfaces reached only here, cast through `unknown` (never `any`). */
interface AppInternals {
    embedRegistry?: { embedByExtension?: Record<string, unknown> };
    internalPlugins?: {
        getPluginById?(id: string): { instance?: BasesInstance } | undefined;
        on?(name: "change", cb: () => void): EventRef;
        offref?(ref: EventRef): void;
    };
}

function getEmbedCreator(app: App): EmbedCreator | null {
    const creator = (app as unknown as AppInternals).embedRegistry?.embedByExtension?.["base"];
    return typeof creator === "function" ? (creator as EmbedCreator) : null;
}

function getBasesInstance(app: App): BasesInstance | null {
    return (app as unknown as AppInternals).internalPlugins?.getPluginById?.("bases")?.instance ?? null;
}

/**
 * Calls back whenever a core plugin is enabled or disabled, so feature detection
 * can be re-run. Bases can be turned on *after* your plugin loaded — by hand, or in a
 * vault where it was off — and nothing else says so: the detection then stays stuck on
 * "unavailable" for the whole session, with every feature that depends on it disabled until
 * Obsidian restarts. Returns an unsubscribe.
 */
export function onCorePluginChange(app: App, cb: () => void): () => void {
    const plugins = (app as unknown as AppInternals).internalPlugins;
    if (!plugins || typeof plugins.on !== "function") return () => {};
    const ref = plugins.on("change", cb);
    return () => {
        try {
            plugins.offref?.(ref);
        } catch {
            /* Obsidian may already have torn the registry down */
        }
    };
}

/** True when the Bases plugin is enabled and the internals we rely on are present. */
export function isBasesAvailable(app: App): boolean {
    const instance = getBasesInstance(app);
    return (
        getEmbedCreator(app) !== null &&
        instance !== null &&
        typeof instance.getViewFactory === "function"
    );
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

async function createHeadlessController(
    app: App,
    basePath: string
): Promise<{ embed: BasesEmbed; query: BasesQuery; baseFile: TFile }> {
    const baseFile = app.vault.getFileByPath(basePath);
    if (!baseFile) throw new Error(`Base file not found: ${basePath}`);
    const creator = getEmbedCreator(app);
    if (!creator) throw new BasesUnavailableError("embedRegistry has no 'base' handler");
    // Detached container: never inserted in the DOM, garbage-collected with the embed.
    const embed = creator({ app, containerEl: createDiv(), sourcePath: basePath }, baseFile, "");
    const query = await embed.loadQuery();
    return { embed, query, baseFile };
}

function resolveViewConfig(query: BasesQuery, viewName: string | null | undefined): BasesViewConfig {
    const cfg = query.getViewConfig(viewName ?? null);
    if (!cfg) {
        const available = query.views.map((v) => v.name).join(", ");
        throw new Error(`View not found: "${viewName}" (available: ${available})`);
    }
    return cfg;
}

function resolveContextFile(app: App, contextFilePath: string | null | undefined): TFile | null {
    if (!contextFilePath) return null;
    const ctxFile = app.vault.getFileByPath(contextFilePath);
    if (!ctxFile) throw new Error(`Context file not found: ${contextFilePath}`);
    return ctxFile;
}

/** Entry class is minified: the only reliable handle is the ctx constructor's `_local` trick. */
function getEntryClass(
    app: App,
    ctx: BasesContext,
    anyFile: TFile
): new (ctx: BasesContext, file: TFile) => BasesEntry {
    const Ctx = ctx.constructor;
    const probe = new Ctx(app, null, {}, anyFile);
    if (!probe._local) throw new BasesUnavailableError("context no longer builds a local entry");
    return probe._local.constructor as new (ctx: BasesContext, file: TFile) => BasesEntry;
}

/**
 * Replicates the plugin's own runQuery filtering loop, minus the DOM gate. `errors` counts the
 * evaluation errors by message (the files concerned are excluded, as natively).
 */
function collectMatchingEntries(
    app: App,
    ctx: BasesContext,
    EntryCls: new (ctx: BasesContext, file: TFile) => BasesEntry,
    errors?: Map<string, number>
): Map<TFile, BasesEntry> {
    const results = new Map<TFile, BasesEntry>();
    for (const f of app.vault.getFiles()) {
        // Excluded files are skipped, as the native query loop does.
        if ((app as unknown as IgnoreAware).metadataCache?.isUserIgnored?.(f.path)) continue;
        try {
            const entry = new EntryCls(ctx, f);
            if (!ctx.filter || ctx.filter.test(entry)) results.set(f, entry);
        } catch (err) {
            // Native behavior: files whose filter evaluation throws are excluded.
            const message = err instanceof Error ? err.message : String(err);
            errors?.set(message, (errors.get(message) ?? 0) + 1);
        }
    }
    return results;
}

/** The rules of a compiled filter tree that did not parse: `expression: parse error`. */
function parseProblems(filter: unknown): string[] {
    const out: string[] = [];
    const seen = new Set<unknown>();
    const walk = (node: unknown, depth: number): void => {
        if (node === null || typeof node !== "object" || depth > 12 || seen.has(node)) return;
        seen.add(node);
        const rule = (node as { rule?: { text?: unknown; formula?: { type?: unknown; parseError?: unknown } } }).rule;
        if (rule?.formula?.type === "invalid") {
            const text = typeof rule.text === "string" ? rule.text : "(expression)";
            const error = typeof rule.formula.parseError === "string" ? rule.formula.parseError : "unable to parse";
            out.push(`${text}: ${error}`);
        }
        for (const v of Object.values(node as Record<string, unknown>)) walk(v, depth + 1);
    };
    walk(filter, 0);
    return out;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Names of the views defined in a .base file, in file order (first = default). */
export async function listBaseViews(app: App, basePath: string): Promise<string[]> {
    const { query } = await createHeadlessController(app, basePath);
    return query.views.map((v) => v.name);
}

/**
 * Runs the query of a .base view headless (no leaf, no rendering, no DOM
 * attachment) and returns the matching files.
 *
 * @param basePath        vault path of the .base file
 * @param viewName        falsy → first view of the base
 * @param contextFilePath host file resolving `this.file` in filters/formulas
 * @returns unordered set of matching files (the view's `sort:` is a display
 *          concern; use getBaseRows for sorted results)
 */
export async function getBaseFiles(
    app: App,
    basePath: string,
    viewName?: string | null,
    contextFilePath?: string | null
): Promise<TFile[]> {
    const { embed, query, baseFile } = await createHeadlessController(app, basePath);
    const cfg = resolveViewConfig(query, viewName);
    // Direct assignment on purpose — setQuery() would trigger rendering (see header).
    embed.controller.query = query;
    embed.controller.currentFile = resolveContextFile(app, contextFilePath);
    const ctx = embed.controller.buildBasesContext(cfg.filters);
    const EntryCls = getEntryClass(app, ctx, baseFile);
    return [...collectMatchingEntries(app, ctx, EntryCls).keys()];
}

/**
 * Same as getBaseFiles but returns rows with the view's `order:` columns,
 * sorted per its `sort:`, limited per its `limit:`, grouped per its `groupBy`.
 * Sorting/grouping/limiting are performed by the Bases dataset itself (its
 * constructor applies them) — semantics identical to the rendered table view,
 * including link values compared by display text.
 */
export async function getBaseRows(
    app: App,
    basePath: string,
    viewName?: string | null,
    contextFilePath?: string | null
): Promise<BaseQueryResult> {
    const { embed, query, baseFile } = await createHeadlessController(app, basePath);
    return runRows(app, embed, query, resolveViewConfig(query, viewName), baseFile, contextFilePath);
}

/**
 * Runs a query given as `.base` YAML — the same `filters`, `formulas` and `views` a `.base` file
 * holds — without writing it anywhere: what an agent or a command composes on the fly. The
 * result is the one `getBaseRows` gives for a file with that text.
 *
 * `anchor` is the vault path of any `.base` (a file of your own, kept for this): it is only read,
 * once per call, to reach Bases' query parser, which has no other handle.
 *
 * @throws when the YAML does not parse, has no such view, or the anchor is missing.
 */
export async function queryBase(
    app: App,
    yaml: string,
    options: { anchor: string; viewName?: string | null; contextFilePath?: string | null }
): Promise<BaseQueryResult> {
    const { embed, query: anchorQuery, baseFile } = await createHeadlessController(app, options.anchor);
    const QueryClass = anchorQuery.constructor;
    if (typeof QueryClass.fromString !== "function") throw new BasesUnavailableError("the query class has no fromString");
    const query = QueryClass.fromString(yaml);
    if (!query || !Array.isArray(query.views) || query.views.length === 0) {
        throw new Error("The query defines no view: add a `views:` entry (type: table).");
    }
    return runRows(app, embed, query, resolveViewConfig(query, options.viewName), baseFile, options.contextFilePath);
}

/** The rows of one view of a loaded query (shared by getBaseRows and queryBase). */
function runRows(
    app: App,
    embed: BasesEmbed,
    query: BasesQuery,
    cfg: BasesViewConfig,
    baseFile: TFile,
    contextFilePath?: string | null
): BaseQueryResult {
    const ctrl = embed.controller;
    ctrl.query = query;
    ctrl.viewName = cfg.name; // notifyView re-resolves the view config by name
    ctrl.currentFile = resolveContextFile(app, contextFilePath);
    const ctx = ctrl.buildBasesContext(cfg.filters);
    ctrl.ctx = ctx;
    const EntryCls = getEntryClass(app, ctx, baseFile);
    const errors = new Map<string, number>();
    ctrl.results = collectMatchingEntries(app, ctx, EntryCls, errors);
    const problems = [
        ...parseProblems(ctx.filter),
        ...[...errors].map(([message, n]) => `${message} (${n} file${n > 1 ? "s" : ""})`),
    ];

    // Headless table view in the controller's detached container: notifyView
    // evaluates relevant properties then builds the official dataset.
    const instance = getBasesInstance(app);
    const factory = instance?.getViewFactory?.("table");
    if (!factory) throw new BasesUnavailableError("no 'table' view factory");
    const view = factory(ctrl, ctrl.viewContainerEl);
    view.config = cfg;
    ctrl.view = view;
    ctrl.initialScan = false; // notifyView is a no-op while initialScan is true
    ctrl.notifyView();
    const ds: BasesDataset | undefined = view.data;
    if (!ds) throw new BasesUnavailableError("notifyView produced no dataset");

    const columns = ds.properties;
    // Empty values are a singleton, not JS null: capture it by identity.
    const first = ds.data[0];
    const nullSentinel = first ? first.getValue("note.__null_probe__") : null;
    const toRow = (entry: BasesEntry): BaseRow => {
        const values: Record<string, string | null> = {};
        for (const id of columns) {
            let v: BasesValue | null = null;
            try {
                v = entry.getValue(id);
            } catch {
                /* column unreadable for this file → null */
            }
            values[id] = v == null || v === nullSentinel ? null : v.toString();
        }
        return { file: entry.file, values, entry };
    };

    return {
        columns,
        problems,
        groupBy: cfg.groupBy ?? null,
        rows: ds.data.map(toRow), // already sorted + limited by the dataset ctor
        groups: cfg.groupBy
            ? ds.groupedData.map((g) => ({
                  key: g.hasKey() ? String(g.key) : null,
                  keyValue: g.hasKey() ? g.key : null,
                  rows: g.entries.map(toRow),
              }))
            : null,
    };
}

/**
 * Registers a custom Bases view type — a view id a `.base` file can then ask for by
 * `type:`, rendered by your own factory. Returns an unregister function to call on unload.
 */
export function registerBasesView(
    app: App,
    viewId: string,
    registration: BasesViewRegistration
): () => void {
    const instance = getBasesInstance(app);
    if (!instance || typeof instance.registerView !== "function") {
        throw new BasesUnavailableError("registerView not available");
    }
    instance.registerView(viewId, registration);
    return () => {
        try {
            instance.deregisterView?.(viewId);
        } catch {
            /* plugin may already be unloaded */
        }
    };
}
