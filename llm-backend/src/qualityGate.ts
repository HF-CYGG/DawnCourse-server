/**
 * 文件说明：候选脚本解析结果质量分门禁（字段完整度质检）。
 *
 * 借鉴 cakeni/CourseSchedule 的字段完整度审计思路：
 * 沙箱跑通（resultCount >= 1 && schemaValid）只是及格线；在单条上报即修且支持
 * 「质量分达标自动推校内灰度」的场景下，必须量化评估课程名、周次、节次、地点、教师
 * 与重复率，拦截「硬编码 1 门假课」「全是空教室/乱码」等低质量候选。
 */

import { RunnerResponse } from "./types.js";

export interface QualityMetrics {
  courseCount: number;
  nameCoverage: number;
  weekCoverage: number;
  sectionCoverage: number;
  locationCoverage: number;
  teacherCoverage: number;
  duplicateRatio: number;
}

export interface ParseQualityReport {
  score: number;
  passed: boolean;
  grade: "A" | "B" | "C" | "D";
  summary: string;
  metrics: QualityMetrics;
  warnings: string[];
}

interface NormalizedCourseView {
  name: string;
  dayOfWeek: number;
  startSection: number;
  endSection: number;
  weeks: number[];
  location: string;
  teacher: string;
}

/**
 * 评估一次沙箱运行的解析质量分（0-100）。
 *
 * 权重设计（满分 100）：
 * - 课程数量合理性（>=2 门满分 20，1 门给 12 分，防单课硬编码）
 * - 课程名有效率（25 分）
 * - 星期/节次合法率（20 分）
 * - 周次合法率（15 分）
 * - 上课地点填充率（12 分）
 * - 授课教师填充率（8 分）
 * - 重复率惩罚（重复率超过 10% 按比例扣分，最高扣 25 分）
 */
export function evaluateParseQuality(
  report: Pick<RunnerResponse, "ok" | "schemaValid" | "resultCount" | "result">,
  minPassScore = 70
): ParseQualityReport {
  const emptyMetrics: QualityMetrics = {
    courseCount: 0,
    nameCoverage: 0,
    weekCoverage: 0,
    sectionCoverage: 0,
    locationCoverage: 0,
    teacherCoverage: 0,
    duplicateRatio: 0
  };
  if (!report.ok || !report.schemaValid) {
    return {
      score: 0,
      passed: false,
      grade: "D",
      summary: "沙箱未通过结构契约校验",
      metrics: emptyMetrics,
      warnings: ["沙箱运行未通过或 schemaValid=false"]
    };
  }

  const rawItems = extractCourseItems(report.result);
  const count = rawItems.length || Number(report.resultCount || 0);
  if (count <= 0) {
    return {
      score: 0,
      passed: false,
      grade: "D",
      summary: "未提取到任何课程记录",
      metrics: emptyMetrics,
      warnings: ["解析结果为空"]
    };
  }

  // 若 runner 未回传详细 result 数组但通过了 schemaValid 且有条数，给保守基线分
  if (rawItems.length === 0) {
    const baseScore = count >= 2 ? 72 : 60;
    return {
      score: baseScore,
      passed: baseScore >= minPassScore,
      grade: scoreToGrade(baseScore),
      summary: `解析 ${count} 门课（无明细载荷，按保守基线评 ${baseScore} 分）`,
      metrics: {
        courseCount: count,
        nameCoverage: 1,
        weekCoverage: 1,
        sectionCoverage: 1,
        locationCoverage: 0,
        teacherCoverage: 0,
        duplicateRatio: 0
      },
      warnings: count < 2 ? ["仅解析到 1 门课程，建议人工复核是否漏课"] : []
    };
  }

  const normalized = rawItems.map(normalizeCourseItem);
  const total = normalized.length;
  let validNames = 0;
  let validWeeks = 0;
  let validSections = 0;
  let hasLocation = 0;
  let hasTeacher = 0;
  const dedupeKeys = new Set<string>();

  for (const item of normalized) {
    if (isValidCourseName(item.name)) validNames += 1;
    if (item.weeks.length > 0 && item.weeks.every((w) => w >= 1 && w <= 30)) validWeeks += 1;
    if (item.dayOfWeek >= 1 && item.dayOfWeek <= 7 && item.startSection >= 1 && item.endSection >= item.startSection && item.endSection <= 20) {
      validSections += 1;
    }
    if (item.location.length > 0 && !/^(未知|待定|null|undefined|-+)$/i.test(item.location)) hasLocation += 1;
    if (item.teacher.length > 0 && !/^(未知|待定|null|undefined|-+)$/i.test(item.teacher)) hasTeacher += 1;
    dedupeKeys.add(`${item.name}|${item.dayOfWeek}|${item.startSection}|${item.endSection}|${item.weeks.join(",")}`);
  }

  const nameCoverage = validNames / total;
  const weekCoverage = validWeeks / total;
  const sectionCoverage = validSections / total;
  const locationCoverage = hasLocation / total;
  const teacherCoverage = hasTeacher / total;
  const duplicateRatio = Math.max(0, (total - dedupeKeys.size) / total);

  const countPoints = total >= 3 ? 20 : total === 2 ? 17 : 12;
  const rawScore =
    countPoints +
    nameCoverage * 25 +
    sectionCoverage * 20 +
    weekCoverage * 15 +
    locationCoverage * 12 +
    teacherCoverage * 8;
  const duplicatePenalty = duplicateRatio > 0.1 ? Math.min(25, (duplicateRatio - 0.1) * 100) : 0;
  const score = Math.max(0, Math.min(100, Math.round(rawScore - duplicatePenalty)));

  const warnings: string[] = [];
  if (total === 1) warnings.push("仅解析到 1 门课程，请确认页面是否包含完整课表");
  if (locationCoverage < 0.5) warnings.push(`上课地点完整度偏低（${Math.round(locationCoverage * 100)}%）`);
  if (teacherCoverage < 0.3) warnings.push(`授课教师完整度偏低（${Math.round(teacherCoverage * 100)}%）`);
  if (duplicateRatio > 0.1) warnings.push(`存在重复课程记录（重复率 ${Math.round(duplicateRatio * 100)}%）`);
  if (weekCoverage < 0.9) warnings.push(`部分课程周次不合法（合法率 ${Math.round(weekCoverage * 100)}%）`);

  const summary = `质量分 ${score}/100｜解析 ${total} 门课｜地点 ${Math.round(locationCoverage * 100)}%｜教师 ${Math.round(teacherCoverage * 100)}%｜周次 ${Math.round(weekCoverage * 100)}%`;
  return {
    score,
    passed: score >= minPassScore,
    grade: scoreToGrade(score),
    summary,
    metrics: {
      courseCount: total,
      nameCoverage: roundRatio(nameCoverage),
      weekCoverage: roundRatio(weekCoverage),
      sectionCoverage: roundRatio(sectionCoverage),
      locationCoverage: roundRatio(locationCoverage),
      teacherCoverage: roundRatio(teacherCoverage),
      duplicateRatio: roundRatio(duplicateRatio)
    },
    warnings
  };
}

/** 聚合多条样本的质量报告，取最弱样本分作为兜底并保留平均覆盖率。 */
export function aggregateQualityReports(reports: ParseQualityReport[], minPassScore = 70): ParseQualityReport {
  if (!reports.length) {
    return evaluateParseQuality({ ok: false, schemaValid: false, resultCount: 0 }, minPassScore);
  }
  if (reports.length === 1) return reports[0];
  const minScore = Math.min(...reports.map((item) => item.score));
  const avg = (picker: (item: ParseQualityReport) => number) =>
    roundRatio(reports.reduce((acc, item) => acc + picker(item), 0) / reports.length);
  const totalCourses = reports.reduce((acc, item) => acc + item.metrics.courseCount, 0);
  const warnings = Array.from(new Set(reports.flatMap((item) => item.warnings)));
  return {
    score: minScore,
    passed: minScore >= minPassScore,
    grade: scoreToGrade(minScore),
    summary: `综合质量分 ${minScore}/100（${reports.length} 份样本，共 ${totalCourses} 门课）`,
    metrics: {
      courseCount: totalCourses,
      nameCoverage: avg((r) => r.metrics.nameCoverage),
      weekCoverage: avg((r) => r.metrics.weekCoverage),
      sectionCoverage: avg((r) => r.metrics.sectionCoverage),
      locationCoverage: avg((r) => r.metrics.locationCoverage),
      teacherCoverage: avg((r) => r.metrics.teacherCoverage),
      duplicateRatio: avg((r) => r.metrics.duplicateRatio)
    },
    warnings
  };
}

function extractCourseItems(raw: unknown): Array<Record<string, unknown>> {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) {
    return value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of ["courses", "courseInfos", "timetable", "data", "list", "items"]) {
      if (Array.isArray(obj[key])) {
        return (obj[key] as unknown[]).filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
      }
    }
  }
  return [];
}

function normalizeCourseItem(item: Record<string, unknown>): NormalizedCourseView {
  const name = String(item.name || item.title || "").trim();
  const dayOfWeek = Number(item.dayOfWeek ?? item.day ?? 0);
  const sections = extractSectionNumbers(item);
  const startSection = sections.length ? Math.min(...sections) : Number(item.startSection || 0);
  const duration = Number(item.duration || 0);
  const endSection = sections.length
    ? Math.max(...sections)
    : Number(item.endSection || (startSection > 0 && duration > 0 ? startSection + duration - 1 : startSection));
  const weeks = extractWeekNumbers(item);
  const location = String(item.location ?? item.position ?? item.classroom ?? item.room ?? "").trim();
  const teacher = String(item.teacher ?? item.teachers ?? item.instructor ?? "").trim();
  return { name, dayOfWeek, startSection, endSection, weeks, location, teacher };
}

function extractSectionNumbers(item: Record<string, unknown>): number[] {
  if (!Array.isArray(item.sections)) return [];
  return item.sections
    .map((entry) => (typeof entry === "object" && entry !== null ? Number((entry as Record<string, unknown>).section) : Number(entry)))
    .filter((num) => Number.isInteger(num) && num > 0);
}

function extractWeekNumbers(item: Record<string, unknown>): number[] {
  if (Array.isArray(item.weeks)) {
    return item.weeks.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0);
  }
  const start = Number(item.startWeek || 0);
  const end = Number(item.endWeek || 0);
  if (Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end >= start && end <= 30) {
    const out: number[] = [];
    for (let w = start; w <= end; w += 1) out.push(w);
    return out;
  }
  return [];
}

function isValidCourseName(name: string): boolean {
  if (!name || name.length > 120) return false;
  if (/^(test|demo|sample|unknown|undefined|null|课程名称|测试课程)$/i.test(name)) return false;
  return true;
}

function scoreToGrade(score: number): "A" | "B" | "C" | "D" {
  if (score >= 85) return "A";
  if (score >= 70) return "B";
  if (score >= 50) return "C";
  return "D";
}

function roundRatio(value: number): number {
  return Math.round(Math.max(0, Math.min(1, value)) * 1000) / 1000;
}
