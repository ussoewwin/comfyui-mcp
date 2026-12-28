// Fork feature: the tag-triggered auto-publish workflows are removed in this
// fork and must stay removed across upstream merges.
//
// Upstream's release.yml publishes npm + creates the GitHub Release on every
// `v*` tag push; mcp-registry.yml then publishes the MCP Registry entry. The
// fork owns neither the npm package nor the registry identity, so both failed
// on the fork's v1.0.2 tag push (release: tag v1.0.2 does not match
// package.json version 1.3.1; registry: waited 30 minutes for comfyui-mcp@1.0.2
// on npm, which never appeared).
//
// A merge from upstream keeps a deletion while upstream does not touch the
// file; if it does, the merge conflicts (deleted by us) and the deletion must
// win. This guard fails the suite when a merge accidentally restores either
// file, or adds another workflow that auto-runs on a v* release tag.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflowsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".github", "workflows");
const REMOVED = ["release.yml", "mcp-registry.yml"];

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

describe("fork: tag-triggered auto-publish workflows stay removed", () => {
  it("reads the workflow directory (guards a vacuous pass)", () => {
    expect(readdirSync(workflowsDir)).toContain("ci.yml");
  });

  for (const file of REMOVED) {
    it(`.github/workflows/${file} is absent`, () => {
      expect(existsSync(join(workflowsDir, file))).toBe(false);
    });
  }

  it("no workflow starts on a push of a v* release tag", () => {
    const offenders = readdirSync(workflowsDir)
      .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
      .filter((f) => {
        const doc = parse(readFileSync(join(workflowsDir, f), "utf8")) as { on?: unknown };
        const on = doc?.on;
        if (!on || typeof on !== "object") return false;
        const push = (on as { push?: unknown }).push;
        if (!push || typeof push !== "object") return false;
        const tags = (push as { tags?: unknown }).tags;
        if (!Array.isArray(tags)) return false;
        return tags.some((t) => typeof t === "string" && globToRegExp(t).test("v1.0.2"));
      });
    expect(offenders).toEqual([]);
  });
});
