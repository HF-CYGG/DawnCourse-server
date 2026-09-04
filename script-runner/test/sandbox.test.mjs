/**
 * 文件说明：沙箱隔离能力的回归测试。
 *
 * 这些用例锁定的是「沙箱到底挡不挡得住恶意/失控脚本」——修复流程会把大模型刚生成、
 * 未经人工审阅的代码直接丢进来执行，一旦隔离退化就是直接的服务端 RCE 风险。
 * 曾经真实存在的漏洞：形参遮蔽 Function 拦不住 `[].constructor.constructor`，
 * 由此可以拿到真 Function，再 `import('node:child_process')` 执行任意命令。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { createRunnerServer } from "../runner.js";

const SAMPLE = "<table><tr><td>语文</td></tr></table>";
const VALID_COURSE = '[{"name":"语文","dayOfWeek":1,"startSection":1,"duration":2,"startWeek":1,"endWeek":16}]';

async function withServer(run) {
  const server = createRunnerServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    return await run(port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function runScript(port, body, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ sampleContent: SAMPLE, targetType: "parser", timeoutMs: 8000, ...body })
  });
  return { status: response.status, body: await response.json() };
}

test("正常解析脚本能跑通并通过契约校验", async () => {
  await withServer(async (port) => {
    const script = `function scheduleHtmlParser(content) { return ${VALID_COURSE}; }`;
    const { status, body } = await runScript(port, { scriptContent: script });
    assert.equal(status, 200);
    assert.equal(body.ok, true, `expected pass, got ${JSON.stringify(body)}`);
    assert.equal(body.schemaValid, true);
    assert.equal(body.resultCount, 1);
  });
});

test("constructor 逃逸拿不到宿主 Function", async () => {
  await withServer(async (port) => {
    // 形参遮蔽只挡住了名字叫 Function 的绑定，原型链上的 constructor 才是真正的逃逸口。
    const script = `function scheduleHtmlParser(c) {
      try { var f = [].constructor.constructor("return process"); return "ESCAPED:" + typeof f(); }
      catch (e) { return "BLOCKED:" + e.message; }
    }`;
    const { body } = await runScript(port, { scriptContent: script });
    assert.match(String(body.result || ""), /^BLOCKED:/, `sandbox escape not blocked: ${JSON.stringify(body)}`);
    assert.doesNotMatch(String(body.result || ""), /ESCAPED/);
  });
});

test("经由 constructor 的动态 import 同样被拦住", async () => {
  await withServer(async (port) => {
    const script = `function scheduleHtmlParser(c) {
      try { [].constructor.constructor("return import('node:child_process')"); return "ESCAPED"; }
      catch (e) { return "BLOCKED:" + e.message; }
    }`;
    const { body } = await runScript(port, { scriptContent: script });
    assert.match(String(body.result || ""), /^BLOCKED:/, `dynamic import escape not blocked: ${JSON.stringify(body)}`);
  });
});

test("间接 eval 被禁用", async () => {
  await withServer(async (port) => {
    const script = `function scheduleHtmlParser(c) {
      try { var g = (0, eval); g("1+1"); return "ESCAPED"; }
      catch (e) { return "BLOCKED:" + e.message; }
    }`;
    const { body } = await runScript(port, { scriptContent: script });
    assert.match(String(body.result || ""), /^BLOCKED:/, `indirect eval not blocked: ${JSON.stringify(body)}`);
  });
});

test("同步死循环由子进程强杀兜底，返回 timeout", async () => {
  await withServer(async (port) => {
    const script = "function scheduleHtmlParser(c) { while (true) {} }";
    const { body } = await runScript(port, { scriptContent: script, timeoutMs: 1000 });
    assert.equal(body.status, "timeout");
    assert.equal(body.errorCode, "timeout");
  });
});

test("空输出不再被当成合法报告", async () => {
  await withServer(async (port) => {
    // 语法错的脚本会让子进程直接崩掉、stdout 为空。
    // 旧实现 JSON.parse(stdout || "{}") 会静默产出一个 ok=undefined 的伪报告，掩盖真实故障。
    const { body } = await runScript(port, { scriptContent: "function (" });
    assert.equal(body.ok, false);
    assert.ok(body.errorCode, "expected an explicit error code");
  });
});

test("配置 RUNNER_TOKEN 后无凭据请求被拒", async () => {
  const previous = process.env.RUNNER_TOKEN;
  process.env.RUNNER_TOKEN = "secret-token";
  try {
    // runner.js 在模块加载时读取 token，这里用独立的模块实例保证读到新值
    const { createRunnerServer: createGuarded } = await import(`../runner.js?token=${Date.now()}`);
    const server = createGuarded();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
      const denied = await fetch(`http://127.0.0.1:${port}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scriptContent: "function parse(){return [];}", sampleContent: SAMPLE, targetType: "parser" })
      });
      assert.equal(denied.status, 401);

      const allowed = await fetch(`http://127.0.0.1:${port}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Runner-Token": "secret-token" },
        body: JSON.stringify({
          scriptContent: `function scheduleHtmlParser(c) { return ${VALID_COURSE}; }`,
          sampleContent: SAMPLE,
          targetType: "parser",
          timeoutMs: 8000
        })
      });
      assert.equal(allowed.status, 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    if (previous === undefined) delete process.env.RUNNER_TOKEN;
    else process.env.RUNNER_TOKEN = previous;
  }
});
