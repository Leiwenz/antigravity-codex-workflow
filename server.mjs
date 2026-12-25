#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = path.join(__dirname, "logs");

const SERVER_INFO = {
  name: "codex-mcp-bridge",
  version: "2.0.0",
};

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_ASYNC_TIMEOUT_MS = 20 * 60 * 1000;
const ENFORCED_MODEL = (process.env.CODEX_ENFORCED_MODEL || "gpt-6.3-astra").trim();
const ENFORCED_REASONING_EFFORT = (process.env.CODEX_ENFORCED_REASONING_EFFORT || "high").trim();

const MAX_FINISHED_JOBS = 100;
const JOB_TTL_MS = 24 * 60 * 60 * 1000;

function response(text, isError) {
  const result = { content: [{ type: "text", text }] };
  if (isError !== undefined) result.isError = isError;
  return result;
}

function log(...args) {
  process.stderr.write(`[codex-mcp-bridge] ${args.join(" ")}\n`);
}

function compareVersionsDesc(a, b) {
  const pa = a.split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = b.split(/[^0-9]+/).filter(Boolean).map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return db - da;
  }
  return b.localeCompare(a);
}

// Accept an explicit platform for offline Scoop-shim fixtures on any OS.
export function isUsableBinary(candidate, platform = process.platform) {
  if (!candidate) return false;
  try {
    if (!fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return false;
  } catch {
    return false;
  }
  if (platform !== "win32") return true;
  const { dir, name } = path.parse(candidate);
  const shim = path.join(dir, `${name}.shim`);
  if (!fs.existsSync(shim)) return true;
  try {
    const match = fs.readFileSync(shim, "utf8").match(/^\s*path\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\r\n]+))/im);
    const target = (match?.[1] || match?.[2] || match?.[3] || "").trim();
    return !target || fs.existsSync(target);
  } catch {
    return true; // Keep accepting executables with an unreadable optional shim.
  }
}

function installedBinary(root, prefix, relative) {
  try {
    const entries = fs.readdirSync(root).filter(name => name.toLowerCase().startsWith(prefix));
    for (const entry of entries.sort(compareVersionsDesc)) {
      const candidate = path.join(root, entry, relative);
      if (isUsableBinary(candidate)) return candidate;
    }
  } catch {
    // Missing/inaccessible optional installation root. Try the next source.
  }
}

function findCodexBinary() {
  if (isUsableBinary(process.env.CODEX_BIN)) return process.env.CODEX_BIN;
  const windows = process.platform === "win32";
  const exts = windows ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `codex${ext}`);
      if (isUsableBinary(candidate)) return candidate;
    }
  }

  const home = os.homedir();
  if (windows) {
    const root = path.join(process.env.ProgramFiles || "C:\\Program Files", "WindowsApps");
    const app = installedBinary(root, "openai.codex_", "app/resources/codex.exe");
    if (app) return app;
    try {
      const config = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
      const match = config.match(/^\s*CODEX_CLI_PATH\s*=\s*(?:"([^"]+)"|'([^']+)')/m);
      const cli = (match?.[1] || match?.[2] || "").trim();
      if (isUsableBinary(cli)) return cli;
    } catch {
      // Optional local CLI path.
    }
  }
  const relative = windows ? "bin/windows-x86_64/codex.exe" : "bin/codex";
  for (const editor of [".vscode", ".antigravity"]) {
    const binary = installedBinary(path.join(home, editor, "extensions"), "openai.chatgpt-", relative);
    if (binary) return binary;
  }
  throw new Error(
    "Could not locate codex binary. Set CODEX_BIN env var, install @openai/codex globally, or install the OpenAI ChatGPT VS Code extension."
  );
}

function makeTempFilePath(prefix) {
  const id = crypto.randomBytes(6).toString("hex");
  return path.join(os.tmpdir(), `${prefix}-${Date.now()}-${id}.txt`);
}

function safeReadAndRemove(filePath) {
  if (!fs.existsSync(filePath)) return "";
  let content;
  try { content = fs.readFileSync(filePath, "utf8"); } catch { return ""; }
  try { fs.unlinkSync(filePath); } catch { /* Cleanup failure must not discard a readable result. */ }
  return content;
}

function buildExecArgs({ sandbox, cwd, outFile, sessionId }) {
  // -s and -C belong to exec, not its resume subcommand.
  const args = ["exec", "-s", sandbox, "-C", cwd];
  if (sessionId) args.push("resume");
  args.push("--json", "--skip-git-repo-check", "-o", outFile,
    "-m", ENFORCED_MODEL, "-c", `model_reasoning_effort="${ENFORCED_REASONING_EFFORT}"`);
  if (sessionId) args.push("--", sessionId);
  args.push("-");
  return args;
}

function preview(value, limit) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
}

function summarizeEvent(evt) {
  if (!evt || typeof evt !== "object") return null;
  if (evt.type === "thread.started") {
    return `会话启动 (${evt.thread_id || evt.session_id || evt.thread?.id || ""})`;
  }
  if (evt.type === "turn.started") {
    return "开始推理与规划";
  }
  if (evt.type === "turn.completed") {
    const u = evt.usage;
    return u ? `轮次完成 (in:${u.input_tokens || 0} / out:${u.output_tokens || 0})` : "轮次完成";
  }
  if (evt.type === "turn.failed") {
    return `执行失败: ${evt.error?.message || "unknown"}`;
  }
  if (evt.type === "error") {
    return `错误: ${evt.message || "unknown"}`;
  }
  if ((evt.type === "item.started" || evt.type === "item.completed") && evt.item) {
    const item = evt.item;
    const phase = evt.type === "item.started" ? "开始" : "完成";
    if (item.type === "reasoning") {
      const txt = preview(item.text, 120);
      return txt ? `[思考] ${txt}` : null;
    }
    if (item.type === "command_execution") {
      const cmd = preview(item.command, 120);
      const exit = item.exit_code !== undefined && item.exit_code !== null ? ` (exit=${item.exit_code})` : "";
      return `[命令${phase}] ${cmd}${exit}`;
    }
    if (item.type === "file_change") {
      const changes = Array.isArray(item.changes)
        ? item.changes.map((c) => `${c?.kind || "edit"}:${c?.path || ""}`).join(", ")
        : "";
      return `[文件变更${phase}] ${changes || item.status || ""}`;
    }
    if (item.type === "mcp_tool_call") {
      return `[工具${phase}] ${item.server || ""}/${item.tool || ""}`;
    }
    if (item.type === "agent_message" && evt.type === "item.completed") {
      return `[回复] ${preview(item.text, 140)}`;
    }
    if (item.type === "error") {
      return `[警告] ${String(item.message || "").slice(0, 140)}`;
    }
  }
  return null;
}

function openLog(job, flags) {
  job.fd = fs.openSync(job.logFile, flags);
  job.logId = fs.fstatSync(job.fd, { bigint: true });
}

function releaseLog(job) {
  if (job.fd === undefined) return;
  try { fs.closeSync(job.fd); } catch (err) { job.logWarning = err.code || "close failed"; }
  delete job.fd;
  delete job.logId;
}

// An open descriptor survives renames and unlinks. Verify its identity at
// the advertised path once per batch, including the final section.
function logMatches(job) {
  const file = fs.lstatSync(job.logFile, { bigint: true, throwIfNoEntry: false });
  if (file && !file.isFile()) throw new Error("log path is not a regular file");
  return file && job.logId && file.dev === job.logId.dev && file.ino === job.logId.ino;
}

function writeLog(job, text) {
  try {
    if (!logMatches(job)) {
      releaseLog(job); // Release a pending Windows deletion before recreating.
      openLog(job, "a"); // A rotator may have already created the replacement.
      if (!logMatches(job)) throw new Error("log path changed during reopen");
    }
    fs.appendFileSync(job.fd, text);
  } catch (err) {
    releaseLog(job);
    job.logWarning = err.code || err.message || "write failed";
  }
}

function closeLog(job, text) {
  writeLog(job, text + "\n");
  releaseLog(job);
}

function spawnCodex(args, cwd) {
  return spawn(findCodexBinary(), args, {
    cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
}

// Process both complete JSONL records and the optional final record without LF.
function eventStream(job) {
  const fragments = [];
  let batch = "";
  function record(summary) {
    if (!summary || !job.logFile) return;
    batch += progressEntry(job, summary);
  }
  function consume(line) {
    const raw = line.trim();
    if (!raw.startsWith("{")) {
      if (raw) job.diagnostic = raw.slice(-16000);
      return;
    }
    try {
      processEvent(JSON.parse(raw));
    } catch {
      job.parseError = "Codex JSONL 事件截断或格式错误";
      record(job.parseError);
    }
  }
  function processEvent(evt) {
    const id = evt.thread_id || evt.session_id || evt.thread?.id;
    if (typeof id === "string") job.sessionId = id;
    if (evt.type === "item.completed" && evt.item?.type === "agent_message" &&
        typeof evt.item.text === "string" && evt.item.text.trim()) {
      job.lastMessage = evt.item.text;
      if (evt.item.phase !== "commentary") job.candidate = evt.item.text;
    }
    if (evt.type === "turn.failed") {
      const reason = evt.error?.message || evt.message;
      job.failure = (typeof reason === "string" && reason) || job.error || "turn.failed";
    } else if (evt.type === "error") {
      const reason = evt.message || evt.error?.message;
      job.error = (typeof reason === "string" && reason) || "Codex error";
    } else if (evt.type === "turn.completed") {
      // Some CLI versions also send error events while retrying a request.
      job.error = "";
      job.completed = true;
    }
    if (job.logFile) record(summarizeEvent(evt));
  }

  function complete(tail) {
    if (!fragments.length) return consume(tail);
    fragments.push(tail);
    consume(fragments.join(""));
    fragments.length = 0;
  }
  function flush() {
    if (batch) writeLog(job, batch);
    batch = "";
  }
  return {
    write(chunk) {
      // Only scan new decoded characters. Join each split record once.
      let start = 0;
      for (let lf = chunk.indexOf("\n"); lf >= 0; lf = chunk.indexOf("\n", start)) {
        complete(chunk.slice(start, lf));
        start = lf + 1;
      }
      if (start < chunk.length) fragments.push(chunk.slice(start));
      flush(); // Keep the log visible before returning from every data callback.
    },
    end() {
      if (fragments.length) complete("");
      flush();
    },
  };
}

function progressEntry(job, summary) {
  const entry = `[${new Date().toLocaleTimeString()}] ${summary}`;
  job.events.push(entry);
  if (job.events.length > 100) job.events.shift();
  return `- ${entry}\n`;
}

function finishJob(job, code, signal, output) {
  job.endedAt = Date.now();
  job.exitCode = code;
  const errors = [job.lastError, job.processError, job.failure, job.error].filter(Boolean);
  if (job.parseError && !output && !job.completed) errors.push(job.parseError);
  if (job.lastMessage && !output && !job.candidate && !errors.length && code === 0) {
    errors.push("Codex 仅返回阶段回复，未收到最终输出");
  }
  if (job.status === "running") {
    job.status = code === 0 && !signal && !errors.length ? "completed" : "failed";
  }
  if (job.status === "completed") {
    job.finalOutput = output || job.candidate || "";
  } else {
    if (job.stderr.trim()) errors.push(job.stderr.trim());
    if (!errors.length && job.diagnostic) errors.push(job.diagnostic);
    if (!errors.length) errors.push(signal ? `Codex killed by ${signal}` : `Codex exited with code ${code}`);
    job.lastError = [...new Set(errors)].join("\n");
    job.partialOutput = output || job.lastMessage || "";
  }
  // Synchronous jobs are never retained.
  if (!job.logFile) return;
  for (const key of ["lastMessage", "candidate", "stderr", "processError",
    "failure", "error", "parseError", "completed", "diagnostic"]) delete job[key];
}

function outputSections(job) {
  const parts = [];
  if (job.lastError) parts.push(`--- 错误信息 ---\n${job.lastError}`);
  if (job.partialOutput) parts.push(`--- 部分输出 ---\n${job.partialOutput}`);
  if (job.finalOutput) parts.push(`--- 最终输出 ---\n${job.finalOutput}`);
  return parts.join("\n\n");
}

function interrupt(job, status, reason) {
  job.status = status;
  job.lastError = reason;
  clearTimeout(job.timer);
  if (job.logFile) writeLog(job, progressEntry(job, reason));
  try {
    job.child.kill("SIGKILL");
  } catch (err) {
    job.processError = err.message;
  }
}

// All four launchers share a close barrier. stop/timeout request termination;
// stdout and stderr can still deliver useful data before close.
function runChild(runtime, job, { args, cwd, prompt, timeoutMs, onData, onClose, review = false }) {
  const child = runtime.launch(args, cwd);
  job.child = child;
  runtime.active.add(job);
  const onError = err => { job.processError ||= err.message || String(err); };
  const onStderr = chunk => {
    job.stderr += chunk;
    if (!review) job.stderr = job.stderr.slice(-16000);
  };
  child.stdout.setEncoding("utf8").on("data", onData);
  child.stderr.setEncoding("utf8").on("data", onStderr);
  const sources = [child, child.stdin, child.stdout, child.stderr];
  for (const source of sources) source.on("error", onError);
  job.timer = setTimeout(() => {
    interrupt(job, "timeout", `Codex${review ? " review" : ""} timed out after ${timeoutMs}ms.`);
  }, timeoutMs);
  const done = new Promise(resolve => {
    child.once("close", (code, signal) => {
      clearTimeout(job.timer);
      runtime.active.delete(job);
      child.stdout.off("data", onData);
      child.stderr.off("data", onStderr);
      for (const source of sources) source.off("error", onError);
      delete job.child;
      delete job.timer;
      resolve(onClose(code, signal));
    });
  });
  try {
    child.stdin.end(prompt, "utf8");
  } catch (err) {
    interrupt(job, "failed", err.message || String(err));
  }
  return done;
}

async function execute(params, runtime, name) {
  const prompt = String(params?.prompt || "").trim();
  if (!prompt) throw new Error("Missing required parameter: prompt");
  const asyncJob = name === "codex_start";
  const sessionId = name === "codex_exec" ? "" : String(params?.session_id || "").trim();
  if (name === "codex_reply" && !sessionId) throw new Error("Missing required parameter: session_id");
  const cwd = params?.cwd ? path.resolve(String(params.cwd)) : process.cwd();
  const sandbox = params?.sandbox === "workspace-write" ? "workspace-write" : "read-only";
  const timeoutMs = Number(params?.timeout_ms) > 0 ? Number(params.timeout_ms)
    : asyncJob ? DEFAULT_ASYNC_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
  const title = asyncJob ? String(params?.title || prompt.slice(0, 60)).replace(/\s+/g, " ").trim() : "";
  const jobId = asyncJob ? `job-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}` : "";
  const outFile = makeTempFilePath(jobId ? `codex-${jobId}` : "codex");
  const logFile = asyncJob ? path.join(runtime.logDir, `${jobId}.md`) : null;
  const sandboxInfo = sessionId
    ? `sandbox_requested: ${sandbox} | sandbox_effective: unconfirmed`
    : `sandbox: ${sandbox}`;
  const job = {
    jobId, title, sandboxInfo, logFile, status: "running", sessionId,
    startedAt: Date.now(), endedAt: null, events: [], stderr: "",
  };
  const stream = eventStream(job);
  let done;
  try {
    if (asyncJob) {
      fs.mkdirSync(runtime.logDir, { recursive: true });
      openLog(job, "ax");
      fs.writeFileSync(job.fd, [
        `# Codex 任务：${title}\n`,
        `- **Job ID**: \`${jobId}\``,
        `- **工作目录**: \`${cwd}\``,
        `- **请求沙箱**: \`${sandbox}\`（实际权限未确认）`,
        `- **模型/思考强度**: \`${ENFORCED_MODEL}\` / \`${ENFORCED_REASONING_EFFORT}\``,
        `- **启动时间**: ${new Date().toISOString()}\n`,
        "## 实时进度\n",
      ].join("\n"));
      job.order = runtime.nextOrder++;
      runtime.jobs.set(jobId, job);
    }

    done = runChild(runtime, job, {
      args: buildExecArgs({ sandbox, cwd, outFile, sessionId }), cwd, prompt, timeoutMs,
      onData: stream.write,
      onClose(code, signal) {
        stream.end();
        finishJob(job, code, signal, safeReadAndRemove(outFile).trim());
        if (asyncJob) {
          closeLog(job, `\n## 结束 (${job.status}, exit=${code}, session_id=${job.sessionId || "unknown"})\n\n${outputSections(job)}`);
          runtime.prune(job);
        }
      },
    });
  } catch (err) {
    if (job.fd !== undefined) {
      runtime.jobs.delete(jobId);
      closeLog(job, `\n## 启动失败\n${err.message}`);
    }
    throw err;
  }

  if (asyncJob) {
    return response([
      `job_id: ${jobId}`, `status: ${job.status}`, `title: ${title}`, sandboxInfo, `log_file: ${logFile}`,
      `提示：调用 codex_status({ job_id: "${jobId}" }) 可查看实时进度与最终输出。`,
    ].join("\n"), job.status === "failed" ? true : undefined);
  }
  await done;
  const header = [
    `session_id: ${job.sessionId || "unknown"}`, sandboxInfo, `model: ${ENFORCED_MODEL}`,
    `reasoning_effort: ${ENFORCED_REASONING_EFFORT}`, `exit_code: ${job.exitCode}`,
  ].join(" | ");
  return response(`${header}\n\n${job.finalOutput || outputSections(job)}`, job.status !== "completed");
}

function handleCodexReview(params, runtime) {
  const cwd = params?.cwd ? path.resolve(String(params.cwd)) : process.cwd();
  const base = params?.base ? String(params.base).trim() : "";
  const commit = params?.commit ? String(params.commit).trim() : "";
  const prompt = params?.prompt ? String(params.prompt).trim() : "";
  const uncommitted = params?.uncommitted !== undefined ? Boolean(params.uncommitted) : !base && !commit;
  const timeoutMs = Number(params?.timeout_ms) > 0 ? Number(params.timeout_ms) : DEFAULT_TIMEOUT_MS;
  const args = ["review", "-c", `model="${ENFORCED_MODEL}"`, "-c", `model_reasoning_effort="${ENFORCED_REASONING_EFFORT}"`];
  if (commit) args.push("--commit", commit);
  else if (base) args.push("--base", base);
  else if (uncommitted) args.push("--uncommitted");
  if (prompt) args.push("-");

  const job = { status: "running", stderr: "" };
  let stdout = "";
  return runChild(runtime, job, {
    args, cwd, prompt, timeoutMs, review: true,
    onData(chunk) { stdout += chunk; },
    onClose(code, signal) {
      const failure = job.lastError || job.processError;
      const output = failure || stdout.trim() || job.stderr.trim();
      const isError = !!failure || code !== 0 || !!signal;
      return response(output || (isError ? `Codex review exited with code ${code}.` : ""), isError);
    },
  });
}

// Keep only closed jobs indexed by (end time, creation order). Separate from
// the Map so listings keep their original order and active jobs are never scanned.
function jobPruner(jobs) {
  const finished = [];
  return function prune(done) {
    if (done) {
      const i = finished.findLastIndex(j => j.endedAt < done.endedAt ||
        (j.endedAt === done.endedAt && j.order < done.order));
      finished.splice(i + 1, 0, done);
    }
    const cutoff = Date.now() - JOB_TTL_MS;
    while (finished.length && (finished.length > MAX_FINISHED_JOBS || finished[0].endedAt <= cutoff)) {
      jobs.delete(finished.shift().jobId);
    }
  };
}

function elapsed(job) {
  return Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / 1000);
}

function handleCodexStatus(params, jobs) {
  const jobId = params?.job_id ? String(params.job_id).trim() : "";
  if (!jobId) {
    if (!jobs.size) return response("当前没有异步 Codex 任务。");
    const lines = [];
    for (const j of jobs.values()) {
      lines.push(`- ${j.jobId} | ${j.status} | ${elapsed(j)}s | session=${j.sessionId || "pending"} | ${j.title}`);
    }
    return response(lines.join("\n"));
  }

  const job = jobs.get(jobId);
  if (!job) return response(`找不到任务: ${jobId}`, true);
  const requested = Number(params?.tail);
  const tail = requested > 0 ? Math.max(1, Math.min(50, Math.trunc(requested))) : 15;
  const recentEvents = job.events.slice(-tail);

  const parts = [
    `job_id: ${job.jobId} | status: ${job.status} | elapsed: ${elapsed(job)}s | session_id: ${job.sessionId || "pending"} | exit_code: ${job.exitCode ?? (job.endedAt === null ? "running" : "null")}`,
    job.sandboxInfo,
    `log_file: ${job.logFile}`,
  ];

  if (job.logWarning) parts.push(`log_warning: ${job.logWarning}`);
  if (recentEvents.length > 0) {
    parts.push(`\n--- 最近进度 (${recentEvents.length}/${job.events.length}) ---\n${recentEvents.join("\n")}`);
  } else if (job.status === "running") {
    parts.push(`\n--- 最近进度 ---\n(任务已启动，正在等待首批事件流...)`);
  }

  if (job.status !== "running") parts.push("\n" + outputSections(job));

  return response(parts.join("\n"), job.status !== "running" && job.status !== "completed");
}

function handleCodexStop(params, jobs) {
  const jobId = String(params?.job_id || "").trim();
  if (!jobId) throw new Error("Missing required parameter: job_id");
  const job = jobs.get(jobId);
  if (!job) return response(`找不到任务: ${jobId}`, true);
  if (job.status !== "running") return response(`任务 ${jobId} 已经结束 (status=${job.status})。`);
  interrupt(job, "stopped", "任务已被手动中止");
  return response(`已中止任务 ${jobId} (session_id=${job.sessionId || "unknown"})。`);
}

function tool(name, description, properties, required) {
  const inputSchema = { type: "object", properties };
  if (required) inputSchema.required = required;
  return { name, description, inputSchema };
}

const string = description => ({ type: "string", description });
const lockDescription = `已强制锁定为 ${ENFORCED_MODEL} + ${ENFORCED_REASONING_EFFORT}（入参将被覆盖）。`;
const modelOptions = {
  model: string(lockDescription),
  reasoning_effort: { type: "string", enum: ["low", "medium", "high", "xhigh"], description: lockDescription },
};
const sandbox = { type: "string", enum: ["read-only", "workspace-write"], default: "read-only" };
const resumeSandbox = { ...sandbox, description: "Requested sandbox for exec. Effective permissions on resume are unconfirmed." };
const timeout_ms = { type: "number", description: "Timeout in ms (default: 300000)." };

const TOOLS = [
  tool("codex_start",
    "Start a non-blocking background Codex task (or resume an existing session_id) and return job_id + live Markdown log path immediately. Use this for medium/large coding, refactoring, or deep research tasks so they never hit MCP call timeouts, and poll progress via codex_status.",
    {
      title: string("Short human-readable task title for live logs."),
      prompt: string("Detailed engineering specification for Codex."),
      cwd: string("Absolute working directory path."), sandbox: resumeSandbox,
      session_id: string("Optional existing Codex session_id to resume asynchronously."),
      ...modelOptions,
      timeout_ms: { type: "number", description: "Overall job timeout in ms (default: 1200000 = 20 minutes)." },
    }, ["prompt"]),
  tool("codex_status",
    "Inspect real-time progress events, session_id, log file path, and final output of a background task started by codex_start. Omit job_id to list all jobs.",
    {
      job_id: string("Job ID returned by codex_start (optional)."),
      tail: { type: "number", description: "How many recent progress events to show (default: 15)." },
    }),
  tool("codex_stop", "Terminate a running background Codex task started by codex_start.",
    { job_id: string("Job ID to stop.") }, ["job_id"]),
  tool("codex_exec",
    "Run a quick synchronous Codex task (best for <90s read-only audits or small edits). For longer tasks, prefer codex_start + codex_status.",
    {
      prompt: string("The task or question for Codex."), cwd: string("Working directory for Codex (absolute path)."),
      sandbox, ...modelOptions, timeout_ms,
    }, ["prompt"]),
  tool("codex_reply",
    "Continue an existing Codex session synchronously by session_id for quick follow-up questions or memory wrap-up.",
    {
      session_id: string("Previous session_id."), prompt: string("Follow-up prompt."),
      sandbox: resumeSandbox, cwd: string("Working directory (absolute path)."), ...modelOptions, timeout_ms,
    }, ["session_id", "prompt"]),
  tool("codex_review",
    "Run Codex's built-in non-interactive code review against uncommitted changes, a base branch diff, or a specific commit.",
    {
      cwd: string("Absolute path to the Git repository."),
      uncommitted: { type: "boolean", description: "Review uncommitted changes." },
      base: string("Base branch name."), commit: string("Commit SHA to review."),
      prompt: string("Optional review instructions."), timeout_ms,
    }, ["cwd"]),
];

export function createBridge({ launch = spawnCodex, logDir = LOG_DIR } = {}) {
  const jobs = new Map();
  const runtime = { launch, logDir, jobs, active: new Set(), nextOrder: 0, prune: jobPruner(jobs) };
  let closed = false;
  const cleanup = setInterval(runtime.prune, 60_000).unref();
  return {
    jobs,
    async call(name, args) {
      try {
        runtime.prune();
        if (closed && name !== "codex_status" && name !== "codex_stop") throw new Error("Bridge closed");
        switch (name) {
          case "codex_status": return handleCodexStatus(args, jobs);
          case "codex_stop": return handleCodexStop(args, jobs);
          case "codex_review": return await handleCodexReview(args, runtime);
          case "codex_exec":
          case "codex_reply":
          case "codex_start": return await execute(args, runtime, name);
          default: throw new Error(`Unknown tool: ${name}`);
        }
      } catch (err) {
        return response(err.message || String(err), true);
      }
    },
    close() {
      closed = true;
      clearInterval(cleanup);
      for (const job of runtime.active) {
        if (job.status === "running") interrupt(job, "stopped", "桥接进程关闭");
      }
    },
  };
}

function sendMessage(id, payload) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...payload })}\n`);
}

export async function handleRequest(msg, bridge, send = sendMessage) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;
  try {
    switch (method) {
      case "initialize":
        return send(id, { result: {
          protocolVersion: params?.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: SERVER_INFO,
        } });
      case "ping": return send(id, { result: {} });
      case "tools/list": return send(id, { result: { tools: TOOLS } });
      case "tools/call": {
        const name = params?.name;
        if (!TOOLS.some(tool => tool.name === name)) {
          return send(id, { error: { code: -32601, message: `Unknown tool: ${name}` } });
        }
        return send(id, { result: await bridge.call(name, params?.arguments || {}) });
      }
      default:
        send(id, { error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    send(id, { error: { code: -32603, message: err?.message || String(err) } });
  }
}

const isMain = import.meta.main ?? (process.argv[1] && fs.existsSync(process.argv[1]) &&
  !path.relative(fs.realpathSync(process.argv[1]), fileURLToPath(import.meta.url)));
if (isMain) {
  const bridge = createBridge();
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (err) {
      log("Invalid JSON received:", err.message);
      return;
    }
    handleRequest(msg, bridge).catch((err) => {
      log("Unhandled request error:", err.stack || err.message);
    });
  });
  rl.on("close", () => bridge.close());
}
