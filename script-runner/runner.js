/**
 * 脚本沙箱执行服务
 *
 * 职责：在隔离的子进程中执行候选脚本，并返回结构化的执行报告。
 *
 * 关键约束：入口探测、调用编排与结果校验一律交给共享执行契约
 * （server/html/scripts/runtime/script_host.js），不得在本文件内另行实现。
 * 此前本文件维护了一套独立的 resolveEntry/normalizeResult，与设备端 QuickJS 的
 * 契约不一致，导致「沙箱判定通过的修复脚本在设备上跑不通」。
 *
 * 隔离策略是三层纵深，任何一层都不单独可靠：
 * 1. 子进程 + SIGKILL 超时 + --max-old-space-size 内存上限；
 * 2. Node 权限模型（--experimental-permission）阻断 fs / child_process；
 *    这一层是必需的——遮蔽全局变量拦不住 `[].constructor.constructor("return import('node:fs')")`；
 * 3. 装载 harness 之后锁死 eval / Function / Function.prototype.constructor。
 * 网络出口不在 Node 权限模型覆盖范围内，由 compose 的网段隔离负责。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const PORT = Number(process.env.PORT || 8090);
const MAX_BODY = Number(process.env.MAX_RUNNER_BODY || 1024 * 1024);
/** 同时执行的脚本数上限：每个请求都会 spawn 一个 Node 进程，不限流会被内网任意调用打爆。 */
const MAX_CONCURRENCY = Math.max(1, Number(process.env.MAX_RUNNER_CONCURRENCY || 4));
/** 共享密钥。配置后所有 /run 请求必须带 X-Runner-Token。 */
const RUNNER_TOKEN = process.env.RUNNER_TOKEN || "";
const DEFAULT_MEMORY_LIMIT_MB = Number(process.env.RUNNER_MEMORY_LIMIT_MB || 128);

const RUNNER_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * 共享执行契约的候选路径（按优先级）
 *
 * 请求体里的 harnessSource 优先级最高：后端会把「即将下发给客户端的那一版 harness」
 * 随请求传入，从而保证沙箱校验环境与设备端完全一致。以下路径仅作为独立部署与测试兜底。
 */
const HARNESS_PATH_CANDIDATES = [
  process.env.SCRIPT_HOST_PATH,
  path.resolve(RUNNER_DIR, "../html/scripts/runtime/script_host.js"),
  "/usr/share/nginx/html/scripts/runtime/script_host.js",
  "/shared/scripts/runtime/script_host.js"
].filter(Boolean);

let cachedHarness = null;

/** 读取本地兜底的 harness 源码（结果缓存，失败返回空串） */
function loadLocalHarness() {
  if (cachedHarness !== null) return cachedHarness;
  for (const candidate of HARNESS_PATH_CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) {
        cachedHarness = fs.readFileSync(candidate, "utf8");
        return cachedHarness;
      }
    } catch {
      // 忽略单个候选路径的读取失败，继续尝试下一个
    }
  }
  cachedHarness = "";
  return cachedHarness;
}

/** 解析本次请求实际使用的 harness 源码 */
function resolveHarness(payload) {
  const provided = String(payload?.harnessSource || "").trim();
  if (provided) return provided;
  return loadLocalHarness();
}

/**
 * 探测当前 Node 是否支持权限模型。
 *
 * 标志在 Node 20/22 上叫 --experimental-permission，更新的版本改名为 --permission。
 * 这里一次性探测而不是硬编码，避免升级基础镜像时沙箱直接起不来。
 */
let cachedPermissionFlag;
function resolvePermissionFlag() {
  if (cachedPermissionFlag !== undefined) return cachedPermissionFlag;
  if (process.env.RUNNER_DISABLE_PERMISSION_MODEL === "1") {
    cachedPermissionFlag = null;
    return cachedPermissionFlag;
  }
  for (const flag of ["--experimental-permission", "--permission"]) {
    const probe = spawnSync(process.execPath, ["--no-warnings", flag, "-e", "process.stdout.write('ok')"], {
      encoding: "utf8",
      timeout: 10000
    });
    if (probe.status === 0 && String(probe.stdout || "").includes("ok")) {
      cachedPermissionFlag = flag;
      return cachedPermissionFlag;
    }
  }
  console.warn("[runner] node permission model unavailable; relying on container isolation only");
  cachedPermissionFlag = null;
  return cachedPermissionFlag;
}

/**
 * 供测试与后端复用的结果校验入口
 *
 * 直接委托共享契约，保证「测试断言的口径」与「沙箱实际判定的口径」是同一份实现。
 */
export function normalizeResultForTest(targetType, result) {
  const harness = loadLocalHarness();
  if (!harness) {
    return failure("harness_missing", "shared script host contract is not available");
  }
  const scope = {};
  // 间接 eval：让 harness 安装到当前进程的全局对象上，与子进程内的装载方式保持一致
  const install = new Function("globalThis", `${harness}\nreturn globalThis.__dawnHost;`);
  const host = install(scope) || scope.__dawnHost;
  const inspection = host.inspectPayload(targetType, result);
  return {
    ok: inspection.schemaValid && inspection.resultCount > 0,
    schemaValid: inspection.schemaValid,
    resultCount: inspection.resultCount,
    errorCode: inspection.errorCode,
    errorMessage: inspection.errorMessage
  };
}

/** 当前正在执行的脚本数。 */
let inFlight = 0;

export function createRunnerServer() {
  return http.createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") {
        return send(res, 200, { ok: true, inFlight, maxConcurrency: MAX_CONCURRENCY });
      }
      if (req.method !== "POST" || req.url !== "/run") return send(res, 404, failure("not_found", "not_found"));
      if (RUNNER_TOKEN && req.headers["x-runner-token"] !== RUNNER_TOKEN) {
        return send(res, 401, failure("unauthorized", "invalid runner token"));
      }
      if (inFlight >= MAX_CONCURRENCY) {
        // 503 是给后端 runnerClient 的退避信号，它会短暂等待后重试一次
        return send(res, 503, failure("runner_busy", `runner is at capacity (${MAX_CONCURRENCY})`));
      }

      const body = await readBody(req);
      const payload = JSON.parse(body || "{}");
      inFlight += 1;
      try {
        const result = await execute(payload);
        return send(res, 200, result);
      } finally {
        inFlight -= 1;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[runner] request failed: ${message}`);
      return send(res, 500, {
        ok: false,
        status: "failed",
        durationMs: 0,
        schemaValid: false,
        resultCount: 0,
        errorCode: "runner_server_error",
        errorMessage: message
      });
    }
  });
}

if (isMainModule()) {
  createRunnerServer().listen(PORT, "0.0.0.0", () => {
    console.log(
      `[runner] listening on ${PORT} (maxConcurrency=${MAX_CONCURRENCY}, auth=${RUNNER_TOKEN ? "on" : "off"}, permissionModel=${resolvePermissionFlag() || "off"})`
    );
  });
}

function execute(payload) {
  const timeoutMs = Math.max(500, Math.min(Number(payload.timeoutMs || 5000), 60000));
  // 内存上限此前只在类型定义里存在、从未实现：一个分配失控的脚本能把整个容器拖垮。
  const memoryLimitMb = Math.max(32, Math.min(Number(payload.memoryLimitMb || DEFAULT_MEMORY_LIMIT_MB), 1024));
  const started = Date.now();
  const harnessSource = resolveHarness(payload);
  if (!harnessSource) {
    return Promise.resolve({
      ok: false,
      status: "failed",
      durationMs: 0,
      schemaValid: false,
      resultCount: 0,
      console: [],
      errorCode: "harness_missing",
      errorMessage: "shared script host contract is not available"
    });
  }

  const permissionFlag = resolvePermissionFlag();
  const nodeArgs = ["--no-warnings", `--max-old-space-size=${memoryLimitMb}`];
  if (permissionFlag) nodeArgs.push(permissionFlag);
  nodeArgs.push("-e", childProgram());

  return new Promise((resolve) => {
    const child = spawn(process.execPath, nodeArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: process.env.PATH || "" }
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => {
      // 子进程强杀是唯一能中断同步死循环的手段：
      // harness 的执行预算只能覆盖微任务层，同步死循环必须靠这里兜底。
      child.kill("SIGKILL");
      finish({
        ok: false,
        status: "timeout",
        durationMs: Date.now() - started,
        schemaValid: false,
        resultCount: 0,
        console: [],
        errorCode: "timeout",
        errorMessage: "script execution timed out"
      });
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > 1024 * 1024) child.kill("SIGKILL");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      finish({
        ok: false,
        status: "failed",
        durationMs: Date.now() - started,
        schemaValid: false,
        resultCount: 0,
        console: [],
        errorCode: "runner_spawn_failed",
        errorMessage: error instanceof Error ? error.message : String(error)
      });
    });
    child.on("close", () => {
      clearTimeout(timer);
      try {
        if (!stdout.trim()) throw new Error("empty runner output");
        const json = JSON.parse(stdout);
        finish({ ...json, durationMs: Date.now() - started });
      } catch {
        finish({
          ok: false,
          status: "failed",
          durationMs: Date.now() - started,
          schemaValid: false,
          resultCount: 0,
          console: [],
          errorCode: "invalid_runner_output",
          errorMessage: stderr.slice(0, 1000) || stdout.slice(0, 1000)
        });
      }
    });
    // harness 通过 stdin 随负载传入，避免拼接进子进程源码时被脚本内容破坏
    child.stdin.end(JSON.stringify({ ...payload, harnessSource }));
  });
}

function childProgram() {
  return `
// 在锁死全局之前先把真实实现捕获下来：harness 需要 eval 装载，宿主包装器需要 Function。
const RealFunction = Function;
const RealEval = eval;
let input = "";
const __stdout = process.stdout;
process.stdin.on("data", c => input += c);
process.stdin.on("end", async () => {
  const started = Date.now();
  const logs = [];
  let payload = {};
  try {
    payload = JSON.parse(input || "{}");
  } catch (error) {
    __stdout.write(JSON.stringify({ ok: false, status: "failed", schemaValid: false, resultCount: 0, console: [], durationMs: 0, errorCode: "invalid_payload", errorMessage: "payload is not valid json" }));
    return;
  }
  const console = { log: (...args) => logs.push(args.map(String).join(" ")), warn: (...args) => logs.push(args.map(String).join(" ")), error: (...args) => logs.push(args.map(String).join(" ")) };
  const window = {};
  const document = undefined;
  const fetch = undefined;
  const XMLHttpRequest = undefined;
  try {
    // 先装载共享执行契约，再锁死宿主全局：harness 自身不依赖任何 Node 能力
    installHarness(String(payload.harnessSource || ""));
    lockDownHostGlobals();
    const host = globalThis.__dawnHost;
    if (!host) throw new Error("harness_not_installed");

    const exported = {};
    for (const dep of payload.dependencies || []) {
      Object.assign(exported, executeSource(String(dep.content || ""), console, window, document, fetch, XMLHttpRequest));
    }
    Object.assign(exported, executeSource(String(payload.scriptContent || ""), console, window, document, fetch, XMLHttpRequest));

    const options = {
      targetType: payload.targetType || "parser",
      entry: payload.entry || "",
      deadlineAt: Date.now() + Math.max(500, Number(payload.timeoutMs || 5000))
    };
    const pending = host.begin(exported, String(payload.sampleContent || ""), options);
    if (pending) {
      await host.settled();
    }
    if (!host.isSettled()) host.abortAsTimeout(options.entry);
    const outcome = host.result();
    __stdout.write(JSON.stringify({
      ok: outcome.ok,
      status: outcome.status,
      schemaValid: outcome.schemaValid,
      resultCount: outcome.resultCount,
      result: outcome.raw,
      entryUsed: outcome.entryUsed,
      contractVersion: outcome.contractVersion,
      console: logs,
      durationMs: Date.now() - started,
      errorCode: outcome.errorCode,
      errorMessage: outcome.errorMessage
    }));
  } catch (error) {
    __stdout.write(JSON.stringify({ ok: false, status: "failed", schemaValid: false, resultCount: 0, console: logs, durationMs: Date.now() - started, errorCode: "script_exception", errorMessage: error && error.message ? error.message : String(error) }));
  }
});
function installHarness(source) {
  if (!source) throw new Error("harness_missing");
  // RealEval 是间接调用，harness 会安装到真实全局对象上，供后续 host.* 调用
  RealEval(source);
}
function executeSource(source, console, window, document, fetch, XMLHttpRequest) {
  // 这段源码要穿过「模板字面量 -> 子进程 -e 源码 -> Function 体」三层，反斜杠转义极易算错；
  // 用 fromCharCode 拼出引号与换行，写出来的字节没有任何歧义。
  const NL = String.fromCharCode(10);
  const QUOTE = String.fromCharCode(34);
  const PROLOGUE = QUOTE + "use strict" + QUOTE + ";";
  const names = ["scheduleHtmlParser", "scheduleHtmlProvider", "scheduleTimer", "parse", "extractTermOptions", "detectPageState", "navigateToSchedule", "run"];
  const scriptGlobal = Object.create(null);
  const SafeFunction = function(sourceText) {
    if (String(sourceText || "").trim() === "return this") {
      return function() { return scriptGlobal; };
    }
    throw new Error("Function constructor is disabled in script runner");
  };
  const capture = "return {" + names.map(name => name + ": (typeof " + name + " !== 'undefined' ? " + name + " : (window." + name + " || globalThis." + name + "))").join(",") + "};";
  return RealFunction(
    "console",
    "window",
    "document",
    "fetch",
    "XMLHttpRequest",
    "globalThis",
    "self",
    "process",
    "require",
    "module",
    "exports",
    "Buffer",
    "setTimeout",
    "setInterval",
    "WebAssembly",
    "Function",
    PROLOGUE + NL + source + NL + capture
  )(console, window, document, fetch, XMLHttpRequest, scriptGlobal, scriptGlobal, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, SafeFunction) || {};
}
function lockDownHostGlobals() {
  for (const name of ["process", "require", "module", "exports", "Buffer", "SharedArrayBuffer", "WebAssembly"]) {
    try {
      Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false });
    } catch {
      try { globalThis[name] = undefined; } catch {}
    }
  }
  // 形参遮蔽拦不住 [].constructor.constructor 与间接 eval：必须把真实实现从原型链上摘掉。
  // RealFunction / RealEval 已在锁定前捕获，宿主自身不受影响。
  const denied = function() { throw new Error("dynamic code evaluation is disabled in script runner"); };
  const codeProtos = [Function.prototype];
  try { codeProtos.push(Object.getPrototypeOf(async function() {})); } catch {}
  try { codeProtos.push(Object.getPrototypeOf(function*() {})); } catch {}
  try { codeProtos.push(Object.getPrototypeOf(async function*() {})); } catch {}
  for (const proto of codeProtos) {
    try { Object.defineProperty(proto, "constructor", { value: denied, writable: false, configurable: false }); } catch {}
  }
  for (const name of ["Function", "eval"]) {
    try {
      Object.defineProperty(globalThis, name, { value: denied, writable: false, configurable: false });
    } catch {
      try { globalThis[name] = denied; } catch {}
    }
  }
  try { Object.freeze(Object.prototype); } catch {}
}
`;
}

function failure(errorCode, errorMessage, schemaValid = false) {
  return { ok: false, schemaValid, resultCount: 0, errorCode, errorMessage };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
      if (body.length > MAX_BODY) {
        reject(new Error("body_too_large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function isMainModule() {
  return process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
}
