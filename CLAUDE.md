# Working on Dubtitles

- **Before fixing an issue**, read the git history (`git log`, and `git show` for related commits) to see how the code got where it is.
- **When your changes are done**, suggest a commit message to the author: a short header line, then optionally a changelog-style body (one `-` line per change).
- **After fixing a bug**, bump the patch version (0.3.0 → 0.3.1). The version is in three places, and all three must stay the same:
  - `extension/manifest.json` (`"version"`)
  - `companion/pyproject.toml` (`version`)
  - `companion/uv.lock` (the `dubtitles` package entry)
