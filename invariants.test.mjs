import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fixture, message, text } from "./fixture.mjs";
import { handleRequest, isUsableBinary } from "./server.mjs";

const modes = ["codex_exec", "codex_reply", "codex_start"];
const line = evt => JSON.stringify(evt) + "\n";
const outputPath = child => child.args[child.args.indexOf("-o") + 1];

test("F1: 960 terminal traces across exec/reply/start agree with the history predicate", async t => {
  const f = fixture(t);
  const events = {
    E: { type: "error", message: "retry" },
    C: { type: "turn.completed" },
    F: { type: "turn.failed", error: { message: "fatal" } },
  };
  const traces = [""];
  for (const trace of traces) {
    if (trace.length < 3) for (const letter of Object.keys(events)) traces.push(trace + letter);
  }
  let cases = 0;
  for (const trace of traces) {
    const chunks = [line(message("answer")), line(message("progress", "commentary")),
      ...[...trace].map(letter => line(events[letter]))];
    // This oracle reads the complete history, independent of the bridge's mutable flags.
    const failed = trace.includes("F") || trace.lastIndexOf("E") > trace.lastIndexOf("C");
    for (const [code, signal] of [[0], [1], [null, "SIGTERM"], [0, "SIGTERM"]]) {
      const error = failed || code !== 0 || !!signal;
      for (const file of [undefined, "file"]) {
        for (const name of modes) {
          const result = await f.run(name, { chunks, code, signal, file });
          const label = JSON.stringify({ name, trace, code, signal, file });
          assert.equal(result.isError, error, label);
          assert.ok(text(result).endsWith("\n" + (file || (error ? "progress" : "answer"))), label);
          assert.equal(text(result).includes("--- 部分输出 ---"), error, label);
          assert.equal(text(result).includes("--- 最终输出 ---"), !error && name === "codex_start", label);
          if (trace.includes("F")) assert.match(text(result), /错误信息 ---\nfatal/, label);
          if (file) assert.equal(fs.existsSync(outputPath(f.child())), false, label);
          cases++;
        }
      }
    }
  }
  assert.equal(cases, 960);
});

test("F2: every two-piece byte split, mixed delimiters, UTF-8, blank lines and final LF", async t => {
  const f = fixture(t);
  const final = "多字节 🛰️\n下一行";
  const stream = " \r\n" + JSON.stringify({ type: "thread.started", session_id: "会话🌏" }) + "\r\n" +
    line(message("阶段", "commentary")) + "\n" + JSON.stringify(message(final));
  for (const suffix of ["", "\n"]) {
    const bytes = Buffer.from(stream + suffix);
    for (let split = 0; split <= bytes.length; split++) {
      const chunks = [bytes.subarray(0, split), bytes.subarray(split)];
      for (const name of modes) {
        const result = await f.run(name, { chunks });
        assert.equal(result.isError, false, name + " split " + split);
        assert.match(text(result), /session_id: 会话🌏/);
        assert.ok(text(result).endsWith("\n" + final));
      }
    }
  }
});

test("F2: fragmented large line, invalid tails and the existing parse-error fallback rules", async t => {
  const f = fixture(t);
  const huge = "🌍中文".repeat(64 * 1024);
  const bytes = Buffer.from(JSON.stringify(message(huge)));
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 127) chunks.push(bytes.subarray(i, i + 127));
  for (const name of modes) {
    const result = await f.run(name, { chunks });
    assert.ok(text(result).endsWith("\n" + huge));
    for (const [extra, fail] of [
      [{}, true], [{ file: "independent" }, false],
      [{ events: [message("answer"), { type: "turn.completed" }] }, false],
    ]) {
      const answer = await f.run(name, { tail: '{"type":', ...extra });
      assert.equal(answer.isError, fail);
      if (fail) assert.match(text(answer), /JSONL/);
      else assert.ok(text(answer).endsWith(extra.file || "answer"));
    }
  }
});

test("F2: malformed nested error objects cannot escape the stream or suppress failure", async t => {
  const f = fixture(t);
  const invalid = { type: "turn.failed", error: { message: { toString: "invalid" } } };
  for (const mode of modes) {
    const output = await f.run(mode, { tail: JSON.stringify(invalid), file: "partial" });
    assert.equal(output.isError, true);
    assert.match(text(output), /turn.failed/);
    assert.ok(text(output).endsWith("部分输出 ---\npartial"));
  }
});

test("F3: one append per nonempty progress chunk, all lines live, bounded event suffix", async t => {
  const f = fixture(t);
  const task = await f.start();
  const { job, child } = task;
  const append = t.mock.method(fs, "appendFileSync");
  const expected = Array.from({ length: 241 }, (_, i) => "e" + i);
  const read = () => [...fs.readFileSync(job.logFile, "utf8").matchAll(/\[回复\] (e\d+)/g)].map(m => m[1]);
  for (let start = 0; start < 240; start += 120) {
    child.stdout.write(expected.slice(start, start + 120).map(s => line(message(s))).join(""));
    assert.deepEqual(read(), expected.slice(0, start + 120));
    assert.equal(job.events.length, 100);
    assert.equal(append.mock.callCount(), start / 120 + 1);
  }
  child.stdout.write(JSON.stringify(message(expected[240])));
  assert.equal(append.mock.callCount(), 2);
  for (const [tail, size] of [[undefined, 15], [0, 15], [500, 50], [0.5, 1], [2.8, 2]]) {
    const progress = text(await task.status({ tail }));
    assert.ok(progress.includes("最近进度 (" + size + "/100)"));
    assert.deepEqual([...progress.matchAll(/\[回复\] (e\d+)/g)].map(m => m[1]), expected.slice(-size - 1, -1));
  }
  child.finish();
  assert.deepEqual(read(), expected);
  assert.ok(text(await task.status()).endsWith("最终输出 ---\ne240"));
});

test("F3: each progress batch and the final section follow the advertised log path after rotation", async t => {
  const f = fixture(t);
  for (const action of ["keep", "rename", "remove", "replace"]) {
    const task = await f.start();
    const { job, child } = task;
    const file = job.logFile, archive = file + ".old";
    child.stdout.write(line(message("before")));
    const original = fs.readFileSync(file, "utf8");
    const prefix = action === "replace" ? "new log\n" : action === "keep" ? original : "";
    if (action === "remove") fs.unlinkSync(file);
    if (action === "rename" || action === "replace") fs.renameSync(file, archive);
    if (action === "replace") fs.writeFileSync(file, prefix);
    const opens = t.mock.method(fs, "openSync");
    child.stdout.write(line(message("after")) + line(message("latest")));
    assert.equal(opens.mock.callCount(), action === "keep" ? 0 : 1);
    opens.mock.restore();
    const live = fs.readFileSync(file, "utf8");
    assert.ok(live.startsWith(prefix));
    assert.deepEqual([...live.slice(prefix.length).matchAll(/\[回复\] (\w+)/g)].map(m => m[1]), ["after", "latest"]);
    const fd = job.fd;
    child.finish();
    released(task, fd);
    const done = fs.readFileSync(file, "utf8");
    assert.ok(done.startsWith(live));
    assert.match(done.slice(live.length), /## 结束 \(completed,[\s\S]*最终输出 ---\nlatest\n$/);
    if (action === "rename" || action === "replace") assert.equal(fs.readFileSync(archive, "utf8"), original);
    assert.doesNotMatch(text(await task.status()), /log_warning/);
  }
});

test("F3: an external writer can create the replacement between rotation detection and reopen", async t => {
  const f = fixture(t);
  const { job, child } = await f.start();
  const file = job.logFile;
  fs.renameSync(file, file + ".old");
  const opened = fs.openSync;
  t.mock.method(fs, "openSync", (target, flags) => {
    const fd = opened(file, "ax");
    try { fs.writeFileSync(fd, "external header\n"); } finally { fs.closeSync(fd); }
    return opened(target, flags);
  }, { times: 1 });
  child.stdout.write(line(message("first batch")));
  child.finish();
  assert.match(fs.readFileSync(file, "utf8"), /^external header\n- .*\[回复\] first batch\n/);
  assert.equal(job.logWarning, undefined);
});

test("F3: rotation after the last event still redirects the footer, even on cancellation", async t => {
  const f = fixture(t);
  for (const stop of [false, true]) {
    const { job, child, id } = await f.start();
    child.stdout.write(line(message("saved")));
    const file = job.logFile, archive = file + ".old";
    const original = fs.readFileSync(file, "utf8");
    fs.renameSync(file, archive);
    if (stop) await f.call("codex_stop", { job_id: id });
    else child.finish();
    const final = fs.readFileSync(file, "utf8");
    assert.match(final, stop ? /任务已被手动中止[\s\S]*## 结束 \(stopped,/ : /## 结束 \(completed,/);
    assert.match(final, /输出 ---\nsaved\n$/);
    assert.equal(fs.readFileSync(archive, "utf8"), original);
  }
});

function released({ job, child }, fd) {
  for (const key of ["child", "timer", "fd", "logId", "stderr", "candidate", "lastMessage", "processError"]) {
    assert.equal(Object.hasOwn(job, key), false, key);
  }
  for (const source of [child, child.stdin, child.stdout, child.stderr]) {
    assert.equal(source.listenerCount("error"), 0);
  }
  assert.equal(child.listenerCount("close"), 0);
  assert.equal(child.stdout.listenerCount("data"), 0);
  assert.equal(child.stderr.listenerCount("data"), 0);
  assert.throws(() => fs.fstatSync(fd), { code: "EBADF" });
}

test("F4: active and stopped-draining survive eviction, ties, clock rollback and exact TTL", async t => {
  const f = fixture(t);
  let now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, "now", () => now);
  const live = await f.start();
  const draining = await f.start();
  draining.child.kill = () => true;
  await f.call("codex_stop", { job_id: draining.id });
  const tasks = [];
  for (let i = 0; i < 104; i++) {
    now++;
    tasks.push(await f.start());
  }
  const tied = now;
  for (const task of tasks.toReversed()) task.child.finish();
  assert.deepEqual([...f.jobs.keys()], [live.id, draining.id, ...tasks.slice(4).map(q => q.id)]);
  assert.ok(fs.existsSync(tasks[3].job.logFile));

  now = tied - 1;
  const older = await f.start();
  older.child.finish();
  assert.equal(f.jobs.has(older.id), false);
  now = tied + 86_400_000 - 1;
  assert.equal((await tasks[4].status()).isError, false);
  now++;
  assert.equal((await tasks[4].status()).isError, true);
  assert.deepEqual([...f.jobs.keys()], [live.id, draining.id]);
  assert.equal(draining.job.endedAt, null);

  const fd = draining.job.fd;
  draining.child.finish({ tail: JSON.stringify(message("drained")) });
  released(draining, fd);
  const result = await draining.status();
  assert.equal(result.isError, true);
  assert.match(text(result), /status: stopped/);
  assert.match(text(result), /部分输出 ---\ndrained/);
  live.child.finish();
});

test("F5: close once releases descriptors and timers, repeated stop and late data are inert", async t => {
  const f = fixture(t);
  const timer = t.mock.method(globalThis, "clearTimeout");
  for (const stop of [true, false]) {
    const task = await f.start();
    const { fd, timer: handle } = task.job;
    task.child.stdout.write(line(message("value")));
    if (stop) await f.call("codex_stop", { job_id: task.id });
    else task.child.finish();
    released(task, fd);
    assert.ok(timer.mock.calls.some(c => c.arguments[0] === handle));
    const saved = fs.readFileSync(task.job.logFile, "utf8");
    task.child.stdout.write(line(message("late")));
    task.child.emit("close", 1);
    await f.call("codex_stop", { job_id: task.id });
    assert.equal(fs.readFileSync(task.job.logFile, "utf8"), saved);
    assert.equal((await task.status()).isError, stop);
  }
});

test("F5: bridge shutdown covers synchronous, review and async children, including drained tails", async t => {
  const f = fixture(t);
  const sync = f.call("codex_exec");
  const child = f.child();
  child.stdout.write(JSON.stringify(message("pending")));
  const review = f.call("codex_review");
  const task = await f.start();
  const fd = task.job.fd;
  f.bridge.close();
  released(task, fd);
  f.bridge.close();
  for (const result of [await sync, await review, await task.status()]) {
    assert.equal(result.isError, true);
    assert.match(text(result), /桥接进程关闭/);
  }
  assert.match(text(await sync), /部分输出 ---\npending/);
  assert.equal((await f.call("codex_start")).isError, true);
});

test("F6: process, stdin, stdout and stderr errors survive successful exit, including plain review", async t => {
  const f = fixture(t);
  for (const source of ["process", "stdin", "stdout", "stderr"]) {
    for (const name of [...modes, "codex_review"]) {
      const pending = name === "codex_start" ? await f.start() : f.call(name, { session_id: "s" });
      const child = f.child();
      (source === "process" ? child : child[source]).emit("error", new Error("pipe failed"));
      child.finish({ events: [message("partial"), { type: "turn.completed" }] });
      const result = name === "codex_start" ? await pending.status() : await pending;
      assert.equal(result.isError, true);
      assert.match(text(result), /pipe failed/);
    }
  }
  const timeout = await f.call("codex_review", { timeout_ms: 10 });
  assert.equal(timeout.isError, true);
  assert.match(text(timeout), /timed out/);
  const signal = await f.run("codex_review", { tail: "plain", code: 0, signal: "SIGTERM" });
  assert.equal(signal.isError, true);
  assert.equal(text(signal), "plain");
});

test("F6: launch failures close the log, synchronous stdin failure terminates and drains", async t => {
  const broken = fixture(t, () => { throw new Error("cannot launch"); });
  const opens = t.mock.method(fs, "openSync");
  const result = await broken.call("codex_start");
  assert.equal(result.isError, true);
  assert.equal(broken.jobs.size, 0);
  const opened = opens.mock.calls.find(c => c.arguments[1] === "ax");
  assert.throws(() => fs.fstatSync(opened.result), { code: "EBADF" });
  assert.match(fs.readFileSync(opened.arguments[0], "utf8"), /启动失败\ncannot launch/);
  const f = fixture(t, child => { child.stdin.end = () => { throw new Error("stdin closed"); }; });
  const task = await f.start();
  assert.equal((await task.status()).isError, true);
  assert.equal(task.result.isError, true);
  assert.match(text(await task.status()), /stdin closed/);
  assert.equal(task.job.fd, undefined);
});

test("F6: a blocked log path reports the gap and retries the footer after recovery", async t => {
  const f = fixture(t);
  const task = await f.start();
  const { job, child } = task;
  const { fd, logFile } = job;
  fs.renameSync(logFile, logFile + ".old");
  fs.mkdirSync(logFile);
  child.stdout.write(line(message("answer")));
  assert.throws(() => fs.fstatSync(fd), { code: "EBADF" });
  assert.match(text(await task.status()), /log_warning: .*regular file/);
  fs.rmdirSync(logFile);
  child.finish();
  const status = await task.status();
  assert.equal(status.isError, false);
  assert.match(text(status), /log_warning:/);
  assert.match(fs.readFileSync(logFile, "utf8"), /## 结束 \(completed,[\s\S]*最终输出 ---\nanswer\n$/);
  assert.equal(job.fd, undefined);
  assert.equal(job.logId, undefined);
});

test("F6: log write errors surface without destroying the output, unlink failure keeps a readable result", async t => {
  const f = fixture(t);
  const task = await f.start();
  const fd = task.job.fd;
  const append = t.mock.method(fs, "appendFileSync", () => { throw Object.assign(new Error(), { code: "ENOSPC" }); });
  const unlink = t.mock.method(fs, "unlinkSync", () => { throw new Error("locked"); });
  const file = outputPath(task.child);
  try {
    task.child.finish({ events: [message("fallback")], file: "actual" });
    released(task, fd);
    const result = await task.status();
    assert.equal(result.isError, false);
    assert.match(text(result), /log_warning: ENOSPC/);
    assert.ok(text(result).endsWith("最终输出 ---\nactual"));
  } finally {
    append.mock.restore();
    unlink.mock.restore();
    fs.rmSync(file, { force: true });
  }
});

test("F7: sandbox selection, unconfirmed resume and enforced model on all exec modes", async t => {
  const f = fixture(t);
  for (const name of modes) {
    for (const sandbox of [undefined, "read-only", "workspace-write", "danger-full-access"]) {
      const result = await f.run(name, { events: [message("done")] }, {
        session_id: "--looks-like-a-flag", sandbox, model: "override", reasoning_effort: "low",
      });
      const { args } = f.child();
      const expected = sandbox === "workspace-write" ? sandbox : "read-only";
      assert.deepEqual(args.slice(0, 5), ["exec", "-s", expected, "-C", process.cwd()]);
      assert.equal(args[args.indexOf("-m") + 1], "gpt-6.3-astra");
      assert.equal(args[args.indexOf("-c") + 1], 'model_reasoning_effort="high"');
      if (name === "codex_exec") {
        assert.ok(!args.includes("resume"));
        assert.ok(!args.includes("--looks-like-a-flag"));
      } else {
        assert.equal(args[5], "resume");
        assert.deepEqual(args.slice(-3), ["--", "--looks-like-a-flag", "-"]);
        assert.ok(text(result).includes("sandbox_requested: " + expected + " | sandbox_effective: unconfirmed"));
      }
    }
  }
});

test("F7: stale Scoop shim targets are skipped, optional real binaries still qualify", t => {
  const { logDir } = fixture(t);
  const exe = path.join(logDir, "codex.exe");
  const target = path.join(logDir, "actual binary.exe");
  assert.equal(isUsableBinary(logDir, "win32"), false);
  assert.equal(isUsableBinary(exe, "win32"), false);
  fs.writeFileSync(exe, "");
  assert.equal(isUsableBinary(exe, "win32"), true);
  for (const quote of ['"', "'", ""]) {
    fs.writeFileSync(path.join(logDir, "codex.shim"), "path = " + quote + target + quote + "\r\n");
    assert.equal(isUsableBinary(exe, "win32"), false);
    fs.writeFileSync(target, "");
    assert.equal(isUsableBinary(exe, "win32"), true);
    fs.unlinkSync(target);
  }
});

test("F8: RPC ignores notifications, preserves six tools, errors and request IDs", async t => {
  const { bridge } = fixture(t);
  const sent = [];
  const request = (method, params, id = 0) => handleRequest({ id, method, params }, bridge, (i, data) => sent.push([i, data]));
  await request("initialize", {}, null);
  assert.equal(sent.length, 0);
  await request("initialize", { protocolVersion: "fixture" });
  assert.equal(sent.pop()[1].result.protocolVersion, "fixture");
  await request("ping");
  assert.deepEqual(sent.pop(), [0, { result: {} }]);
  await request("tools/list");
  const tools = sent.pop()[1].result.tools;
  assert.deepEqual(tools.map(q => q.name), ["codex_start", "codex_status", "codex_stop", "codex_exec", "codex_reply", "codex_review"]);
  await request("tools/call", { name: "codex_status" }, "a");
  const [id, { result }] = sent.pop();
  assert.equal(id, "a");
  assert.match(text(result), /当前没有/);
  const wire = [];
  const stdout = t.mock.method(process.stdout, "write", data => { wire.push(data); return true; });
  try {
    await handleRequest({ id: "wire", method: "ping" }, bridge);
  } finally {
    stdout.mock.restore();
  }
  assert.deepEqual(wire, ['{"jsonrpc":"2.0","id":"wire","result":{}}\n']);
  for (const method of ["unknown", "tools/call"]) {
    await request(method, { name: "oops" });
    assert.equal(sent.pop()[1].error.code, -32601);
  }
});
