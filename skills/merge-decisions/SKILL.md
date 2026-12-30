---
name: merge-decisions
description: Merge two diverged versions of a plan, spec, config or set of decisions against their common starting point. Use when two agents, sessions or people changed the same plan separately and the results need combining, or when asked to reconcile, merge or compare competing decisions. A script merges everything that does not conflict; you settle only the real conflicts and record why. Not for merging source code, which git handles.
license: Apache-2.0
---

# Merge decisions

Combine two diverged versions without re-reasoning about everything. The script
does the mechanical merge. You judge only the keys both sides changed
differently.

Requires Node 18 or later. No packages, network or API keys.
Paths below are relative to this skill's folder.

## 1. Write three JSON files

Put them in a temporary folder unless the user wants to keep them:

- `base.json`: the decisions before the two sides split
- `a.json`: the first side's version, in full
- `b.json`: the second side's version, in full

Each file is one flat object, with one key per independent decision:

```json
{ "database": "Postgres", "launch": "March 3", "owner": "Ana" }
```

- Use the same key for the same decision in all three files.
- Copy wording unchanged when a side did not change a decision. Values are
  compared exactly, so rewording looks like a change.
- Leave a key out only if that side removed the decision.
- Values can be any JSON, but each one is compared as a whole. Split a decision
  into several keys if its parts can change separately.

If the starting point is unknown, ask for it or look in version history. Do not
invent one. If there truly is none, use `{}`: every difference in a shared key
then becomes a conflict, and nothing can be detected as removed.

## 2. Run the merge

```bash
node scripts/merge.mjs base.json a.json b.json --out merged.json
```

| Exit code | Meaning |
|---|---|
| 0 | Merged. `merged.json` is written. Go to step 4. |
| 1 | Conflicts. They are listed in the output and nothing is written. |
| 2 | Bad input. Read the error and fix the files. |

## 3. Settle the conflicts

For each conflict, look at `base`, `a` and `b`. A missing side means that side
removed the decision. Choose one side, or combine them if both intents fit.

Ask the user instead of choosing when the conflict turns on something you cannot
know, such as budget, priorities or who has the final say, or when a wrong
choice would be costly to undo.

Write `resolutions.json` with a reason for every conflict:

```json
{
  "launch": { "value": "March 17", "reason": "B's date allows for the security review A added." },
  "beta": { "remove": true, "reason": "A dropped the beta and B only renamed it." }
}
```

Then run it again:

```bash
node scripts/merge.mjs base.json a.json b.json --resolutions resolutions.json --out merged.json
```

The script rejects missing reasons, unsettled conflicts, and resolutions for
keys that did not conflict.

## 4. Check and report

Read the merged result as a whole. Two changes to different keys can merge
cleanly and still contradict each other, such as a smaller budget and a larger
team. The script cannot see this. Raise any contradiction with the user.

Then tell the user:

- the merged decisions
- each conflict, what was chosen and why
- what was taken from each side without a conflict
- any contradiction you found
