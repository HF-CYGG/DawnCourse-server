/**
 * 文件说明：验证「单条上报即修复」、质量分自动校内灰度、自动回滚守护、
 * 教务指纹识别、防登录词误杀及单校每日限流等核心升级逻辑。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { evaluateAutoRollback } from "../dist/autoRollbackGuard.js";
import { classifyFailure } from "../dist/classifier.js";
import { triggerRepairIfReady } from "../dist/collector.js";
import { config } from "../dist/config.js";
import { aggregateQualityReports, evaluateParseQuality } from "../dist/qualityGate.js";
import { resolveRepairAdmission } from "../dist/repair.js";
import { publishScriptRelease } from "../dist/scriptReleaseAdminService.js";
import { detectSystemTypeFromFingerprint } from "../dist/utils.js";

test("默认最小样本阈值已降为 1，单条有效样本即可触发自动修复", async () => {
  assert.equal(config.minQueueSize, 1);
  const startedJobs = [];
  const started = await triggerRepairIfReady(
    { issueId: "issue-single-1", queued: true, hasSample: true },
    {
      getRuntimePlatformConfig: async () => ({
        publicBaseUrl: "",
        runnerUrl: "http://localhost",
        minQueueSize: 1,
        repairDebounceMs: 0,
        runnerTimeoutMs: 5000,
        maxRepairRounds: 3,
        maxRepairAttempts: 5,
        maxConcurrentRepairJobs: 2,
        repairTimeoutMs: 600000,
        dailyLlmBudget: 0
      }),
      query: async () => ({ rows: [{ sample_count: 1, auto_repair_state: "enabled" }] }),
      startRepairJob: async (issueId, options) => {
        startedJobs.push({ issueId, options });
        return { jobId: "job-single", started: true };
      },
      addIssueEvent: async () => undefined
    }
  );

  assert.equal(started, true);
  assert.equal(startedJobs.length, 1);
  assert.equal(startedJobs[0].issueId, "issue-single-1");
});

test("配置短防抖窗口时，第 1 条样本进入 debouncing 状态并写回倒计时", async () => {
  const queries = [];
  const events = [];
  const started = await triggerRepairIfReady(
    { issueId: "issue-debounce-1", queued: true, hasSample: true },
    {
      getRuntimePlatformConfig: async () => ({
        publicBaseUrl: "",
        runnerUrl: "http://localhost",
        minQueueSize: 1,
        repairDebounceMs: 60000,
        runnerTimeoutMs: 5000,
        maxRepairRounds: 3,
        maxRepairAttempts: 5,
        maxConcurrentRepairJobs: 2,
        repairTimeoutMs: 600000,
        dailyLlmBudget: 0
      }),
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (sql.includes("SELECT sample_count")) {
          return { rows: [{ sample_count: 1, auto_repair_state: "enabled" }] };
        }
        return { rows: [] };
      },
      startRepairJob: async () => ({ jobId: "unused", started: true }),
      addIssueEvent: async (evt) => {
        events.push(evt);
      }
    }
  );

  assert.equal(started, true);
  assert.ok(queries.some((q) => q.sql.includes("auto_repair_state = 'debouncing'")));
  assert.ok(events.some((e) => e.message.includes("短防抖窗口")));
});

test("质量分门禁：完整课程数组得分达标，低完整度/空结果被拦截", () => {
  const highQuality = evaluateParseQuality(
    {
      ok: true,
      schemaValid: true,
      resultCount: 3,
      result: [
        { name: "高等数学", dayOfWeek: 1, startSection: 1, duration: 2, startWeek: 1, endWeek: 16, location: "教1-201", teacher: "张老师" },
        { name: "大学物理", dayOfWeek: 2, startSection: 3, duration: 2, startWeek: 1, endWeek: 16, location: "理3-105", teacher: "李老师" },
        { name: "数据结构", dayOfWeek: 4, startSection: 5, duration: 2, startWeek: 1, endWeek: 16, location: "计2-402", teacher: "王老师" }
      ]
    },
    70
  );
  assert.equal(highQuality.passed, true);
  assert.ok(highQuality.score >= 95);
  assert.equal(highQuality.grade, "A");

  const lowQuality = evaluateParseQuality(
    {
      ok: true,
      schemaValid: true,
      resultCount: 1,
      result: [{ name: "test", dayOfWeek: 1, startSection: 1, duration: 1, startWeek: 1, endWeek: 99, location: "", teacher: "" }]
    },
    70
  );
  assert.equal(lowQuality.passed, false);
  assert.ok(lowQuality.score < 50);

  const agg = aggregateQualityReports([highQuality, lowQuality], 70);
  assert.equal(agg.passed, false);
  assert.equal(agg.score, lowQuality.score);
});

test("自动回滚守护：起步阶段小基数（3 次事件）下异常率超 50% 即触发回滚", () => {
  const policy = { enabled: true, minEvents: 3, failureRate: 0.5 };
  const unhealthy = evaluateAutoRollback(
    {
      releaseId: "rel_1",
      scriptKey: "parser/parsers/zf.js/school/s1",
      name: "zf.js",
      version: 2,
      releaseStage: "canary",
      parentReleaseId: "rel_0",
      issueId: "issue_1",
      activated: 1,
      trialPassed: 0,
      failed: 2,
      quarantined: 0,
      rolledBack: 0
    },
    policy
  );
  assert.equal(unhealthy.shouldRollback, true);
  assert.match(unhealthy.reason, /异常率/);

  const healthy = evaluateAutoRollback(
    {
      releaseId: "rel_2",
      scriptKey: "parser/parsers/zf.js/school/s1",
      name: "zf.js",
      version: 2,
      releaseStage: "canary",
      parentReleaseId: "rel_0",
      issueId: "issue_1",
      activated: 4,
      trialPassed: 2,
      failed: 1,
      quarantined: 0,
      rolledBack: 0
    },
    policy
  );
  assert.equal(healthy.shouldRollback, false);
});

test("分类器防误杀：课表页导航栏含退出登录/修改密码时不误判为登录页", () => {
  const res = classifyFailure({
    session: { schoolSystemType: "UNKNOWN", sourceUrl: "https://jw.demo.edu.cn/eams5-student/course-table" },
    pageFingerprint: { host: "jw.demo.edu.cn", pathPattern: "/eams5-student/course-table", hasCourseKeyword: true, hasLoginKeyword: false },
    attempts: [{ parserName: "shuwei.js", failureType: "parser_empty" }],
    sanitizedContent: "<header>账号管理 | 修改密码 | 退出登录</header><table id='kbtable'><tr><td>星期一</td><td>高等数学 第1-16周</td></tr></table>"
  });
  assert.equal(res.repairDomain, "PARSER_FAILURE");
  assert.equal(res.shouldAutoRepair, true);
  assert.ok(res.evidence.some((e) => e.includes("shuwei")));
});

test("云端兜底失败若携带有效课表脱敏样本，自动升级为可修复 parser 工单", () => {
  const res = classifyFailure({
    session: { schoolSystemType: "QIANGZHI", sourceUrl: "https://jw.demo.edu.cn/jsxsd/xskb/xskb_list.do" },
    pageFingerprint: { host: "jw.demo.edu.cn", hasCourseKeyword: true },
    attempts: [{ parserName: "qiangzhi.js", failureType: "cloud_empty_result" }],
    failureStage: "CLOUD_PARSE",
    sanitizedContent: "<table id='timetable'><tr><td>星期二</td><td>线性代数 1-16周 教2-101</td></tr></table>"
  });
  assert.equal(res.repairDomain, "PARSER_FAILURE");
  assert.equal(res.targetType, "parser");
  assert.equal(res.shouldAutoRepair, true);
});

test("教务路径与页面脚本指纹自动识别主流厂商", () => {
  assert.equal(detectSystemTypeFromFingerprint({ sourceUrl: "https://a.edu.cn/jsxsd/xskb" }).systemType, "QIANGZHI");
  assert.equal(detectSystemTypeFromFingerprint({ sourceUrl: "https://a.edu.cn/jwglxt/kbcx" }).systemType, "ZF");
  assert.equal(detectSystemTypeFromFingerprint({ sourceUrl: "https://a.edu.cn/eams5-student/home" }).systemType, "SHUWEI");
  assert.equal(detectSystemTypeFromFingerprint({ sourceUrl: "https://a.edu.cn/jwweb/wsxk" }).systemType, "KINGOSOFT");
  assert.equal(detectSystemTypeFromFingerprint({ sourceUrl: "https://a.edu.cn/loginAction.do" }).systemType, "URP");
  assert.equal(detectSystemTypeFromFingerprint({ sourceUrl: "https://a.edu.cn/authserver/login" }).systemType, "WISEDU");
});

test("单校每日自动修复限流在非强制模式下生效", () => {
  const blocked = resolveRepairAdmission({
    issue: { repair_domain: "PARSER_FAILURE", target_type: "parser" },
    hasPendingRelease: false,
    maxRepairAttempts: 5,
    budgetBlocked: false,
    schoolDailyLimitBlocked: true,
    bypassThrottle: false
  });
  assert.deepEqual(blocked, { allowed: false, reason: "school_daily_auto_repair_limit_reached" });
});

test("起步阶段校内自动灰度允许 100% 放量并标记 autoPublished", async () => {
  const executed = [];
  const res = await publishScriptRelease("rel_school_1", "canary", 100, "auto-canary-gate", {
    acknowledgeNoBaseline: true,
    allowFullSchoolCanary: true,
    autoPublished: true,
    query: async () => ({
      rows: [
        {
          release_id: "rel_school_1",
          script_key: "parser/parsers/zf.js/school/demo",
          parent_release_id: "",
          issue_id: "issue_1",
          validation_status: "no_baseline"
        }
      ]
    }),
    withTx: async (cb) =>
      cb({
        query: async (sql, params) => {
          executed.push({ sql, params });
          return { rows: [] };
        }
      })
  });
  assert.equal(res.releaseStage, "canary");
  assert.equal(res.rolloutPercent, 100);
  assert.ok(executed.some((item) => item.sql.includes("SET auto_published = true")));
});
