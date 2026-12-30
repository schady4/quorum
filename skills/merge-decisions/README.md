# merge-decisions

An agent skill for combining two diverged versions of a plan, spec or config.
A script merges everything that doesn't conflict. Your agent settles only the
real conflicts, with a reason for each.

It needs Node 18 or later, and no packages, network access or extra API keys.

## Install

Copy this folder to where your agent looks for skills. For Claude Code, that is
`~/.claude/skills/merge-decisions`. Then ask something like:

> Two agents revised this plan separately. Merge their versions.

## Try the script

```bash
node scripts/merge.mjs examples/base.json examples/a.json examples/b.json
node scripts/merge.mjs examples/base.json examples/a.json examples/b.json \
  --resolutions examples/resolutions.json
```

The first command stops on one conflict, the launch date. The second settles it
and prints the merged plan.

## Limits

- It compares whole values under flat keys. It does not merge text inside a value.
- It finds conflicts on the same key. The skill tells the agent to check for
  contradictions between different keys, but the script can't detect them.

Part of [Quorum](https://github.com/schady4/quorum). Apache-2.0, © 2026 Jarett Schadlich.
