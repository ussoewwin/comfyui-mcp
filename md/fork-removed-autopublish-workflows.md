# Fork Feature: Removed Tag-Triggered Auto-Publish Workflows

- **Scope**: `.github/workflows/release.yml`, `.github/workflows/mcp-registry.yml`
- **Repository**: `https://github.com/ussoewwin/comfyui-mcp` (`main`)
- **Fork commit**: `cdf829df` (workflow removal); guard test `src/__tests__/fork-no-tag-publish-workflows.test.ts`

---

## 1. What the fork removes

- `.github/workflows/release.yml` — upstream's **Release** workflow. On every `v*` tag push it runs the test suite, publishes the npm package `comfyui-mcp` and creates the GitHub Release.
- `.github/workflows/mcp-registry.yml` — upstream's **Publish to MCP Registry** workflow. On every `v*` tag push it waits for the npm version and publishes the MCP Registry entry.

## 2. Why

The fork owns neither the npm package nor the MCP Registry identity, so those workflows fail on every fork tag push:

- Release: `tag v1.0.2 does not match package.json version 1.3.1`
- Publish to MCP Registry: `comfyui-mcp@1.0.2 never appeared on npm` (after waiting 30 minutes)

## 3. How the removal survives upstream merges

- `git merge upstream/main` keeps a deletion while upstream does not touch the file.
- If upstream modifies one of the files, the merge conflicts (`deleted by us`). Resolve by keeping the deletion — `git rm .github/workflows/release.yml .github/workflows/mcp-registry.yml` — never by restoring upstream's copy.
- Guard test: `src/__tests__/fork-no-tag-publish-workflows.test.ts` fails when either file reappears, or when any workflow starts on a `v*` tag push.
- `desktop.yml` (its release job runs only on `desktop-v*` tags) is out of scope: the fork creates no `desktop-v*` tags.
