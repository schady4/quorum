// The merge-decisions skill ships its own copy of the merge rules so the folder
// works standalone. These checks run the real script and hold it to dag.ts.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { threeWayMerge, type BeliefState } from "../src/core/dag.js";

const skill = fileURLToPath(new URL("../skills/merge-decisions/", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "merge-decisions-"));
const out = join(dir, "out.json");

let passed = 0;
const failures: string[] = [];

function test(name: string, fn: () => void): void {
  rmSync(out, { force: true });
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
  }
}

function eq(actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`expected ${e}\n      got      ${a}`);
}

const sorted = (o: object) => Object.entries(o).sort(([x], [y]) => (x < y ? -1 : 1));

function runFiles(...args: string[]) {
  const r = spawnSync(process.execPath, [join(skill, "scripts/merge.mjs"), ...args], { encoding: "utf8" });
  return { code: r.status, err: r.stderr, report: r.stdout ? JSON.parse(r.stdout) : null };
}

/** Inputs are raw JSON text or values. */
function run(base: unknown, a: unknown, b: unknown, resolutions?: unknown) {
  const paths = [base, a, b, resolutions].flatMap((v, i) => {
    if (v === undefined) return [];
    const p = join(dir, `${i}.json`);
    writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v));
    return [p];
  });
  return runFiles(...paths.slice(0, 3), "--out", out, ...(resolutions === undefined ? [] : ["--resolutions", paths[3]]));
}

test("agrees with dag.ts on every one-key case, removals included", () => {
  const vals = [undefined, "x", "y", "z"];
  const base: BeliefState = {}, a: BeliefState = {}, b: BeliefState = {};
  vals.forEach((o, i) => vals.forEach((av, j) => vals.forEach((bv, k) => {
    const key = `k${i}${j}${k}`;
    if (o !== undefined) base[key] = o;
    if (av !== undefined) a[key] = av;
    if (bv !== undefined) b[key] = bv;
  })));
  const want = threeWayMerge(base, a, b);
  const first = run(base, a, b);
  eq(first.code, 1);
  eq(first.report.conflicts.map((c: { key: string }) => c.key).sort(), want.conflicts.map((c) => c.key).sort());

  const resolutions = Object.fromEntries(want.conflicts.map((c) => [c.key, { value: "R", reason: "test" }]));
  const second = run(base, a, b, resolutions);
  eq(second.code, 0);
  const expected = JSON.parse(JSON.stringify(want.merged));
  for (const c of want.conflicts) expected[c.key] = "R";
  eq(sorted(second.report.merged), sorted(expected));
});

test("a clean merge writes the file and says where each change came from", () => {
  const r = run({ x: 1, y: 1, z: 1 }, { x: 2, y: 1, z: 1 }, { x: 1, y: 1 });
  eq(r.code, 0);
  eq(JSON.parse(readFileSync(out, "utf8")), { x: 2, y: 1 });
  eq(r.report.changes, [{ key: "x", from: "a", removed: false }, { key: "z", from: "b", removed: true }]);
});

test("conflicts write nothing", () => {
  eq(run({ x: 1 }, { x: 2 }, { x: 3 }).code, 1);
  eq(existsSync(out), false);
});

test("a removal against a change is a conflict, and can resolve to removal", () => {
  const r = run({ x: 1 }, {}, { x: 3 });
  eq(r.report.conflicts, [{ key: "x", base: 1, b: 3 }]);
  eq(run({ x: 1 }, {}, { x: 3 }, { x: { remove: true, reason: "dropped" } }).report.merged, {});
});

test("null is a value, not a removal", () => {
  eq(run({ x: 1 }, { x: null }, { x: 1 }).report.merged, { x: null });
});

test("object key order is not a change", () => {
  eq(run({ x: { p: 1, q: 2 } }, { x: { q: 2, p: 1 } }, { x: { p: 9, q: 2 } }).report.merged, { x: { p: 9, q: 2 } });
});

test("keys that shadow Object.prototype survive", () => {
  const r = run("{}", '{"__proto__":"a","constructor":"c"}', "{}");
  eq(r.code, 0);
  eq(readFileSync(out, "utf8").replace(/\s/g, ""), '{"__proto__":"a","constructor":"c"}');
});

test("bad resolutions are rejected and write nothing", () => {
  const bad = [
    { x: { value: 2 } },
    { x: { value: 2, reason: " " } },
    { x: { reason: "no choice" } },
    { x: { value: 2, remove: true, reason: "both" } },
    { x: { value: 2, reason: "ok" }, typo: { value: 1, reason: "ok" } },
  ];
  for (const r of bad) {
    eq(run({ x: 1 }, { x: 2 }, { x: 3 }, r).code, 2);
    eq(existsSync(out), false);
  }
});

test("bad input exits 2 with a message", () => {
  for (const base of ["{oops", "[]", "null"]) {
    const r = run(base, {}, {});
    eq(r.code, 2);
    eq(r.err.startsWith("error: "), true);
  }
  eq(runFiles("only-one.json").code, 2);
});

test("the README example does what it says", () => {
  const files = ["base", "a", "b"].map((f) => join(skill, `examples/${f}.json`));
  const first = runFiles(...files);
  eq(first.code, 1);
  eq(first.report.conflicts.map((c: { key: string }) => c.key), ["launch"]);
  const second = runFiles(...files, "--resolutions", join(skill, "examples/resolutions.json"));
  eq(second.code, 0);
  eq(second.report.merged, { database: "SQLite", launch: "March 17", owner: "Ana", security: "External review before launch" });
});

rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
