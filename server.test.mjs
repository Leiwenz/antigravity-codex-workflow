import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createBridge } from "./server.mjs";

const message = (text, phase) => ({ type: "item.completed", item: { type: "agent_message", text, phase } });
const failed = { type: "turn.failed", error: { message: "test failure" } };
const text = result => result.content[0].text;

// No CLI, account, network, or live log directory is used.
function fixture(t) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-test-"));
  let child;
  function launch(args, cwd) {
    child = Object.assign(new EventEmitter(), {
      args, cwd,
      stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
      kill(signal) { this.emit("close", null, signal); return true; },
      finish({ events = [], tail = "", code = 0, stderr = "", file } = {}) {
        const data = Buffer.from(events.map(evt => JSON.stringify(evt) + "\r\n").join("") + tail);
        // Send individual bytes, including split UTF-8 and CRLF boundaries.
        for (const byte of data) this.stdout.write(Buffer.of(byte));
        this.stderr.write(stderr);
        if (file) fs.writeFileSync(args[args.indexOf("-o") + 1], file);
        this.emit("close", code);
      },
    });
    return child;
  }
  const bridge = createBridge({ launch, logDir });
  t.after(() => {
    bridge.close();
    fs.rmSync(logDir, { recursive: true, force: true });
  });
  const call = (name, args = {}) => bridge.call(name, { prompt: "test", ...args });
  async function start(args) {
    const result = await call("codex_start", args);
    const id = text(result).match(/job_id: (\S+)/)[1];
    return { child, result, id, job: bridge.jobs.get(id),
      status: params => call("codex_status", { job_id: id, ...params }) };
  }
  async function run(name, output, args) {
    if (name === "codex_start") {
      const task = await start(args);
      task.child.finish(output);
      return task.status();
    }
    const result = call(name, { session_id: "original", ...args });
    child.finish(output);
    return result;
  }
  return { call, run, start, jobs: bridge.jobs, child: () => child };
}

for (const name of ["codex_exec", "codex_reply", "codex_start"]) {
  test(name + " preserves failure and partial output, including the last unterminated event", async t => {
    const f = fixture(t);
    const result = await f.run(name, {
      events: [message("阶段回复")], tail: JSON.stringify(failed), code: 1,
    });
    assert.equal(result.isError, true);
    assert.match(text(result), /exit_code: 1/);
    assert.match(text(result), /错误信息 ---\ntest failure/);
    assert.match(text(result), /部分输出 ---\n阶段回复/);
    assert.doesNotMatch(text(result), /--- 最终输出 ---/);
  });

  test(name + " rejects stderr-only, exit-only and protocol failures", async t => {
    const f = fixture(t);
    for (const [output, reason] of [
      [{ code: 2, stderr: "stderr only" }, /stderr only/],
      [{ code: 3 }, /exit_code: 3/],
      [{ code: 4, file: "partial" }, /部分输出 ---\npartial/],
      [{ code: 5, tail: "plain diagnostic" }, /plain diagnostic/],
      [{ events: [message("progress", "commentary")] }, /部分输出 ---\nprogress/],
      [{ events: [failed], file: "incomplete" }, /部分输出 ---\nincomplete/],
      [{ events: [{ type: "error", message: "fatal" }] }, /fatal/],
      [{ events: [message("progress")], tail: '{"type":' }, /JSON/],
    ]) {
      const result = await f.run(name, output);
      assert.equal(result.isError, true);
      assert.match(text(result), reason);
      assert.doesNotMatch(text(result), /--- 最终输出 ---/);
    }
  });

  test(name + " handles Unicode, recovered errors, complete tails and output-file precedence", async t => {
    const f = fixture(t);
    const events = [{ type: "thread.started", thread: { id: "returned" } }, { type: "error", message: "retry" },
      message("进度", "commentary"), { type: "turn.completed" }];
    for (const file of [undefined, "最终文件"]) {
      const result = await f.run(name, { events, tail: JSON.stringify(message("完整回复")), file });
      assert.ok(!result.isError);
      assert.match(text(result), /session_id: returned/);
      assert.ok(text(result).endsWith(file || "完整回复"));
    }
  });

  test(name + " times out without treating a partial reply as final", async t => {
    const f = fixture(t);
    const pending = name === "codex_start" ? await f.start({ timeout_ms: 10 })
      : f.call(name, { timeout_ms: 10, session_id: "original" });
    f.child().stdout.write(JSON.stringify(message("unfinished")));
    const result = name === "codex_start"
      ? await new Promise(resolve => f.child().once("close", () => resolve(pending.status())))
      : await pending;
    assert.equal(result.isError, true);
    assert.match(text(result), /timed out after 10ms/i);
    assert.match(text(result), /部分输出 ---\nunfinished/);
    assert.doesNotMatch(text(result), /--- 最终输出 ---/);
  });
}

test("resume puts parent flags before resume and does not claim confirmed permissions", async t => {
  const f = fixture(t);
  for (const sandbox of [undefined, "workspace-write"]) {
    const task = await f.start({ session_id: "original", sandbox, model: "override", reasoning_effort: "low" });
    assert.deepEqual(task.child.args.slice(0, 6), ["exec", "-s", sandbox || "read-only", "-C", process.cwd(), "resume"]);
    assert.ok(task.child.args.includes("gpt-6.3-astra"));
    assert.ok(task.child.args.includes('model_reasoning_effort="high"'));
    assert.deepEqual(task.child.args.slice(-2), ["original", "-"]);
    assert.match(text(task.result), /sandbox_effective: unconfirmed/);
    assert.match(fs.readFileSync(task.job.logFile, "utf8"), /未确认/);
    task.child.finish({ events: [message("done")] });
  }
  await f.run("codex_reply", { events: [message("done")] });
  assert.deepEqual(f.child().args.slice(0, 3), ["exec", "-s", "read-only"]);
});

test("keep active jobs and at most 100 finished summaries, release runtime references, expire old jobs", async t => {
  const f = fixture(t);
  const active = await f.start();
  const done = [];
  for (let i = 0; i < 103; i++) {
    const task = await f.start();
    task.child.finish({ events: [message("done")] });
    assert.ok(!task.job.child && !task.job.timer);
    done.push(task);
  }
  assert.equal(f.jobs.size, 101);
  assert.equal(f.jobs.has(done[2].id), false);
  assert.equal(f.jobs.has(active.id), true);
  assert.ok(fs.existsSync(done[2].job.logFile));
  done[3].job.endedAt -= 24 * 3600_000;
  assert.equal((await done[3].status()).isError, true);
  assert.equal(f.jobs.size, 100);
  await f.call("codex_stop", { job_id: active.id });
  assert.match(text(await active.status()), /status: stopped/);
  assert.ok(!active.job.child && !active.job.timer);
});

test("launch and pipe errors stay failures, even on exit 0", async t => {
  const f = fixture(t);
  const task = await f.start();
  task.child.emit("error", new Error("spawn failed"));
  task.child.finish();
  assert.match(text(await task.status()), /status: failed/);
  assert.match(text(await task.status()), /spawn failed/);
  assert.ok(!task.job.child && !task.job.timer);
  const result = f.call("codex_exec");
  f.child().stdin.emit("error", new Error("broken pipe"));
  f.child().finish();
  assert.equal((await result).isError, true);
  assert.match(text(await result), /broken pipe/);
  const invalid = await f.call("codex_reply", { session_id: "" });
  assert.equal(invalid.isError, true);
  assert.match(text(invalid), /session_id/);
});

test("running status, tail length and on-disk log survive cancellation", async t => {
  const f = fixture(t);
  const task = await f.start();
  for (const entry of [message("earlier"), message("latest")]) {
    task.child.stdout.write(JSON.stringify(entry) + "\n");
  }
  const progress = text(await task.status({ tail: 1 }));
  assert.match(progress, /running/);
  assert.match(progress, /latest/);
  assert.doesNotMatch(progress, /earlier|最终输出/);
  assert.match(text(await f.call("codex_status")), /running/);
  await f.call("codex_stop", { job_id: task.id });
  const stopped = await task.status();
  assert.equal(stopped.isError, true);
  assert.match(text(stopped), /status: stopped/);
  assert.doesNotMatch(text(stopped), /最终输出|exit_code: running/);
  const log = fs.readFileSync(task.job.logFile, "utf8");
  assert.match(log, /earlier/);
  assert.match(log, /部分输出 ---\nlatest/);
  assert.doesNotMatch(log, /--- 最终输出 ---/);
});

test("review remains plain text and preserves the enforced model and effort", async t => {
  const f = fixture(t);
  const result = f.call("codex_review", { prompt: "", base: "main" });
  assert.deepEqual(f.child().args, [
    "review", "-c", 'model="gpt-6.3-astra"', "-c", 'model_reasoning_effort="high"', "--base", "main",
  ]);
  f.child().finish({ tail: "review text" });
  assert.equal(text(await result), "review text");
});
