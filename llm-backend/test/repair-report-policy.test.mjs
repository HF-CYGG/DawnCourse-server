import assert from "node:assert/strict";
import test from "node:test";
import {
  summarizeBaselineReportsForTest,
  summarizeCandidateReportsForTest,
  summarizeRegressionReportsForTest
} from "../dist/repair.js";

const passed = { ok: true, schemaValid: true, resultCount: 3 };
const empty = { ok: true, schemaValid: true, resultCount: 0 };
const invalid = { ok: true, schemaValid: false, resultCount: 3 };
const crashed = { ok: false, schemaValid: false, resultCount: 0, errorCode: "script_exception" };

test("baseline replay is reproduced only when every authorized sample still fails", () => {
  assert.equal(summarizeBaselineReportsForTest([empty, invalid, crashed]).reproduced, true);
  assert.equal(summarizeBaselineReportsForTest([empty, passed]).reproduced, false);
});

test("candidate test passes only when every current issue sample is valid and non-empty", () => {
  assert.equal(summarizeCandidateReportsForTest([passed, { ...passed, resultCount: 1 }]).passed, true);
  assert.equal(summarizeCandidateReportsForTest([passed, empty]).passed, false);
  assert.equal(summarizeCandidateReportsForTest([passed, invalid]).passed, false);
});

test("没有黄金用例时回归结论是 no_baseline，而不是静默算通过", () => {
  // 旧口径把「一条回归样本都没有」记成 limited_regression/passed，产出的 release 于是被标成
  // 已验证并可直接发布。现在显式区分：作业继续，但结论是 no_baseline，由发布页二次确认。
  assert.deepEqual(summarizeRegressionReportsForTest([]), { status: "no_baseline", passed: true });
  assert.deepEqual(summarizeRegressionReportsForTest([passed, { ...passed, resultCount: 1 }]), { status: "passed", passed: true });
  assert.deepEqual(summarizeRegressionReportsForTest([passed, crashed]), { status: "failed", passed: false });
});

test("基础设施故障不得被判成「故障复现成功」或「回归失败」", () => {
  // runner 宕机 / 超时 / 返回非法响应时，旧实现会把它当成脚本失败：
  // baseline 判据是「所有样本都失败即复现成功」，于是 runner 一挂就会对每个 issue 白烧一轮大模型。
  const infra = { ok: false, schemaValid: false, resultCount: 0, errorCode: "runner_unreachable" };
  const infraTimeout = { ok: false, schemaValid: false, resultCount: 0, errorCode: "runner_request_timeout" };
  const infraHttp = { ok: false, schemaValid: false, resultCount: 0, errorCode: "http_503" };

  assert.deepEqual(summarizeBaselineReportsForTest([empty, infra]), { reproduced: false, infrastructureError: true });
  assert.deepEqual(summarizeBaselineReportsForTest([infraTimeout]), { reproduced: false, infrastructureError: true });
  assert.deepEqual(summarizeCandidateReportsForTest([passed, infraHttp]), { passed: false, infrastructureError: true });
  assert.deepEqual(summarizeRegressionReportsForTest([passed, infra]), { status: "infrastructure_error", passed: false });

  // 脚本自身崩溃仍然是正常的「失败」，不受影响
  assert.deepEqual(summarizeBaselineReportsForTest([empty, crashed]), { reproduced: true, infrastructureError: false });
});
