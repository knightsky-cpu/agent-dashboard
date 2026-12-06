# Track 3 lane T (terminal) · Codex builder brief

For: the Codex builder of lane T. Worktree `.worktrees/t3-t2`, one pass branch per pass, named by the lead. AGENTS.md applies in full. The owner's terminal decisions are in `terminal/docs/decisions-t0.md` (the design for this lane). If this brief and AGENTS.md disagree, AGENTS.md wins: stop and report.

## Lane rules

- **Files:** only the files a pass lists. Never `skill/`, `docs/`, `AGENTS.md`, `.gitignore`, or another lane's tests.
- **Scratch:** `.tmp/scratch/` holds Track 3's experiments. Read only what a pass names there. Never run its servers, never edit it.
- **Python:** standard library and `unittest` only, run with `python3 -I`, Python 3.9-compatible (`/usr/bin/python3` must pass too). Temporary files only through `tempfile.TemporaryDirectory()` under `.tmp/lane-t`.
- **No network, no new dependency, no download.** No `pip`, `npm`, `go get`.
- **Privacy:** nothing names a real machine, user, path, or the owner's other projects.

## Pass T2a · vendor the approved xterm pins

Branch `t3/t2a-vendor`. The owner approved these four packages on 2026-12-06, by name, version, source and SHA-256:

| Package | Version | Tarball (source: registry.npmjs.org) | Tarball SHA-256 |
|---|---|---|---|
| @xterm/xterm | 6.0.0 | `.tmp/scratch/pins/dl/xterm-6.0.0.tgz` | `908e66e04af6c8dc6b00dd3b54de088e2e81e5ed866284fd6c2fb3c2d1c7a3f6` |
| @xterm/addon-fit | 0.11.0 | `.tmp/scratch/pins/dl/addon-fit-0.11.0.tgz` | `26003b4517a132b64e4ff228fd88a5fda3fff5e606c76093f6dcff772e9ecec0` |
| @xterm/addon-webgl | 0.19.0 | `.tmp/scratch/pins/dl/addon-webgl-0.19.0.tgz` | `b51c9ca08dfd1b35e1f1b833334497a9a8412110569b26e03cb6e1ab7341fb61` |
| @xterm/addon-unicode11 | 0.9.0 | `.tmp/scratch/pins/dl/addon-unicode11-0.9.0.tgz` | `b665667792f916873fe946ba98cc98a1a742af08e163fb66e1c0809c120ca42e` |

**Files you may create:** everything under `terminal/vendor/`, and `tests/test_terminal_vendor.py`. Nothing else.

1. **Check the sources first.** Compute the SHA-256 of each tarball above. If any differs from the table, stop and report; copy nothing.
2. **Copy byte for byte**, from the extracted copies under `.tmp/scratch/pins/x/<name>-<version>/package/` (check them against the tarballs: extract each tarball into `.tmp/lane-t/` with Python's `tarfile` and compare bytes), these nine files and no others:
   - `terminal/vendor/xterm/xterm.mjs` ← `xterm-6.0.0/package/lib/xterm.mjs` (`b336ec65a086c056d4804b3d4c2347da5663d3f23c3f25be866467bd8857ad59`)
   - `terminal/vendor/xterm/xterm.css` ← `xterm-6.0.0/package/css/xterm.css` (`854a7c0fb70e8b1a083c16797ab827299fb18744f5ad34f227b48337e33293c6`)
   - `terminal/vendor/addon-fit/addon-fit.mjs` ← `addon-fit-0.11.0/package/lib/addon-fit.mjs` (`2d87e1bddc73be9111de8beee5370c3bb7aac9c94e18e6f245f02ca741ef1769`)
   - `terminal/vendor/addon-webgl/addon-webgl.mjs` ← `addon-webgl-0.19.0/package/lib/addon-webgl.mjs` (`5ac2cbbb8a861ba99176eda0ee91f10c08de32d091e3488edf699ad111131ebb`)
   - `terminal/vendor/addon-unicode11/addon-unicode11.mjs` ← `addon-unicode11-0.9.0/package/lib/addon-unicode11.mjs` (`37bb2d573c615661c875398be2a3497e02bd21d7202a5d1159f6ab70a8cfc2f2`)
   - each package's `LICENSE` to `terminal/vendor/<dir>/LICENSE` (the MIT licence requires its notice to travel with the code).
   Do not edit any file, including the trailing `sourceMappingURL` comment.
3. **Manifest** `terminal/vendor/SHA256SUMS`: one line per vendored file, `<sha256>  <path relative to terminal/vendor>`, sorted by path. Then `terminal/vendor/PINS.md`: the table above, the commit the four packages were built from (read it from each `package.json` if present; otherwise say "not recorded"), the date approved, and one sentence: these files are never edited; an update is a new owner approval.
4. **Test (TDD: write it first and watch it fail because the files are missing):** `tests/test_terminal_vendor.py`
   - every file listed in `SHA256SUMS` exists and its SHA-256 matches;
   - the five code-file hashes are also hard-coded in the test (so changing a file needs both the manifest and the test to change);
   - `terminal/vendor/` holds exactly the nine files plus `SHA256SUMS` and `PINS.md`, nothing else;
   - a negative case: a temp copy with one byte changed fails the same check (use the checker function on a temp folder).

## Verification

From the worktree root, each with a 120000 ms timeout:
- `mkdir -p .tmp/lane-t && TMPDIR="$PWD/.tmp/lane-t" python3 -I -m unittest discover -s tests -t . -p 'test_*.py' -v`
- the same with `/usr/bin/python3`
- `node --test --test-timeout=120000 tests/js/`

## Report

AGENTS.md §6 template, to `.tmp/lane-t/report-<pass>.md`, repeated as your final message.
