// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous availability gate for skipIf before Effect runtime starts.
import { existsSync } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous path join for Bun executable availability gate.
import { join } from "node:path";
import { expect, it } from "@effect/vitest";
import { beforeEach } from "vitest";
import { MutantSource, Reporter, TestRunner, type Mutant } from "@mutant-cafe/core";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { parseBunJunit, parseBunTestScript, readBunScript, selectBunRelatedTests } from "../src/BunTest.ts";
import { preflight } from "../src/Preflight.ts";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { runMutants, ScratchLive, TestRunnerLive } from "../src/index.ts";

// The Vitest host injects its own warning preload, which forces full-suite selection.
beforeEach(() => {
  const argv = process.execArgv;
  process.execArgv = [];
  return () => { process.execArgv = argv; };
});

const hasBun = (() => {
  if (process.versions.bun !== undefined) return true;
  const delimiter = process.platform === "win32" ? ";" : ":";
  const candidates = [
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, "bun")),
    ...(process.env.BUN_INSTALL ? [join(process.env.BUN_INSTALL, "bin", "bun")] : []),
    ...(process.env.HOME ? [join(process.env.HOME, ".bun", "bin", "bun")] : []),
  ];
  return candidates.some((candidate) => existsSync(candidate));
})();

it("only reads direct Bun commands and preserves filters after bare --bail", () => {
  expect(parseBunTestScript("echo bun test && vitest run")).toEqual(parseBunTestScript());
  expect(parseBunTestScript("bun run vitest")).toEqual(parseBunTestScript());
  expect(parseBunTestScript("MUTANT_CAFE_PROCESS_TOKEN=x mutant_cafe_process_ledger=y NODE_OPTIONS=z BUN_OPTIONS=q OK=yes bun test").env).toEqual({ OK: "yes" });
  expect(parseBunTestScript("bun test -- --bail --timeout=100").args).toEqual(["--", "--bail", "--timeout=100"]);
  expect(parseBunTestScript("bun test --bail test/unit").args).toEqual(["test/unit"]);
});

it("consumes test-name patterns before interpreting controlled flags or the terminator", () => {
  for (const flag of ["-t", "--test-name-pattern"]) {
    for (const pattern of ["--", "--timeout=100", "--bail", "--reporter", "--reporter-outfile=out.xml"]) {
      const parsed = parseBunTestScript(`bun test ${flag} '${pattern}' --timeout=1000 --bail -- ./test`);
      expect(parsed.args).toEqual([flag, pattern, "--", "./test"]);
      expect(parsed.baselineTimeout).toBe("1000");
    }
    for (const quote of ["''", '""']) {
      const empty = parseBunTestScript(`bun test ${flag} ${quote} --timeout=1000`);
      expect(empty.args).toEqual([flag, ""]);
      expect(empty.baselineTimeout).toBe("1000");
    }
    const chained = parseBunTestScript(`bun test --conditions -t ${flag} '--' --timeout=1000`);
    expect(chained.args).toEqual(["--conditions", "-t", flag, "--"]);
    expect(chained.baselineTimeout).toBe("1000");
    const value = parseBunTestScript(`bun test --conditions ${flag} --timeout=1000`);
    expect(value.args).toEqual(["--conditions", flag]);
    expect(value.baselineTimeout).toBe("1000");
  }
});

it("parses bun test script flags while stripping runner-controlled flags", () => {
  expect(parseBunTestScript("bun test --pass-with-no-tests")).toEqual({
    env: {},
    preArgs: [],
    args: [],
  });
  expect(
    parseBunTestScript(
      "NODE_ENV=test FOO=bar bun --env-file=.env.test test --preload ./setup.ts --bail=2 --timeout 3000 --reporter=junit --reporter-outfile=out.xml --concurrent test/unit",
    ),
  ).toEqual({
    env: { NODE_ENV: "test", FOO: "bar" },
    baselineTimeout: "3000",
    preArgs: ["--env-file=.env.test"],
    args: ["--preload", "./setup.ts", "--concurrent", "test/unit"],
  });
});

it("parses Bun JUnit XML timings and failure counts", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="3" assertions="4" failures="1" skipped="0" time="0.412">
  <testsuite name="test/math.test.ts" file="test/math.test.ts" tests="3" assertions="4" failures="1" skipped="0" time="0.250" hostname="host">
    <testsuite name="math" file="test/math.test.ts" line="5" tests="3" assertions="4" failures="1" skipped="0" time="0.030" hostname="host">
      <testcase name="adds" classname="math" time="0.012" file="test/math.test.ts" line="6" assertions="2" />
      <testcase name="subtracts" classname="math" time="0.025" file="test/math.test.ts" line="10" assertions="2" />
    </testsuite>
  </testsuite>
</testsuites>`;
  const parsed = parseBunJunit(xml);
  expect(parsed.tests).toBe(3);
  expect(parsed.failures).toBe(1);
  expect(parsed.errors).toBe(0);
  expect(parsed.testFiles).toEqual(["test/math.test.ts"]);
  expect(parsed.testFileDurations).toEqual({ "test/math.test.ts": 250 });
  expect(parsed.testDurations).toEqual({ "test/math.test.ts": 25 });
});

it.live("default Vitest preflight still refuses Bun scripts", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "bun-preflight-" }).pipe(Effect.flatMap(fs.realPath));
    yield* fs.writeFileString(
      `${root}/package.json`,
      JSON.stringify({ name: "bun-pkg", type: "module", scripts: { test: "bun test --pass-with-no-tests" } }),
    );
    const issues = yield* preflight(root, undefined, 10_000);
    expect(issues.some(issue => issue.kind === "runner")).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live("selects related bun test files via static import graph", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "bun-related-" }).pipe(Effect.flatMap(fs.realPath));
    yield* fs.makeDirectory(`${root}/src`, { recursive: true });
    yield* fs.makeDirectory(`${root}/test`, { recursive: true });
    yield* fs.writeFileString(`${root}/package.json`, JSON.stringify({ name: "bun-pkg", type: "module" }));
    yield* fs.writeFileString(`${root}/src/a.ts`, "export const a = 1;\n");
    yield* fs.writeFileString(`${root}/src/b.ts`, 'import { a } from "./a.ts"; export const b = a + 1;\n');
    yield* fs.writeFileString(`${root}/src/unrelated.ts`, "export const u = 99;\n");
    yield* fs.writeFileString(`${root}/src/side-effect.ts`, "console.log(42);\n");
    yield* fs.writeFileString(
      `${root}/test/b.test.ts`,
      'import { expect, test } from "bun:test"; import { b } from "../src/b.ts"; test("b", () => expect(b).toBe(2));\n',
    );
    yield* fs.writeFileString(
      `${root}/test/side-effect.test.ts`,
      'import "../src/side-effect.ts"; import { expect, test } from "bun:test"; test("se", () => expect(true).toBe(true));\n',
    );
    yield* fs.writeFileString(
      `${root}/test/unrelated.test.ts`,
      'import { expect, test } from "bun:test"; import { u } from "../src/unrelated.ts"; test("u", () => expect(u).toBe(99));\n',
    );

    expect(yield* selectBunRelatedTests(root, "src/a.ts")).toEqual(["./test/b.test.ts"]);
    expect(yield* selectBunRelatedTests(root, "src/side-effect.ts")).toEqual(["./test/side-effect.test.ts"]);
    expect(yield* selectBunRelatedTests(root, "src/unrelated.ts")).toEqual(["./test/unrelated.test.ts"]);
    expect(yield* selectBunRelatedTests(root, "src/a.ts", parseBunTestScript("bun test --preload ./setup.ts"))).toEqual([]);
    yield* fs.makeDirectory(`${root}/lib`);
    yield* fs.writeFileString(`${root}/lib/index.ts`, "export const fallback = 1;");
    yield* fs.writeFileString(`${root}/lib/package.json`, '{"main":"../src/a.ts"}');
    yield* fs.writeFileString(`${root}/test/package.test.ts`, 'import "../lib";');
    expect(yield* selectBunRelatedTests(root, "src/a.ts")).toEqual([]);
    yield* fs.remove(`${root}/lib`, { recursive: true });
    yield* fs.remove(`${root}/test/package.test.ts`);
    for (const [file, text] of [
      ["test/other.test.ts", 'import { a } from /* comment */ "../src/a.ts"'],
      ["test/other.test.ts", 'import /* comment */ "../src/a.ts"'],
      ["test/other.test.ts", 'console.log(globalThis.shared)'],
      ["test/other.test.ts", 'import { a } from "@/a"'],
      ["test/other.test.ts", 'mock.module("../src/a", () => ({}))'],
      ["tsconfig.json", '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}'],
      ["bunfig.toml", '[test]\npreload = ["./setup.ts"]'],
    ] as const) {
      yield* fs.writeFileString(`${root}/${file}`, text);
      expect(yield* selectBunRelatedTests(root, "src/a.ts")).toEqual([]);
      yield* fs.remove(`${root}/${file}`);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live("rejects absolute Windows paths and traversal in script arguments", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    for (const command of [
      "bun -- test -t ../outside.test.ts", "bun -- test --test-name-pattern C:/outside.test.ts",
      "bun -t test ../outside.test.ts", "bun --test-name-pattern test C:/outside.test.ts",
      "bun -t test -- -t ../outside.test.ts", "bun test -t", "bun test --test-name-pattern"]) {
      yield* fs.writeFileString(`${root}/package.json`, JSON.stringify({ scripts: { test: command } }));
      expect((yield* readBunScript(root).pipe(Effect.flip))._tag).toBe("TestSpawnError");
    }
    const prefixes = ["-- -t", "-- --test-name-pattern", "--conditions -t", "--conditions --test-name-pattern", "--preload -t"];
    const positional = prefixes.flatMap(prefix => ["../outside.test.ts", "C:/outside.test.ts", "D:\\outside.test.ts"].map(file => `${prefix} ${file}`));
    for (const arg of ["C:/tests", "D:\\tests", "--preload=C:/setup.ts", "..\\tests", ...positional]) {
      yield* fs.writeFileString(`${root}/package.json`, JSON.stringify({ scripts: { test: `bun test ${arg}` } }));
      expect((yield* readBunScript(root).pipe(Effect.flip))._tag).toBe("TestSpawnError");
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!hasBun)("preserves test-name regexes that resemble Windows paths or Bun options", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const runner = yield* TestRunner;
    for (const filter of [
      "-t '--'", "--test-name-pattern '--timeout=100'",
      String.raw`-i -t '\d+'`, String.raw`-i --test-name-pattern '\d+'`,
      String.raw`--trace-warnings -t '\d+'`, String.raw`--use-system-ca -t '\d+'`,
      String.raw`--trace-deprecation --test-name-pattern '\d+'`, String.raw`--tls-min-v1.2 -t '\d+'`,
      String.raw`--smol -t '\d+'`, String.raw`--no-env-file -t '\d+'`,
      String.raw`-t '\d+'`, String.raw`--concurrent -t '\d+'`, '--test-name-pattern="A: works"', String.raw`--test-name-pattern="\d+"`,
    ]) {
      const root = yield* fs.makeTempDirectoryScoped().pipe(Effect.flatMap(fs.realPath));
      yield* fs.writeFileString(`${root}/package.json`, JSON.stringify({ scripts: { test: `bun test ${filter} --timeout=10000` } }));
      yield* fs.writeFileString(`${root}/a.test.ts`, 'import {test} from "bun:test"; test("A: works 123 --timeout=100", () => {}); test("unwanted", () => { throw Error("wrong test"); });');
      const dir = { path: root, apply: () => Effect.void, revert: () => Effect.void };
      yield* runner.open!(dir, false, false, 1, "bun");
      yield* runner.baseline(dir, undefined, 15_000);
      if (filter === "-t '--'") {
        const run = yield* runner.runRelated(dir, "a.ts", 15_000, 500);
        expect(run.command.filter(arg => arg.startsWith("--timeout="))).toEqual(["--timeout=500"]);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(TestRunnerLive), Effect.provide(NodeServices.layer)),
  30_000,
);

it.live.skipIf(!hasBun)("keeps empty patterns and consumes option values exactly once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const runner = yield* TestRunner;
    for (const flag of ["-t", "--test-name-pattern"]) {
      for (const filter of [`${flag} ''`, `--conditions -t ${flag} '--'`, `--conditions -t ${flag} '--timeout=100'`]) {
        const root = yield* fs.makeTempDirectoryScoped().pipe(Effect.flatMap(fs.realPath));
        const dir = { path: root, apply: () => Effect.void, revert: () => Effect.void };
        yield* fs.writeFileString(`${root}/package.json`, JSON.stringify({ scripts: { test: `bun test ${filter} --timeout=1000` } }));
        yield* fs.writeFileString(`${root}/a.test.ts`, [
          'import {test} from "bun:test";',
          'test("--timeout=1000", () => {});',
          'test("unwanted", () => { throw Error("unfiltered test ran"); });',
        ].join("\n"));
        yield* runner.open!(dir, false, false, 1, "bun");
        if (filter.endsWith("''")) {
          const failure = yield* runner.baseline(dir, undefined, 15_000).pipe(Effect.flip);
          expect(failure._tag).toBe("BaselineFailed");
          if (failure._tag === "BaselineFailed") expect(failure.output).toContain("unfiltered test ran");
        } else {
          const baseline = yield* runner.baseline(dir, undefined, 15_000);
          expect(baseline.testCommand).toContain("--timeout=1000");
        }
        const run = yield* runner.runRelated(dir, "a.ts", 15_000, 50);
        expect(run.command).toContain("--timeout=50");
        expect(run.command).not.toContain("--timeout=1000");
        expect(run.status).toBe(filter.endsWith("''") ? "failed" : "untested");
      }
    }
  }).pipe(Effect.scoped, Effect.provide(TestRunnerLive), Effect.provide(NodeServices.layer)),
  30_000,
);

it.live.skipIf(!hasBun)("scores passing Bun fallback as untested and selected survivors as missed in runMutants", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped().pipe(Effect.flatMap(fs.realPath));
    const original = "export const value = 1;";
    const offset = original.indexOf("1");
    for (const file of ["used.ts", "unused.ts"]) yield* fs.writeFileString(`${root}/${file}`, original);
    yield* fs.writeFileString(`${root}/value.test.ts`, 'import { test, expect } from "bun:test"; import { value } from "./used"; test("positive", () => expect(value).toBeGreaterThan(0));');
    const mutation = (file: string): Mutant => ({
      id: file, file, functionName: "value", returnType: "number", genre: "FnValue",
      description: "replace 1 with 2", synthetic: false,
      span: { start: { line: 1, column: offset + 1 }, end: { line: 1, column: offset + 2 } },
      replacement: { startOffset: offset, endOffset: offset + 1, text: "2" },
    });
    const run = (items: Stream.Stream<Mutant>) => runMutants({
      runner: "bun", root, tsconfig: "tsconfig.json", include: ["*.ts"], exclude: [], functionFilter: [],
      jobs: 1, timeoutMultiplier: 5, minimumTimeoutMs: 15_000, neverTimeoutMs: 1_000, outDir: "mutants.out",
    }, items).pipe(
      Effect.provideService(MutantSource, { notMutated: () => Effect.succeed([]), generate: () => Stream.empty,
        checkViable: () => Effect.succeed({ viable: true, diagnostics: [] }) }),
      Effect.provideService(Reporter, { progress: () => Effect.void, write: () => Effect.void }),
    );
    const report = yield* run(Stream.make(mutation("unused.ts"), mutation("used.ts")));
    expect(report.results.map(result => result.outcome)).toEqual(["untested", "missed"]);
    expect(report.results[0]?.testCommand).not.toContain("./value.test.ts");
    expect(report.results[1]?.testCommand).toContain("./value.test.ts");

    // A passing marker before the noisy hanging test must survive diagnostic truncation.
    const clean = "export const work = () => Promise.resolve(1);";
    const startOffset = clean.indexOf("Promise.resolve");
    yield* fs.writeFileString(`${root}/used.ts`, clean);
    yield* fs.writeFileString(`${root}/value.test.ts`, [
      'import { test } from "bun:test"; import { work } from "./used";',
      'test("first", () => {});',
      'test("noisy", async () => { console.error("x".repeat(150000)); await work(); }, 12000);',
    ].join("\n"));
    const hang = yield* run(Stream.make({
      ...mutation("used.ts"), genre: "EffectNever" as const, functionName: "work",
      replacement: { startOffset, endOffset: clean.indexOf(";"), text: "new Promise(() => {})" },
    }));
    expect(hang.results[0]?.output).toContain("truncated");
    expect(hang.results[0]?.output).toContain("Bun test timed out");
    expect(hang.results[0]?.outcome).toBe("caught");
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(ScratchLive, TestRunnerLive)), Effect.provide(NodeServices.layer)),
  30_000,
);

it.live.skipIf(!hasBun)("fails empty, skip-only and filtered-out Bun baselines", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const runner = yield* TestRunner;
    for (const mode of ["empty", "skip", "filter"]) {
      const root = yield* fs.makeTempDirectoryScoped().pipe(Effect.flatMap(fs.realPath));
      if (mode === "skip") yield* fs.writeFileString(`${root}/a.test.ts`, 'import {test} from "bun:test"; test.skip("skip", () => {});');
      if (mode === "filter") {
        yield* fs.writeFileString(`${root}/a.test.ts`, 'import {test} from "bun:test"; test("pass", () => {});');
        yield* fs.writeFileString(`${root}/package.json`, JSON.stringify({ scripts: { test: "bun test missing-filter" } }));
      }
      const dir = { path: root, apply: () => Effect.void, revert: () => Effect.void };
      yield* runner.open!(dir, false, false, 1, "bun");
      const failure = yield* runner.baseline(dir, undefined, 15_000).pipe(Effect.flip);
      expect(failure._tag).toBe("BaselineFailed");
      if (failure._tag === "BaselineFailed") expect(failure.output).toContain("Bun baseline ran no tests");
    }
  }).pipe(Effect.scoped, Effect.provide(TestRunnerLive), Effect.provide(NodeServices.layer)),
  30_000,
);

it.live.skipIf(!hasBun)("drains noisy Bun tests while retaining a bounded diagnostic tail", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped().pipe(Effect.flatMap(fs.realPath));
    yield* fs.writeFileString(`${root}/noisy.test.ts`, 'import { test } from "bun:test"; test("noise", () => { console.log("x".repeat(2000000)); console.log("last marker"); });');
    const dir = { path: root, apply: () => Effect.void, revert: () => Effect.void };
    const runner = yield* TestRunner;
    yield* runner.open!(dir, false, false, 1, "bun");
    const run = yield* runner.runRelated(dir, "unused.ts", 15_000);
    expect(run.status).toBe("untested");
    expect(run.testsCollected).toBe(true);
    expect(run.output).toContain("truncated");
    expect(run.output).toContain("last marker");
    expect(run.output.length).toBeLessThan(66_000);
  }).pipe(Effect.scoped, Effect.provide(TestRunnerLive), Effect.provide(NodeServices.layer)),
  20_000,
);

it.live.skipIf(!hasBun)("includes indirect createRequire consumers alongside direct imports", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "bun-require-" }).pipe(Effect.flatMap(fs.realPath));
    yield* fs.writeFileString(`${root}/value.ts`, "export const value = 1;");
    yield* fs.writeFileString(`${root}/direct.test.ts`, 'import "./value"; import { test } from "bun:test"; test("direct", () => {});');
    yield* fs.writeFileString(`${root}/indirect.test.ts`, [
      'import { createRequire } from "node:module";',
      'import { test, expect } from "bun:test";',
      'const load = createRequire(import.meta.url);',
      'test("indirect", () => expect(load("./value.ts").value).toBe(1));',
    ].join("\n"));
    const dir = { path: root, apply: () => Effect.void, revert: () => Effect.void };
    const runner = yield* TestRunner;
    if (runner.open) yield* runner.open(dir, false, false, 1, "bun");
    yield* runner.baseline(dir, undefined, 15_000);
    yield* fs.writeFileString(`${root}/value.ts`, "export const value = 2;");
    const run = yield* runner.runRelated(dir, "value.ts", 15_000);
    expect(run.status).toBe("failed");
    expect(run.command).not.toContain("./direct.test.ts");
    expect(run.command.some(arg => arg.startsWith("--timeout="))).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(TestRunnerLive), Effect.provide(NodeServices.layer)),
  30_000,
);

it.live.skipIf(!hasBun)("runs preload-dependent tests in the full suite even with a direct importer", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "bun-preload-" }).pipe(Effect.flatMap(fs.realPath));
    process.execArgv = ["--conditions=source", "--preload", `${root}/setup.ts`];
    yield* fs.writeFileString(`${root}/package.json`, JSON.stringify({ scripts: { test: "bun test" } }));
    yield* fs.writeFileString(`${root}/value.ts`, "export const value = 1;");
    yield* fs.writeFileString(`${root}/setup.ts`, 'import { value } from "./value"; globalThis.value = value;');
    yield* fs.writeFileString(`${root}/direct.test.ts`, 'import "./value"; import { test } from "bun:test"; test("direct", () => {});');
    yield* fs.writeFileString(`${root}/indirect.test.ts`, 'import { test, expect } from "bun:test"; test("indirect", () => expect(globalThis.value).toBe(1));');
    const dir = { path: root, apply: () => Effect.void, revert: () => Effect.void };
    const runner = yield* TestRunner;
    if (runner.open) yield* runner.open(dir, false, false, 1, "bun");
    const baseline = yield* runner.baseline(dir, undefined, 15_000);
    expect(baseline.testCommand).toContain("--conditions=source");
    expect(baseline.testCommand).toContain(`--preload=${root}/setup.ts`);
    yield* fs.writeFileString(`${root}/value.ts`, "export const value = 2;");
    const run = yield* runner.runRelated(dir, "value.ts", 15_000);
    expect(run.status).toBe("failed");
    expect(run.command).not.toContain("./direct.test.ts");
  }).pipe(Effect.scoped, Effect.provide(TestRunnerLive), Effect.provide(NodeServices.layer)),
  30_000,
);

it.live.skipIf(!hasBun)("runs bun test baseline, catches failing mutants, misses surviving mutants, and handles timeouts", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "bun-e2e-" }).pipe(Effect.flatMap(fs.realPath));
    yield* fs.makeDirectory(`${root}/src`, { recursive: true });
    yield* fs.makeDirectory(`${root}/test`, { recursive: true });
    yield* fs.writeFileString(
      `${root}/package.json`,
      JSON.stringify({ name: "bun-e2e", type: "module", scripts: { test: "MC_TEST=yes bun test --timeout=10000 --pass-with-no-tests" } }),
    );
    yield* fs.writeFileString(`${root}/src/calc.ts`, "export const add = (a: number, b: number) => a + b;\n");
    yield* fs.writeFileString(
      `${root}/test/calc.test.ts`,
      'import { expect, test } from "bun:test"; import { add } from "../src/calc.ts"; test("add", () => { expect(process.env.MC_TEST).toBe("yes"); expect(add(2, 3)).toBe(5); });\n',
    );
    const dir = { path: root, apply: () => Effect.void, revert: () => Effect.void };
    const runner = yield* TestRunner;

    if (runner.open) yield* runner.open(dir, false, false, 3, "bun");
    const baseline = yield* runner.baseline(dir, undefined, 15_000);
    expect(baseline.testCommand).toContain("--timeout=10000");
    expect(baseline.testCommand[1]).toBe("test");
    expect(baseline.runnerMode).toBe("cold");
    expect(baseline.unreliable).toEqual([]);
    expect(Object.keys(baseline.testDurations ?? {})).toContain("test/calc.test.ts");

    // A leading global flag would dispatch this script instead of the native test subcommand.
    yield* fs.writeFileString(`${root}/package.json`, JSON.stringify({ scripts: { test: "exit 42" } }));
    const fallback = yield* runner.runRelated(dir, "src/no-importers.ts", 15_000);
    expect(fallback.status).toBe("untested");
    expect(fallback.testsCollected).toBe(true);
    expect(fallback.command).not.toContain("./test/calc.test.ts");

    // Surviving mutant (still passes)
    yield* fs.writeFileString(`${root}/src/calc.ts`, "export const add = (a: number, b: number) => a + b + 0;\n");
    const missed = yield* runner.runRelated(dir, "src/calc.ts", 15_000);
    expect(missed.status).toBe("passed");
    expect(missed.command).toContain("./test/calc.test.ts");
    expect(missed.testsCollected).toBe(true);

    // Caught mutant (fails assertion)
    yield* fs.writeFileString(`${root}/src/calc.ts`, "export const add = (a: number, b: number) => a - b;\n");
    const caught = yield* runner.runRelated(dir, "src/calc.ts", 15_000);
    expect(caught.status).toBe("failed");

    // Hanging mutant (outer deadline)
    yield* fs.writeFileString(
      `${root}/src/calc.ts`,
      "export const add = (_a: number, _b: number) => { while (true) {} };\n",
    );
    const timedOut = yield* runner.runRelated(dir, "src/calc.ts", 1_500, 500);
    expect(timedOut.status).toBe("timedOut");
    expect(timedOut.command).toContain("--timeout=500");
    yield* fs.writeFileString(`${root}/test/calc.test.ts`, 'import { test } from "bun:test"; test.skip("skip", () => {});');
    expect((yield* runner.runRelated(dir, "src/calc.ts", 15_000)).status).toBe("untested");
    yield* fs.remove(`${root}/test/calc.test.ts`);
    expect((yield* runner.runRelated(dir, "src/calc.ts", 15_000)).status).toBe("untested");
  }).pipe(Effect.scoped, Effect.provide(TestRunnerLive), Effect.provide(NodeServices.layer)),
  30_000,
);
