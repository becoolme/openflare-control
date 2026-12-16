# External GitHub merge-queue / branch-protection action required

The CI workflow now accepts `merge_group` events and includes the executable
counter/skip gates in the normal quality lane. GitHub branch protection and
merge-queue enablement are repository settings outside the source checkout and
were **not** changed by this contract-test batch.

Required external operator action:

1. In the GitHub repository settings, enable the merge queue for the protected
   default branch if merge-queue deployment is desired.
2. Require the `quality` check from `.github/workflows/ci.yml` for merge-group
   validation. If downstream jobs are intended to block merge, require those
   checks explicitly as well; `quality` currently gates them in-workflow, but
   GitHub only sees per-job check names.
3. Keep the OpenAPI breaking-change exception tied to the explicit
   `api-breaking` pull-request label.
4. Do not mark external status checks as successful merely because workflows
   are skipped; skipped/conditional environment lanes must retain their owner
   and reason records in `contract/test-gates.v1.json`.

This file is documentation of external state only. It is not evidence that the
settings have been applied.
