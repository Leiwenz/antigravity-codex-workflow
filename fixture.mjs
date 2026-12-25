import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createBridge } from "./server.mjs";

export const message = (text, phase) => ({ type: "item.completed", item: { type: "agent_message", text, phase } });
export const text = result => result.content[0].text;

// No CLI, account, network, or live log directory is used.
export function fakeChild(args, cwd) {
  return Object.assign(new EventEmitter(), {
    args, cwd,
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    kill(signal) { this.emit("close", null, signal); return true; },
    finish({ events = [], tail = "", chunks, code = 0, signal, stderr = "", file } = {}) {
      if (chunks) {
        for (const chunk of chunks) this.stdout.write(chunk);
      } else {
        const data = Buffer.from(events.map(evt => JSON.stringify(evt) + "\r\n").join("") + tail);
        // Default to individual bytes, including split UTF-8 and CRLF boundaries.
        for (const byte of data) this.stdout.write(Buffer.of(byte));
      }
      this.stderr.write(stderr);
      if (file !== undefined) fs.writeFileSync(args[args.indexOf("-o") + 1], file);
      this.emit("close", code, signal);
    },
  });
}

export function fixture(t, setup = () => {}) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-test-"));
  let child;
  function launch(args, cwd) {
    child = fakeChild(args, cwd);
    setup(child);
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
  return { bridge, logDir, call, run, start, jobs: bridge.jobs, child: () => child };
}
