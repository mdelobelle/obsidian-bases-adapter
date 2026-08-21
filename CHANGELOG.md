# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/); this project uses
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-08-21

First release, extracted from the [Fileclass](https://github.com/mdelobelle/fileclass) plugin,
where the sequence had been running since July 2026.

### Added

- `isBasesAvailable`, `onCorePluginChange`, `listBaseViews`, `getBaseFiles`, `getBaseRows`,
  `registerBasesView`, and `BasesUnavailableError`.
- A canary that bundles the built artifact and evaluates it inside a running Obsidian, then
  checks filtering, sorting, grouping, column order, null values and view registration against a
  fixture vault. Verified on Obsidian 1.11.7.

### Changed from the plugin's copy

- `registerFileclassView` is now `registerBasesView` — a package cannot name one plugin's view.
- The `obsidian` import is type-only, so the built module has no runtime dependency on the host
  and can be evaluated inside Obsidian (which is what lets the canary test what ships).
- `metadataCache.isUserIgnored` is typed locally instead of through a `declare module "obsidian"`
  augmentation: a library that augments its host's types imposes them on every consumer.
