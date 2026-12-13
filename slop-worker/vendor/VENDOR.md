# Vendored slop-detector

`slop-detector/` is based on a `git archive` of the slop-detector repository, a
private repository of the project owner that is not publicly reachable, at commit
`ee264c609e3627145ff00f47d6475fab0c7c0d4e` (release 0.3.1 plus the brand review rubric and the arbitrated guidelines), limited to
`src/`, the package files, the guidelines `00-06-*.md`, `README.md` and `CHANGELOG.md`.
Tests, fixtures and templates are left out.

It is vendored because the server-side image build has no access to that private
repository. The slop worker runs only `scan`, `report` and `rubric`; `capture`,
`native` and `verify` execute pages or commands and are never invoked server-side.

Update: `slop-worker/vendor/update.sh ../slop-detector <commit>` archives that commit and
applies the local patches in `patches/` in order; it replaces the tree only when every patch
applies. Then update the commit above and the CHANGELOG. A local change to the tree is made as a
new numbered patch in `patches/` as well (`api/test/unit/services/slop-vendor-patches.test.ts`
checks that the patches and the tree agree).

Local patches (2026-11-08, re-applied on 2026-11-12): web typography checks require a font declaration and a whole font name; source coverage reports unsupported-extension skips. Regression tests live in `api/test/unit/services/slop-scanner.test.ts`.

Local patches (2026-11-17): web context checks distinguish native `dialog::backdrop` declarations from glass containers and recognize static replacement ring width on the same element's class attribute. Outline-only width does not prove restored style/color and remains reviewable; zero-alpha and arbitrary ring values likewise require review. Mixed selectors, neighbouring controls, conditional classes and zero/transparent widths remain reviewable. Tests: `api/test/unit/services/slop-scanner.test.ts`. The worker also preserves API snapshot artifact hashes in the scan report used by final evidence validation (`slop-worker-evidence.test.ts`); upstream's existing unique-basename resolution is unchanged.

Local patch (2026-11-20): the `extensions` table in `core.ts` is built from a per-language extension list (`supportedExtensions` exported; same extensions as before), and `scan` adds a coverage line `Unsupported extensions skipped: .kt (9), .php (3). Deterministic rules cover only <list>.` whenever files were skipped as unsupported. The API appends a mode-specific sentence to it (`api/src/services/slop-jobs/coverage.ts`). Tests: `api/test/unit/services/slop-scanner.test.ts`, `slop-jobs.test.ts`.

Local patch (2026-11-25): focus context also recognizes a replacement ring in a single static class string (including helper arguments and array items) or one Tailwind `@apply` declaration. Independent or interpolated strings and invisible rings remain reviewable.
