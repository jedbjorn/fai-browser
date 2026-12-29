# CI maintenance

Before every push, run `npm run test:prepush`: the browserless suite with a 300-second timeout, then
`node scripts/secret-scan.mjs --baseline`. Also run the affected test files with the
[memory cap](../../CONTRIBUTING.md#running-the-tests).

The scan passes when no file-and-rule pair exceeds its reviewed count in `scripts/secret-scan-baseline.json`.
New or growing pairs fail with their path, rule and excess count; scanner or baseline errors exit 2. Lower counts
pass. The baseline contains only paths, rule names and counts, so it cannot detect replacing one candidate with
another at the same count. Review the diff too. Only after reviewing new findings, run
`node scripts/secret-scan.mjs --update-baseline`, review the sorted baseline diff and include it with your change.
The command reports how many pairs changed. Unflagged `node scripts/secret-scan.mjs` remains the full publication
audit: it reports every finding and still fails when findings exist. No git hook is installed.

## The supported browser

CI and Release call `.github/workflows/firefox.yml`. It downloads Mozilla Firefox **162.0.1** for Linux x64 and checks
the archive against its pinned SHA-512 before extracting it under `RUNNER_TEMP`. The checksum comes from that version's
Mozilla `SHA512SUMS`. Keeping both in the workflow avoids runner-image version drift and Ubuntu's Snap restriction on
native messaging. Update the version, URL and checksum together after testing the new build.

The job runs `npm run smoke:firefox`, then the real-Firefox approval and panel tests serially. Each harness creates a
temporary home and profile; the smoke and approval tests also create their own FAI_HOME and service port. Firefox runs
headlessly through Marionette, with no user profile. The job checks the installed version and sets
`FAI_REQUIRE_FIREFOX=1`, so an absent executable fails instead of producing skipped tests. Locally, set `FIREFOX_PATH`
to your installed full Firefox binary; Snap and Flatpak cannot reach the smoke's native host.

The Firefox job runs on every CI event. Release depends on its success before starting the job that signs; the
Firefox job has no signing secrets. Repository branch-protection settings are separate: this change does not edit
them. Keep the Firefox check required alongside the existing checks when configuring branch protection.

## Runner shortages

`.github/workflows/retry-ci.yml` listens for completed **CI** runs. It reads the latest jobs and their Checks API
annotations, including every page. It retries only when every failed or cancelled job has no runner, no steps, and
exactly the runner-not-acquired failure annotation. Notices about macOS capacity are allowed; another failure, a test
step, a timeout, missing data or an API error prevents a retry. Attempts 1 and 2 can request a retry; attempt 3 cannot.
A fresh run read before the write rejects stale events and a concurrent manual retry.

The workflow uses only `actions: write` (read run/jobs, request retry) and `checks: read` (annotations). It never checks
out code, reads artifacts or executes PR scripts. One `rerun-failed-jobs` request retries the validated failures
together, including cancellations, preserving successful jobs. GitHub also restarts dependent jobs on a retry; the CI
jobs are independent, and a contract test requires reviewing this assumption before adding dependencies. Public PRs
remain on disposable, free hosted runners; this change adds no local runner or paid runner label.

## Verify after merge

A [`workflow_run` workflow](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)
only becomes active on the default branch. Local mocks and static checks can verify its
decisions and permissions before merge; they cannot prove event delivery, the deployed token's API access or the
actual retry request. Do not trigger a signed release just to check the Firefox gate.

1. Once merged to `main`, run `gh workflow view retry-ci.yml --repo jedbjorn/fai-browser` and check its contents. Let
   a new CI run complete; runs of the workflow from before this merge do not test the new definition.
2. On the next shortage-only CI failure, set `run_id` to its numeric Actions run ID. Read the attempt and jobs:

   ```sh
   gh api "repos/jedbjorn/fai-browser/actions/runs/$run_id" --jq '{run_attempt,status,conclusion}'
   gh api --paginate "repos/jedbjorn/fai-browser/actions/runs/$run_id/jobs?filter=latest&per_page=100" \
     --jq '.jobs[] | {id,name,conclusion,runner_name,steps,check_run_url}'
   ```

   For each cancelled/failed job, take the numeric check ID from `check_run_url` and read
   `gh api --paginate repos/jedbjorn/fai-browser/check-runs/CHECK_ID/annotations`. Verify the exact shortage message,
   empty steps and absent runner. A real shortage is required; a manual cancellation is not equivalent.
3. Run `gh run list --workflow retry-ci.yml --repo jedbjorn/fai-browser --limit 10`. Inspect the matching workflow
   with `gh run view RETRY_RUN_ID --repo jedbjorn/fai-browser --log`. Expect `Requested retry 1 of 2` (or `2 of 2`),
   then verify the source CI run advanced to attempt 2 (or 3). Compare its latest job IDs with those in step 2:
   successful jobs must keep their IDs, and only the unacquired jobs must get new executions.
4. If the shortage repeats, verify one more retry to attempt 3 and no attempt 4. On an ordinary CI test failure,
   verify the retry log says `No retry` and the source attempt does not advance. On success the retry job is skipped.
   If no further capacity shortage occurs, the live positive path and two-retry limit remain unverified; the local
   mocked tests cover both without starting hosted work.
