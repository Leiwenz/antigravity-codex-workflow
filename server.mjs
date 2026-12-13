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
const ENFORCED_REASONING_EFFORT = (process.env.CODEX_ENFORCED_REASONING_EFFORT || "xhigh").trim();

/** Active & recently completed async jobs */
const jobs = new Map();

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

function isUsableBinary(candidate) {
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    return false;
  }
  if (process.platform === "win32") {
    const parsed = path.parse(candidate);
    const shimPath = path.join(parsed.dir, `${parsed.name}.shim`);
    if (fs.existsSync(shimPath)) {
      try {
        const shimContent = fs.readFileSync(shimPath, "utf8");
        const match = shimContent.match(/^\s*path\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\r\n]+))/im);
        const targetPath = match && (match[1] || match[2] || match[3] || "").trim();
        if (targetPath && !fs.existsSync(targetPath)) {
          return false;
        }
      } catch {
        // ignore shim parse errors
      }
    }
  }
  return true;
}

function findCodexBinary() {
  if (process.env.CODEX_BIN && isUsableBinary(process.env.CODEX_BIN)) {
    return process.env.CODEX_BIN;
  }

  const pathEnv = process.env.PATH || "";
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `codex${ext}`);
      if (isUsableBinary(candidate)) {
        return candidate;
      }
    }
  }

  const home = os.homedir();
  if (process.platform === "win32") {
    const winAppsRoots = [
      path.join(process.env.ProgramFiles || "C:\\Program Files", "WindowsApps"),
    ];
    for (const appsRoot of winAppsRoots) {
      try {
        if (!fs.existsSync(appsRoot)) continue;
        const desktopEntries = fs
          .readdirSync(appsRoot)
          .filter((name) => name.startsWith("OpenAI.Codex_"))
          .sort(compareVersionsDesc);
        for (const entry of desktopEntries) {
          const candidate = path.join(appsRoot, entry, "app", "resources", "codex.exe");
          if (fs.existsSync(candidate)) {
            return candidate;
          }
        }
      } catch {
        // ignore WindowsApps access errors
      }
    }

    const configPath = path.join(home, ".codex", "config.toml");
    if (fs.existsSync(configPath)) {
      try {
        const configText = fs.readFileSync(configPath, "utf8");
        const match = configText.match(/^\s*CODEX_CLI_PATH\s*=\s*(?:"([^"]+)"|'([^']+)')/m);
        const cliPath = match && (match[1] || match[2] || "").trim();
        if (cliPath && fs.existsSync(cliPath)) {
          return cliPath;
        }
      } catch {
        // ignore config read errors
      }
    }
  }
  const extensionRoots = [
    path.join(home, ".vscode", "extensions"),
    path.join(home, ".antigravity", "extensions"),
  ];
  const binRel =
    process.platform === "win32"
      ? path.join("bin", "windows-x86_64", "codex.exe")
      : path.join("bin", "codex");

  for (const root of extensionRoots) {
    if (!fs.existsSync(root)) continue;
    const entries = fs
      .readdirSync(root)
      .filter((name) => name.toLowerCase().startsWith("openai.chatgpt-"))
      .sort(compareVersionsDesc);
    for (const entry of entries) {
      const candidate = path.join(root, entry, binRel);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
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
  try {
    if (filePath && fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, "utf8");
      fs.unlinkSync(filePath);
      return content;
    }
  } catch {
    // ignore cleanup error
  }
  return "";
}

function buildExecArgs({ sandbox, cwd, model, effort, outFile, sessionId }) {
  const args = sessionId
    ? ["exec", "resume", "--json", "--skip-git-repo-check", "-o", outFile]
    : ["exec", "--json", "--skip-git-repo-check", "-s", sandbox, "-C", cwd, "-o", outFile];
  if (model) {
    args.push("-m", model);
  }
  if (effort) {
    args.push("-c", `model_reasoning_effort="${effort}"`);
  }
  if (sessionId) {
    args.push(sessionId, "-");
  } else {
    args.push("-");
  }
  return args;
}

function summarizeEvent(evt) {
  if (!evt || typeof evt !== "object") return null;
  if (evt.type === "thread.started") {
    return `会话启动 (${evt.thread_id || evt.session_id || ""})`;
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
      const txt = String(item.text || "").replace(/\s+/g, " ").trim();
      return txt ? `[思考] ${txt.slice(0, 120)}` : null;
    }
    if (item.type === "command_execution") {
      const cmd = String(item.command || "").replace(/\s+/g, " ").trim().slice(0, 120);
      const exit = item.exit_code !== undefined && item.exit_code !== null ? ` (exit=${item.exit_code})` : "";
      return `[命令${phase}] ${cmd}${exit}`;
    }
    if (item.type === "file_change") {
      const changes = Array.isArray(item.changes)
        ? item.changes.map((c) => `${c.kind || "edit"}:${c.path}`).join(", ")
        : "";
      return `[文件变更${phase}] ${changes || item.status || ""}`;
    }
    if (item.type === "mcp_tool_call") {
      return `[工具${phase}] ${item.server || ""}/${item.tool || ""}`;
    }
    if (item.type === "agent_message" && evt.type === "item.completed") {
      const txt = String(item.text || "").replace(/\s+/g, " ").trim();
      return `[回复] ${txt.slice(0, 140)}`;
    }
    if (item.type === "error") {
      return `[警告] ${String(item.message || "").slice(0, 140)}`;
    }
  }
  return null;
}

function appendJobLog(logFile, line) {
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, line + "\n", "utf8");
  } catch {
    // ignore
  }
}

function runCodexProcess({ args, stdinText, cwd, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const codexBin = findCodexBinary();
  return new Promise((resolve, reject) => {
    const child = spawn(codexBin, args, {
      cwd: cwd || process.cwd(),
      env: { ...process.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, codexBin });
    });

    if (stdinText !== undefined && stdinText !== null) {
      child.stdin.write(stdinText, "utf8");
    }
    child.stdin.end();
  });
}

function extractFromJsonl(stdout) {
  let sessionId = null;
  let lastAgentMessage = null;
  let lastError = null;
  const lines = stdout.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const evt = JSON.parse(trimmed);
      if (!sessionId) {
        if (typeof evt.thread_id === "string") sessionId = evt.thread_id;
        else if (typeof evt.session_id === "string") sessionId = evt.session_id;
        else if (evt.thread && typeof evt.thread.id === "string") sessionId = evt.thread.id;
      }
      if (evt.type === "item.completed" && evt.item) {
        if (evt.item.type === "agent_message" && typeof evt.item.text === "string") {
          lastAgentMessage = evt.item.text;
        }
      }
      if (evt.type === "turn.failed" && evt.error?.message) {
        lastError = evt.error.message;
      } else if (evt.type === "error" && evt.message) {
        lastError = evt.message;
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return { sessionId, lastAgentMessage, lastError };
}

async function handleCodexExec(params) {
  const prompt = String(params?.prompt || "").trim();
  if (!prompt) throw new Error("Missing required parameter: prompt");

  const cwd = params?.cwd ? path.resolve(String(params.cwd)) : process.cwd();
  const sandbox = params?.sandbox === "workspace-write" ? "workspace-write" : "read-only";
  const timeoutMs = Number(params?.timeout_ms) > 0 ? Number(params?.timeout_ms) : DEFAULT_TIMEOUT_MS;

  const outFile = makeTempFilePath("codex-exec-out");
  const args = buildExecArgs({
    sandbox,
    cwd,
    model: ENFORCED_MODEL,
    effort: ENFORCED_REASONING_EFFORT,
    outFile,
  });

  const result = await runCodexProcess({ args, stdinText: prompt, cwd, timeoutMs });
  const fileOutput = safeReadAndRemove(outFile).trim();
  const { sessionId, lastAgentMessage, lastError } = extractFromJsonl(result.stdout);

  const finalMessage = fileOutput || lastAgentMessage || "";
  if (result.timedOut) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Codex timed out after ${timeoutMs}ms.\nSession ID: ${sessionId || "N/A"}\nPartial output:\n${finalMessage || lastError || result.stderr}`,
        },
      ],
    };
  }

  if (result.code !== 0 && !finalMessage) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Codex exited with code ${result.code} (session_id: ${sessionId || "unknown"}).\nError:\n${lastError || result.stderr.trim() || result.stdout.trim()}`,
        },
      ],
    };
  }

  const header = [
    `session_id: ${sessionId || "unknown"}`,
    `sandbox: ${sandbox}`,
    `model: ${ENFORCED_MODEL}`,
    `reasoning_effort: ${ENFORCED_REASONING_EFFORT}`,
    `exit_code: ${result.code}`,
  ].join(" | ");

  return {
    content: [{ type: "text", text: `${header}\n\n${finalMessage}` }],
  };
}

async function handleCodexReply(params) {
  const sessionId = String(params?.session_id || "").trim();
  const prompt = String(params?.prompt || "").trim();
  if (!sessionId) throw new Error("Missing required parameter: session_id");
  if (!prompt) throw new Error("Missing required parameter: prompt");

  const cwd = params?.cwd ? path.resolve(String(params.cwd)) : process.cwd();
  const timeoutMs = Number(params?.timeout_ms) > 0 ? Number(params.timeout_ms) : DEFAULT_TIMEOUT_MS;

  const outFile = makeTempFilePath("codex-reply-out");
  const args = buildExecArgs({
    cwd,
    model: ENFORCED_MODEL,
    effort: ENFORCED_REASONING_EFFORT,
    outFile,
    sessionId,
  });

  const result = await runCodexProcess({ args, stdinText: prompt, cwd, timeoutMs });
  const fileOutput = safeReadAndRemove(outFile).trim();
  const { sessionId: returnedSessionId, lastAgentMessage, lastError } = extractFromJsonl(
    result.stdout
  );

  const finalMessage = fileOutput || lastAgentMessage || "";
  if (result.timedOut) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Codex reply timed out after ${timeoutMs}ms.\nSession ID: ${returnedSessionId || sessionId}`,
        },
      ],
    };
  }

  if (result.code !== 0 && !finalMessage) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Codex reply exited with code ${result.code} (session_id: ${returnedSessionId || sessionId}).\nError:\n${lastError || result.stderr.trim() || result.stdout.trim()}`,
        },
      ],
    };
  }

  const header = `session_id: ${returnedSessionId || sessionId} | model: ${ENFORCED_MODEL} | reasoning_effort: ${ENFORCED_REASONING_EFFORT} | exit_code: ${result.code}`;
  return {
    content: [{ type: "text", text: `${header}\n\n${finalMessage}` }],
  };
}

async function handleCodexReview(params) {
  const cwd = params?.cwd ? path.resolve(String(params.cwd)) : process.cwd();
  const base = params?.base ? String(params.base).trim() : "";
  const commit = params?.commit ? String(params.commit).trim() : "";
  const prompt = params?.prompt ? String(params.prompt).trim() : "";
  const uncommitted =
    params?.uncommitted !== undefined ? Boolean(params.uncommitted) : !base && !commit;
  const timeoutMs = Number(params?.timeout_ms) > 0 ? Number(params.timeout_ms) : DEFAULT_TIMEOUT_MS;

  const args = [
    "review",
    "-c",
    `model="${ENFORCED_MODEL}"`,
    "-c",
    `model_reasoning_effort="${ENFORCED_REASONING_EFFORT}"`,
  ];
  if (commit) {
    args.push("--commit", commit);
  } else if (base) {
    args.push("--base", base);
  } else if (uncommitted) {
    args.push("--uncommitted");
  }
  if (prompt) {
    args.push("-");
  }

  const result = await runCodexProcess({
    args,
    stdinText: prompt || undefined,
    cwd,
    timeoutMs,
  });

  if (result.timedOut) {
    return {
      isError: true,
      content: [{ type: "text", text: `Codex review timed out after ${timeoutMs}ms.` }],
    };
  }

  const output = (result.stdout || "").trim() || (result.stderr || "").trim();
  if (result.code !== 0 && !output) {
    return {
      isError: true,
      content: [{ type: "text", text: `Codex review exited with code ${result.code}.` }],
    };
  }

  return {
    isError: result.code !== 0,
    content: [{ type: "text", text: output }],
  };
}

/* ----------------------------------------------------- Async job management */

function handleCodexStart(params) {
  const prompt = String(params?.prompt || "").trim();
  if (!prompt) throw new Error("Missing required parameter: prompt");

  const title = String(params?.title || prompt.slice(0, 60)).replace(/\s+/g, " ").trim();
  const cwd = params?.cwd ? path.resolve(String(params.cwd)) : process.cwd();
  const sandbox = params?.sandbox === "workspace-write" ? "workspace-write" : "read-only";
  const sessionIdIn = params?.session_id ? String(params.session_id).trim() : "";
  const model = ENFORCED_MODEL;
  const effort = ENFORCED_REASONING_EFFORT;
  const timeoutMs =
    Number(params?.timeout_ms) > 0 ? Number(params.timeout_ms) : DEFAULT_ASYNC_TIMEOUT_MS;

  const codexBin = findCodexBinary();
  const jobId = `job-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const outFile = makeTempFilePath(`codex-${jobId}`);

  fs.mkdirSync(LOG_DIR, { recursive: true });
  const logFile = path.join(LOG_DIR, `${jobId}.md`);
  fs.writeFileSync(
    logFile,
    `# Codex 任务：${title}\n\n- **Job ID**: \`${jobId}\`\n- **工作目录**: \`${cwd}\`\n- **沙箱**: \`${sandbox}\`\n- **模型/思考强度**: \`${model || "config default"}\` / \`${effort}\`\n- **启动时间**: ${new Date().toISOString()}\n\n## 实时进度\n`,
    "utf8"
  );

  const args = buildExecArgs({
    sandbox,
    cwd,
    model,
    effort,
    outFile,
    sessionId: sessionIdIn || undefined,
  });

  const child = spawn(codexBin, args, {
    cwd,
    env: { ...process.env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const job = {
    jobId,
    title,
    cwd,
    sandbox,
    status: "running",
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    sessionId: sessionIdIn || null,
    events: [],
    lastAgentMessage: "",
    lastError: "",
    stderr: "",
    finalOutput: "",
    outFile,
    logFile,
    child,
    timer: null,
  };

  job.timer = setTimeout(() => {
    if (job.status !== "running") return;
    job.status = "timeout";
    job.lastError = `Timed out after ${timeoutMs}ms`;
    appendJobLog(logFile, `- [${new Date().toLocaleTimeString()}] 超时中止 (${timeoutMs}ms)`);
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, timeoutMs);

  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const evt = JSON.parse(trimmed);
        if (!job.sessionId) {
          if (typeof evt.thread_id === "string") job.sessionId = evt.thread_id;
          else if (typeof evt.session_id === "string") job.sessionId = evt.session_id;
          else if (evt.thread && typeof evt.thread.id === "string") job.sessionId = evt.thread.id;
        }
        if (evt.type === "item.completed" && evt.item?.type === "agent_message" && typeof evt.item.text === "string") {
          job.lastAgentMessage = evt.item.text;
        }
        if (evt.type === "turn.failed" && evt.error?.message) {
          job.lastError = evt.error.message;
        } else if (evt.type === "error" && evt.message) {
          job.lastError = evt.message;
        }
        const summary = summarizeEvent(evt);
        if (summary) {
          const entry = `[${new Date().toLocaleTimeString()}] ${summary}`;
          job.events.push(entry);
          if (job.events.length > 100) job.events.shift();
          appendJobLog(logFile, `- ${entry}`);
        }
      } catch {
        // ignore non-JSON
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    job.stderr += chunk;
    if (job.stderr.length > 16000) job.stderr = job.stderr.slice(-16000);
  });

  child.on("error", (err) => {
    clearTimeout(job.timer);
    job.status = "failed";
    job.endedAt = Date.now();
    job.lastError = err.message;
    appendJobLog(logFile, `\n## 进程错误\n${err.message}`);
  });

  child.on("close", (code) => {
    clearTimeout(job.timer);
    job.exitCode = code;
    job.endedAt = Date.now();
    const fileOut = safeReadAndRemove(job.outFile).trim();
    job.finalOutput = fileOut || job.lastAgentMessage || "";
    if (job.status === "running") {
      job.status = code === 0 ? "completed" : "failed";
    }
    appendJobLog(
      logFile,
      `\n## 结束 (${job.status}, exit=${code}, session_id=${job.sessionId || "unknown"})\n\n${job.finalOutput || job.lastError || job.stderr.trim()}`
    );
  });

  child.stdin.write(prompt, "utf8");
  child.stdin.end();

  jobs.set(jobId, job);

  return {
    content: [
      {
        type: "text",
        text: [
          `job_id: ${jobId}`,
          `status: running`,
          `title: ${title}`,
          `sandbox: ${sandbox}`,
          `log_file: ${logFile}`,
          `提示：调用 codex_status({ job_id: "${jobId}" }) 可查看实时进度与最终输出。`,
        ].join("\n"),
      },
    ],
  };
}

function handleCodexStatus(params) {
  const jobId = params?.job_id ? String(params.job_id).trim() : "";
  const tail = Number(params?.tail) > 0 ? Math.min(50, Number(params.tail)) : 15;

  if (!jobId) {
    if (jobs.size === 0) {
      return { content: [{ type: "text", text: "当前没有异步 Codex 任务。" }] };
    }
    const lines = [];
    for (const j of jobs.values()) {
      const elapsedSec = Math.round(((j.endedAt || Date.now()) - j.startedAt) / 1000);
      lines.push(
        `- ${j.jobId} | ${j.status} | ${elapsedSec}s | session=${j.sessionId || "pending"} | ${j.title}`
      );
    }
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }

  const job = jobs.get(jobId);
  if (!job) {
    return {
      isError: true,
      content: [{ type: "text", text: `找不到任务: ${jobId}` }],
    };
  }

  const elapsedSec = Math.round(((job.endedAt || Date.now()) - job.startedAt) / 1000);
  const recentEvents = job.events.slice(-tail);

  const parts = [
    `job_id: ${job.jobId} | status: ${job.status} | elapsed: ${elapsedSec}s | session_id: ${job.sessionId || "pending"} | exit_code: ${job.exitCode ?? "running"}`,
    `log_file: ${job.logFile}`,
  ];

  if (recentEvents.length > 0) {
    parts.push(`\n--- 最近进度 (${recentEvents.length}/${job.events.length}) ---\n${recentEvents.join("\n")}`);
  } else if (job.status === "running") {
    parts.push(`\n--- 最近进度 ---\n(任务已启动，正在等待首批事件流...)`);
  }

  if (job.status !== "running") {
    if (job.finalOutput) {
      parts.push(`\n--- 最终输出 ---\n${job.finalOutput}`);
    } else if (job.lastError || job.stderr.trim()) {
      parts.push(`\n--- 错误信息 ---\n${job.lastError || job.stderr.trim()}`);
    }
  }

  return {
    isError: job.status === "failed" || job.status === "timeout",
    content: [{ type: "text", text: parts.join("\n") }],
  };
}

function handleCodexStop(params) {
  const jobId = String(params?.job_id || "").trim();
  if (!jobId) throw new Error("Missing required parameter: job_id");
  const job = jobs.get(jobId);
  if (!job) {
    return { isError: true, content: [{ type: "text", text: `找不到任务: ${jobId}` }] };
  }
  if (job.status !== "running") {
    return { content: [{ type: "text", text: `任务 ${jobId} 已经结束 (status=${job.status})。` }] };
  }
  job.status = "stopped";
  clearTimeout(job.timer);
  try {
    job.child.kill("SIGKILL");
  } catch {
    // ignore
  }
  appendJobLog(job.logFile, `- [${new Date().toLocaleTimeString()}] 任务已被手动中止`);
  return { content: [{ type: "text", text: `已中止任务 ${jobId} (session_id=${job.sessionId || "unknown"})。` }] };
}

const TOOLS = [
  {
    name: "codex_start",
    description:
      "Start a non-blocking background Codex task (or resume an existing session_id) and return job_id + live Markdown log path immediately. Use this for medium/large coding, refactoring, or deep research tasks so they never hit MCP call timeouts, and poll progress via codex_status.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short human-readable task title for live logs." },
        prompt: { type: "string", description: "Detailed engineering specification for Codex." },
        cwd: { type: "string", description: "Absolute working directory path." },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write"],
          default: "read-only",
          description: "Sandbox mode.",
        },
        session_id: {
          type: "string",
          description: "Optional existing Codex session_id to resume asynchronously.",
        },
        model: {
          type: "string",
          description: `已强制锁定为 ${ENFORCED_MODEL} + ${ENFORCED_REASONING_EFFORT}（入参将被覆盖）。`,
        },
        reasoning_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh"],
          description: `已强制锁定为 ${ENFORCED_MODEL} + ${ENFORCED_REASONING_EFFORT}（入参将被覆盖）。`,
        },
        timeout_ms: {
          type: "number",
          description: "Overall job timeout in ms (default: 1200000 = 20 minutes).",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "codex_status",
    description:
      "Inspect real-time progress events, session_id, log file path, and final output of a background task started by codex_start. Omit job_id to list all jobs.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID returned by codex_start (optional)." },
        tail: { type: "number", description: "How many recent progress events to show (default: 15)." },
      },
    },
  },
  {
    name: "codex_stop",
    description: "Terminate a running background Codex task started by codex_start.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID to stop." },
      },
      required: ["job_id"],
    },
  },
  {
    name: "codex_exec",
    description:
      "Run a quick synchronous Codex task (best for <90s read-only audits or small edits). For longer tasks, prefer codex_start + codex_status.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The task or question for Codex." },
        cwd: { type: "string", description: "Working directory for Codex (absolute path)." },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write"],
          default: "read-only",
        },
        model: {
          type: "string",
          description: `已强制锁定为 ${ENFORCED_MODEL} + ${ENFORCED_REASONING_EFFORT}（入参将被覆盖）。`,
        },
        reasoning_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh"],
          description: `已强制锁定为 ${ENFORCED_MODEL} + ${ENFORCED_REASONING_EFFORT}（入参将被覆盖）。`,
        },
        timeout_ms: { type: "number", description: "Timeout in ms (default: 300000)." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "codex_reply",
    description:
      "Continue an existing Codex session synchronously by session_id for quick follow-up questions or memory wrap-up.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Previous session_id." },
        prompt: { type: "string", description: "Follow-up prompt." },
        cwd: { type: "string", description: "Working directory (absolute path)." },
        model: {
          type: "string",
          description: `已强制锁定为 ${ENFORCED_MODEL} + ${ENFORCED_REASONING_EFFORT}（入参将被覆盖）。`,
        },
        reasoning_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh"],
          description: `已强制锁定为 ${ENFORCED_MODEL} + ${ENFORCED_REASONING_EFFORT}（入参将被覆盖）。`,
        },
        timeout_ms: { type: "number", description: "Timeout in ms (default: 300000)." },
      },
      required: ["session_id", "prompt"],
    },
  },
  {
    name: "codex_review",
    description:
      "Run Codex's built-in non-interactive code review against uncommitted changes, a base branch diff, or a specific commit.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Absolute path to the Git repository." },
        uncommitted: { type: "boolean", description: "Review uncommitted changes." },
        base: { type: "string", description: "Base branch name." },
        commit: { type: "string", description: "Commit SHA to review." },
        prompt: { type: "string", description: "Optional review instructions." },
        timeout_ms: { type: "number", description: "Timeout in ms (default: 300000)." },
      },
      required: ["cwd"],
    },
  },
];

function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendMessage({ jsonrpc: "2.0", id, error: err });
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    switch (method) {
      case "initialize": {
        const protocolVersion = params?.protocolVersion || "2024-11-05";
        sendResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
        return;
      }
      case "ping": {
        sendResult(id, {});
        return;
      }
      case "tools/list": {
        sendResult(id, { tools: TOOLS });
        return;
      }
      case "tools/call": {
        const name = params?.name;
        const args = params?.arguments || {};
        let result;
        if (name === "codex_start") result = handleCodexStart(args);
        else if (name === "codex_status") result = handleCodexStatus(args);
        else if (name === "codex_stop") result = handleCodexStop(args);
        else if (name === "codex_exec") result = await handleCodexExec(args);
        else if (name === "codex_reply") result = await handleCodexReply(args);
        else if (name === "codex_review") result = await handleCodexReview(args);
        else {
          sendError(id, -32601, `Unknown tool: ${name}`);
          return;
        }
        sendResult(id, result);
        return;
      }
      default:
        sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    sendError(id, -32603, err?.message || String(err));
  }
}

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
  handleRequest(msg).catch((err) => {
    log("Unhandled request error:", err.stack || err.message);
  });
});

rl.on("close", () => {
  for (const job of jobs.values()) {
    if (job.status === "running") {
      try {
        job.child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }
  process.exit(0);
});
