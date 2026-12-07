# Settings TUI verification

Worktree `/home/jnsn/RoutePick-settings-tui`, branch `feat/settings-tui`, starting commit `f625e6c`. Verification ran on Linux with Bun 1.4.5 from `/home/jnsn/.bun/bin/bun`.

## PR delivery and release-chain verification

- Fetched `origin/main` and rebased the implementation onto `262599d` (two README/installer commits after `f625e6c`). Rebase completed without conflicts. The original user checkout was not modified.
- GitHub has the published prerelease `v0.1.0-beta.1`, with four platform archives and `SHA256SUMS`; `/releases/latest` returns 404 because this is a prerelease. `scripts/install-release.sh` on main pins that tag. It maps Linux/macOS x64/ARM64, downloads checksums and the archive, verifies SHA-256, extracts it and runs the archive's `install.sh`. It does not build the current branch. The release installer is unchanged by this PR.
- Important existing divergence: release tag `838147f` contains `.github/workflows/beta.yml`, `package:release`, and tunnel-install support that are **not on main**. The workflow checks out the triggering release ref, runs frozen install/typecheck/tests and packages all four platforms; it triggers only on `release/v*-beta.*` branches and `v*-beta.*` tags, not PRs. No workflow was added or triggered and no release was published here.
- Both main's `build` and the tagged `package:release` compile `src/cli.ts`, which imports `setup.ts` and the new `settings-screen.ts`. No separate prebuilt UI asset or source-list update is required.
- Re-ran on the rebased feature branch: `bun test` (10 passing, 96 assertions), `bun run typecheck`, all seven offline PTY groups, `bun run build`, and `git diff --check`: all passed. Built Linux x64 binary entered the new dashboard and exited via Esc with alternate-screen restoration and an unchanged isolated `{}` config. CLI help and embedded Xray license smoke tests passed.
- Separately cloned the repository into scratch, checked out `v0.1.0-beta.1`, and made an **uncommitted local integration rehearsal** of the feature branch. Only README conflicted; for this build-only experiment the tagged README was retained. No production/release source was overwritten. On that combined tree: frozen install, 11 unit tests/101 assertions, typecheck, seven offline PTY groups and `bun run package:release` passed. Extracted the resulting Linux x64 archive, ran its real `install.sh --bin-dir <scratch>/installed` without tunnel flags/sudo, and confirmed the installed binary displays the new settings dashboard and restores the terminal on Esc. These scratch artifacts are verification only, not a published beta or a new release.
- Delivery requires merging this PR, incorporating the TUI into the actual release source line (or bringing existing release infrastructure to main, resolving the README divergence), preparing a new version/tag, passing the four-platform release matrix, publishing archives/checksums, then updating the install script's pinned tag. Merge alone, or publishing another release without changing the pin, does not update ordinary installs. Those release actions require separate authorization.
- macOS and ARM64 artifacts were not built/executed locally. No VPN, live subscription or network-routing test was run. Build network access was limited to upstream Xray/license downloads and package installation.

## Baseline

```sh
export PATH=/home/jnsn/.bun/bin:$PATH
bun --version
bun install --frozen-lockfile
bun test
bun run typecheck
```

Bun reported `1.4.5`. The frozen install exited 0 with OpenTUI 0.1.97, Bunli Core 0.9.1 and Bunli Runtime 0.3.2. The baseline suite ran 10 tests across 4 files with 10 passing, 0 failing, and 96 assertions. Typecheck exited 0.

## Red–green cycles

Each row adds a scenario to `scripts/settings-tui-pty.py`. The command before and after the corresponding implementation was `PATH=/home/jnsn/.bun/bin:$PATH python3 scripts/settings-tui-pty.py`. The final key-compatibility green run also passed `--write-demo`.

| Slice | Red, exit 1 | Green, exit 0 |
| --- | --- | --- |
| Dashboard | The original no-argument menu did not enter the alternate screen. | Dashboard groups, current values, Escape and terminal restoration passed. |
| Mode and navigation | The earlier mode editor lacked the tested `Esc Back` hint. | One screen handles mode editing, Escape, saving, selection retention, a resize to 36 × 7, status and Ctrl+C. |
| Service editing | The old editor lacked the selected `› Demo check` row in the shared screen. | Invalid HTTP status stays in the editor. Escape discards unfinished changes. A completed edit saves status 204 to a file with mode 0600. The harness composes ANSI frame diffs into the current screen before matching text. |
| Masked import | Replacing a link displayed the generic add screen. | Replacement and first-run import share the settings screen. F2 toggles HWID. Synthetic tokens stay out of terminal output. Escape, Ctrl+C and SIGTERM restore the terminal. SIGTERM retains Bunli’s exit status 1. |
| Compact filters and existing values | At 36 columns the filter footer clipped `Esc Back`. | The compact footer fits, Space toggles a previously saved country, an unavailable location remains selected, and the route-check readiness error returns to the dashboard. Accepting an existing multiline value over 1,000 characters preserves it. |
| Existing keyboard shortcuts | `k` left the selection on Check routes. Enter therefore reached readiness checks on the offline fixture. | `k` opens the mode-selection path and `n` answers the service confirmation. The other keyboard and persistence checks still pass. |

## Review fixes

Both PTY regressions ran against the original implementation before the fixes.

| Slice | Red, exit 1 | Green, exit 0 |
| --- | --- | --- |
| Dashboard signal cleanup | After SIGHUP, the harness saw signal termination and no alternate-screen exit. | Both SIGHUP and SIGQUIT terminate by the original signal after leaving the alternate screen, showing the cursor, disabling bracketed paste and restoring the original PTY settings. |
| Explicit service response text replacement | Enter preserved the stored newline. Clearing with Ctrl+U and typing `alpha beta` also saved the original multiline value. | Enter preserves the original multiline value, including after pressing Delete at the end of the field. Ctrl+U followed by typing `alpha beta` saves exactly that single line. The existing check for untouched multiline text over 1,000 characters still passes. |

The review run used `bun test`, `bun run typecheck`, `python3 scripts/settings-tui-pty.py` and `git diff --check`. All commands exited 0. Unit tests reported 10 passing, 0 failing, and 96 assertions across 4 files. The PTY harness passed all seven scenario groups using offline fixtures.

## Verification before review fixes

```sh
export PATH=/home/jnsn/.bun/bin:$PATH
bun test
bun run typecheck
python3 scripts/settings-tui-pty.py --write-demo
git diff --check
```

- `bun test` exited 0 with 10 passing, 0 failing, and 96 assertions across 4 files.
- `bun run typecheck` exited 0 with no diagnostics.
- The PTY harness exited 0 in all five scenarios. It launches a scratch `routepick` symlink to the repository’s executable entry point. It checks alternate-screen exit, cursor visibility, bracketed-paste reset and the original PTY settings. The command generated [the plain-text PTY capture](settings-tui-demo.txt).
- `git diff --check` exited 0.

With `ROUTEPICK_CONFIG` set to `$PWD/.scratch/settings-tui/empty.json` and `XDG_CONFIG_HOME` set to `$PWD/.scratch/settings-tui`, the CLI smoke commands also exited 0.

| Command | Observed result |
| --- | --- |
| `bun src/cli.ts` with redirected stdout | Help lists `configure`. |
| `bun src/cli.ts run --help` | Help lists `--mode` and `--config`. |
| `bun src/cli.ts status --config "$ROUTEPICK_CONFIG"` | Prints `RoutePick is not running for this configuration.` |

The PTY fixtures use only worktree-local scratch files. The harness rejects network fetches and Bun child processes, and asserts that none were attempted. OpenTUI’s embedded Yoga WebAssembly uses a local `data:` URL, which the harness allows. The captured terminal frames use synthetic values and contain no subscription URL. The config schema, lockfile, CLI definitions and VPN runner logic are unchanged. Live subscription import, route probing, VPN activation and macOS terminal behavior were outside this verification.
