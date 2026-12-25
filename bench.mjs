// Offline A/B against the exact production file in Git. No CLI or live logs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fakeChild, message, text as body } from "./fixture.mjs";

const baseline = "27eacef537ed7a34dd88bfa43358a5a69da4954d";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-bench-"));
const record = text => JSON.stringify(message(text));

async function load(label, source) {
  source = source.replaceAll("\r\n", "\n");
  const file = path.join(dir, label + ".mjs");
  // Only expose the tool definitions for compatibility checking.
  fs.writeFileSync(file, source + "\nexport { TOOLS as schema };\n");
  const { createBridge, schema } = await import(pathToFileURL(file));
  let child;
  const bridge = createBridge({
    logDir: dir,
    launch() {
      child = fakeChild();
      return child;
    },
  });
  const lines = code => code.split("\n").filter(s => s.trim()).length;
  const start = source.indexOf("function tool(");
  const tools = source.slice(start < 0 ? source.indexOf("const TOOLS =") : start, source.indexOf("export function createBridge"));
  console.log(label, Buffer.byteLength(source), "bytes,", lines(source), "nonempty lines. Tool definitions:",
    Buffer.byteLength(tools), "bytes,", lines(tools), "nonempty lines.");
  return { bridge, schema, child: () => child };
}

function streamCase(text, chunkSize, repeats = 1) {
  const bytes = Buffer.from(record(text));
  const chunks = [];
  for (let i = 0; i < bytes.length; i += chunkSize) chunks.push(bytes.subarray(i, i + chunkSize));
  return async ({ bridge, child }) => {
    let elapsed = 0;
    for (let i = 0; i < repeats; i++) {
      const start = performance.now();
      const result = bridge.call("codex_exec", { prompt: "fixture" });
      for (const chunk of chunks) child().stdout.write(chunk);
      child().emit("close", 0);
      const output = await result;
      elapsed += performance.now() - start;
      assert.equal(output.isError, false);
      assert.ok(body(output).endsWith("\n\n" + text));
    }
    return elapsed;
  };
}

function logCase(group) {
  const records = Array.from({ length: 256 }, (_, i) => record("event-" + i) + "\n");
  const chunks = [];
  for (let i = 0; i < records.length; i += group) {
    chunks.push(Buffer.from(records.slice(i, i + group).join("")));
  }
  return async ({ bridge, child }) => {
    const start = performance.now();
    const result = await bridge.call("codex_start", { prompt: "fixture" });
    const id = body(result).match(/job_id: (\S+)/)[1];
    for (const chunk of chunks) child().stdout.write(chunk);
    child().emit("close", 0);
    const status = await bridge.call("codex_status", { job_id: id });
    const elapsed = performance.now() - start;
    assert.ok(body(status).endsWith("最终输出 ---\nevent-255"));
    const log = fs.readFileSync(bridge.jobs.get(id).logFile, "utf8");
    assert.deepEqual([...log.matchAll(/\[回复\] event-(\d+)/g)].map(m => Number(m[1])), records.map((_, i) => i));
    return elapsed;
  };
}

async function polling({ bridge, child }) {
  while (bridge.jobs.size < 100) {
    await bridge.call("codex_start", { prompt: "fixture" });
    child().emit("close", 0);
  }
  const params = { job_id: bridge.jobs.keys().next().value };
  const start = performance.now();
  let failures = 0;
  for (let i = 0; i < 10_000; i++) failures += Number((await bridge.call("codex_status", params)).isError);
  const elapsed = performance.now() - start;
  assert.equal(failures, 0);
  return elapsed;
}

const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const big = "x".repeat(1024 ** 2);
const cases = [
  ["1000 x 128 B replies", streamCase(big.slice(0, 128), 1024, 1000)],
  ["1 MiB / 16 KiB", streamCase(big, 16 * 1024)],
  ["1 MiB / 1 KiB", streamCase(big, 1024)],
  ["1 MiB / 256 B", streamCase(big, 256)],
  ["256 log events / 1 per chunk", logCase(1)],
  ["256 log events / 128 per chunk", logCase(128)],
  ["10k status calls / 100 closed", polling],
];
const versions = [];
try {
  console.log(process.version, process.platform, process.arch, "baseline", baseline);
  versions.push(await load("before", execFileSync("git", ["show", baseline + ":server.mjs"], { encoding: "utf8" })));
  versions.push(await load("after", fs.readFileSync(new URL("./server.mjs", import.meta.url), "utf8")));
  assert.equal(versions[1].schema.length, 6);
  assert.deepEqual(versions[1].schema, versions[0].schema);
  assert.equal(JSON.stringify(versions[1].schema), JSON.stringify(versions[0].schema));
  console.log("All six tool schemas match. One warmup, median of five paired runs (ms), alternating order.");
  for (const [name, run] of cases) {
    const samples = [[], []];
    for (let i = 0; i < 6; i++) {
      for (const index of i % 2 ? [1, 0] : [0, 1]) {
        const value = await run(versions[index]);
        if (i) samples[index].push(value);
      }
    }
    const [before, after] = samples.map(median);
    console.log(name, before.toFixed(3), "->", after.toFixed(3), (before / after).toFixed(2) + "x");
  }
} finally {
  for (const { bridge } of versions) bridge.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
