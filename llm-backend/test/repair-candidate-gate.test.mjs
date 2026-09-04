/**
 * 文件说明：候选脚本静态门禁的回归测试。
 *
 * 门禁跑在沙箱之前，作用是「不合格的候选一律不消耗沙箱资源，并把拒绝理由回灌给模型」。
 * 最要命的一条是最后那个用例：模型没输出代码而是输出了一段解释时，旧实现会把整段自然语言
 * 当成脚本正文签名落库，产出一个必然跑不通的 release。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { inspectCandidateScript } from "../dist/candidateGate.js";
import { parseCandidate } from "../dist/repair.js";

const GOOD_PARSER = `function scheduleHtmlParser(content) {
  var courses = [];
  courses.push({ name: "语文", dayOfWeek: 1, startSection: 1, duration: 2, startWeek: 1, endWeek: 16 });
  return courses;
}`;

test("合规的解析器候选通过门禁", () => {
  const result = inspectCandidateScript({ script: GOOD_PARSER, targetType: "parser", category: "parsers" });
  assert.deepEqual(result, { ok: true, reasons: [] });
});

test("语法错误的候选被拒，且不会被执行", () => {
  const result = inspectCandidateScript({ script: "function scheduleHtmlParser( {", targetType: "parser", category: "parsers" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "candidate_syntax_error");
});

test("疑似被截断的候选被拒", () => {
  // 模型输出超过 max_tokens 时会返回半截脚本；长度远小于原脚本是最可靠的信号。
  const previousScript = GOOD_PARSER.repeat(20);
  const result = inspectCandidateScript({ script: GOOD_PARSER, targetType: "parser", category: "parsers", previousScript });
  assert.equal(result.ok, false);
  assert.equal(result.code, "candidate_truncated");
  assert.match(result.reasons[0], /截断/);
});

test("危险 API 在静态阶段就被拦下", () => {
  for (const snippet of [
    'var fs = require("node:fs");',
    "var p = process.env;",
    'var m = import("node:child_process");',
    'var f = [].constructor.constructor("return process");',
    'eval("1+1");',
    'var g = new Function("return this");'
  ]) {
    const result = inspectCandidateScript({
      script: `${GOOD_PARSER}\n${snippet}`,
      targetType: "parser",
      category: "parsers"
    });
    assert.equal(result.ok, false, `未拦截：${snippet}`);
    assert.equal(result.code, "candidate_forbidden_api", `未拦截：${snippet}`);
  }
});

test("没有任何已知入口函数的解析器候选被拒", () => {
  const result = inspectCandidateScript({
    script: "function helper(x) { return x; }",
    targetType: "parser",
    category: "parsers"
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "candidate_no_entry");
});

test("WebView 脚本不受解析器入口契约与出网限制约束", () => {
  // zf_nav.js / auto_sync_extractor.js 这类脚本运行在真实 WebView 里，
  // 形态是 IIFE 或自定义函数，自动登录时发请求也是正常行为。
  const webScript = `(function () {
    var el = document.querySelector(".menu");
    fetch("/xtgl/index.html");
    if (el) el.click();
  })();`;
  const result = inspectCandidateScript({ script: webScript, targetType: "navigation", category: "js" });
  assert.deepEqual(result, { ok: true, reasons: [] });

  // 但 Node 逃逸路径对它们同样禁止
  const escaping = inspectCandidateScript({
    script: 'var f = [].constructor.constructor("return process");',
    targetType: "navigation",
    category: "js"
  });
  assert.equal(escaping.ok, false);
  assert.equal(escaping.code, "candidate_forbidden_api");
});

test("模型输出散文时不再被当作脚本", () => {
  // 旧实现的 fallback 是「JSON 解析失败就把整段原文当脚本」，
  // 于是模型的解释文字会被签名写入 script_artifacts。
  const prose = "抱歉，我需要更多页面上下文才能给出修复方案。请提供完整的课表页 HTML。";
  const parsed = parseCandidate(prose);
  assert.equal(parsed.script, "");

  // 正常的 JSON 输出与围栏代码块仍然能被正确提取
  assert.equal(parseCandidate(JSON.stringify({ proposedScript: GOOD_PARSER, patchSummary: "fix" })).script, GOOD_PARSER);
  assert.match(parseCandidate("说明如下\n```js\n" + GOOD_PARSER + "\n```").script, /scheduleHtmlParser/);
});
