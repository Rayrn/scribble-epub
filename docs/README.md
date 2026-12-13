# Documentation

## Start here

Pick the path that matches what you want to do:

1. [Chapter Fetching And Bundling](features/chapter-fetching-and-bundling.md) — export a Scribble Hub story from Chapter 1 or your current reading spot into title-aware ElevenReader EPUB volumes.
2. [Release And Self Update](features/release-and-self-update.md) — understand how pushes to `main` publish new builds and how the 1-click **Update** button works.
3. [Extension Pipeline](architecture/extension-pipeline.md) — trace how modules fetch, cache, clean, and pack EPUB 3 archives without external dependencies.
4. [Chrome And Scribblehub Constraints](limitations/chrome-and-scribblehub-constraints.md) — check rate-limit timings, folder-picker rules, and private-repo login requirements.
5. [Common Issues](troubleshooting/common-issues.md) — fix `403` security pauses, self-update folder errors, or slow TOC loads.

## Documentation Map

- [`features/`](features/README.md) explains user-visible or integration-visible capabilities.
- [`architecture/`](architecture/README.md) explains structure, runtime, data flow, dependencies, and major technical decisions.
- [`limitations/`](limitations/README.md) records known constraints and why they exist.
- [`troubleshooting/`](troubleshooting/README.md) records repeatable diagnosis and fixes.

## All Pages

- [Extension Pipeline](architecture/extension-pipeline.md)
- [Chapter Fetching And Bundling](features/chapter-fetching-and-bundling.md)
- [Release And Self Update](features/release-and-self-update.md)
- [Chrome And Scribblehub Constraints](limitations/chrome-and-scribblehub-constraints.md)
- [Common Issues](troubleshooting/common-issues.md)

## Maintenance

When adding or changing major behaviour, update the relevant docs page and section index.
For larger changes, re-run the docs-maintainer workflow if available.
