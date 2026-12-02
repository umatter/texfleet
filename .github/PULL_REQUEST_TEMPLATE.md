## What this changes

<!-- The outcome a user or operator would notice, and why. Link an issue if there is one. -->

## How it was tested

<!-- Which suites you ran, and for a fix, the regression group that fails without it. -->

## Checklist

- [ ] `pnpm test` passes locally (and `pnpm test:e2e` for a UI change)
- [ ] A bug fix comes with a regression in `e2e-regressions.mjs`
- [ ] The user page in `docs/` changed in the same commit as the behaviour it describes
- [ ] A changed decision is reflected in its `docs/internals/` paragraph
- [ ] New UI uses the colour tokens in `web/src/style.css`, not hardcoded colours
- [ ] I agree that this contribution is licensed under AGPL-3.0-or-later, like the rest of the project
