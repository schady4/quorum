#!/usr/bin/env node
// Three-way merge of flat JSON decision files. Node 18+, no dependencies.
//
// Same rules as Quorum's threeWayMerge (src/core/dag.ts), kept self-contained so
// the skill folder works on its own. It adds JSON values, removals and
// resolutions. test/skill.test.ts checks that the two still agree.

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const USAGE = "usage: merge.mjs <base.json> <a.json> <b.json> [--resolutions <file>] [--out <file>]";

class InputError extends Error {}

function readObject(path) {
  let value;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new InputError(`${path}: ${err.message}`);
  }
  if (!isObject(value)) throw new InputError(`${path}: expected a JSON object`);
  return value;
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Key order never counts as a difference. */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObject(v)) {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/** undefined means absent, which JSON itself can never hold. */
const get = (state, key) => (Object.hasOwn(state, key) ? state[key] : undefined);
const same = (x, y) => canonical(x) === canonical(y);

function merge(base, a, b, resolutions) {
  const merged = [];
  const conflicts = [];
  const changes = [];
  const used = new Set();

  for (const key of new Set([base, a, b].flatMap(Object.keys))) {
    const [o, av, bv] = [base, a, b].map((state) => get(state, key));
    const aChanged = !same(av, o);
    const bChanged = !same(bv, o);
    let value = aChanged ? av : bv;

    if (aChanged && bChanged && !same(av, bv)) {
      if (!Object.hasOwn(resolutions, key)) {
        conflicts.push({ key, base: o, a: av, b: bv });
        continue;
      }
      const r = checkResolution(key, resolutions[key]);
      used.add(key);
      value = r.remove ? undefined : r.value;
      changes.push({ key, from: "resolution", removed: value === undefined, reason: r.reason });
    } else if (aChanged || bChanged) {
      const from = aChanged && bChanged ? "both" : aChanged ? "a" : "b";
      changes.push({ key, from, removed: value === undefined });
    }
    if (value !== undefined) merged.push([key, value]);
  }

  const unused = Object.keys(resolutions).filter((k) => !used.has(k));
  if (unused.length) throw new InputError(`resolutions for keys that did not conflict: ${unused.join(", ")}`);
  return { merged: Object.fromEntries(merged), conflicts, changes };
}

function checkResolution(key, r) {
  if (!isObject(r)) throw new InputError(`resolution for "${key}": expected an object`);
  if (typeof r.reason !== "string" || !r.reason.trim()) throw new InputError(`resolution for "${key}": needs a reason`);
  if (Object.hasOwn(r, "value") === (r.remove === true)) {
    throw new InputError(`resolution for "${key}": give either "value" or "remove": true`);
  }
  return r;
}

try {
  let args;
  try {
    args = parseArgs({ allowPositionals: true, options: { resolutions: { type: "string" }, out: { type: "string" } } });
  } catch (err) {
    throw new InputError(`${err.message}\n${USAGE}`);
  }
  if (args.positionals.length !== 3) throw new InputError(USAGE);

  const [base, a, b] = args.positionals.map(readObject);
  const resolutions = args.values.resolutions ? readObject(args.values.resolutions) : {};
  const { merged, conflicts, changes } = merge(base, a, b, resolutions);

  if (conflicts.length) {
    console.log(JSON.stringify({ status: "conflicts", conflicts, changes }, null, 2));
    process.exitCode = 1;
  } else {
    if (args.values.out) {
      try {
        writeFileSync(args.values.out, JSON.stringify(merged, null, 2) + "\n");
      } catch (err) {
        throw new InputError(`${args.values.out}: ${err.message}`);
      }
    }
    console.log(JSON.stringify({ status: "merged", merged, changes }, null, 2));
  }
} catch (err) {
  if (!(err instanceof InputError)) throw err;
  console.error(`error: ${err.message}`);
  process.exitCode = 2;
}
