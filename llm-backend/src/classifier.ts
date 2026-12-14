import { IssueResolution, PageFingerprintInput, ParserAttemptInput, RepairDomain, TargetType } from "./types.js";
import { detectSystemTypeFromFingerprint, hostFromUrl, normalizeSystemType, parserForSystem, scriptId, sha256 } from "./utils.js";

interface ClassifyInput {
  session?: Record<string, unknown>;
  pageFingerprint?: PageFingerprintInput;
  attempts: ParserAttemptInput[];
  finalFailureType?: string;
  failureStage?: string;
  repairDomain?: RepairDomain;
  targetType?: TargetType;
  sourceUrl?: string;
  sanitizedContent?: string;
}

interface MutableResolution {
  repairDomain: RepairDomain;
  targetType: TargetType;
  category: string;
  scriptName: string;
  shouldAutoRepair: boolean;
  reason: string;
  confidence: number;
  evidence: string[];
}

const STAGE_ALIASES: Record<string, string> = {
  NAV: "NAVIGATION",
  NAVIGATION_FAILURE: "NAVIGATION",
  TERM: "TERM_EXTRACT",
  TERM_EXTRACT_FAILURE: "TERM_EXTRACT",
  TERM_EXTRACTOR: "TERM_EXTRACT",
  PARSER_FAILURE: "PARSER",
  PARSER_EMPTY: "PARSER",
  PARSER_CRASH: "PARSER",
  CLOUD: "CLOUD_PARSE",
  CLOUD_PARSE_FAILURE: "CLOUD_PARSE",
  LOGIN: "LOGIN_OR_CAPTCHA",
  CAPTCHA: "LOGIN_OR_CAPTCHA",
  UNSUPPORTED_PAGE: "NON_TIMETABLE_PAGE"
};

export function classifyFailure(input: ClassifyInput): IssueResolution {
  const session = input.session || {};
  const fingerprint = input.pageFingerprint || {};
  const rawSystemType = normalizeSystemType(String(session.schoolSystemType || ""));
  const sourceUrl = String(input.sourceUrl || session.sourceUrl || "");
  const sourceHost = (fingerprint.host || hostFromUrl(sourceUrl)).toLowerCase();
  const sourceUrlText = `${sourceUrl} ${fingerprint.pathPattern || ""}`.toLowerCase();
  const content = (input.sanitizedContent || "").toLowerCase();
  const detectedFingerprint =
    rawSystemType === "UNKNOWN"
      ? detectSystemTypeFromFingerprint({ sourceUrl, pathPattern: fingerprint.pathPattern, content })
      : { systemType: rawSystemType, evidence: "" };
  const systemType = rawSystemType !== "UNKNOWN" ? rawSystemType : detectedFingerprint.systemType;
  const attempts = input.attempts || [];
  const attemptSignals = attempts
    .map((attempt) => `${attempt.parserName || ""} ${attempt.failureType || ""} ${attempt.safeErrorCode || ""}`)
    .join(" ")
    .toLowerCase();
  const failureText = `${input.finalFailureType || ""} ${input.failureStage || ""} ${sourceUrlText} ${attemptSignals} ${content.slice(0, 800)}`.toLowerCase();
  const lastAttempt = attempts.find((attempt) => attempt.parserName) || attempts[0] || {};
  const attemptName = lastAttempt.parserName || parserForSystem(systemType);
  const attemptVersion = Number(lastAttempt.parserVersion || 0);
  const explicitStage = normalizeFailureStage(input.failureStage);

  const resolution = buildDefaultResolution(input, attemptName);
  if (detectedFingerprint.evidence) {
    resolution.evidence.push(detectedFingerprint.evidence);
  }
  if (explicitStage) {
    resolution.evidence.push(`failureStage=${explicitStage}`);
    applyExplicitStage(resolution, explicitStage, attemptName, content, Boolean(fingerprint.hasCourseKeyword));
  } else {
    applyHeuristics(resolution, {
      systemType,
      sourceHost,
      sourceUrlText,
      content,
      failureText,
      fingerprint,
      attemptName
    });
  }

  if (input.repairDomain && input.repairDomain !== "CLOUD_PARSE_FAILURE") {
    resolution.evidence.push(`client repairDomain=${input.repairDomain}`);
  }
  if (input.targetType && input.targetType !== "cloud_parse") {
    resolution.evidence.push(`client targetType=${input.targetType}`);
  }

  const failureType = normalizeFailureType(input.finalFailureType, resolution.repairDomain);
  const scriptIdentity = resolution.scriptName === "none" ? "none.none" : scriptId(resolution.category, resolution.scriptName);
  const issueKey = sha256(
    [
      normalizeSystemType(systemType),
      sourceHost,
      fingerprint.htmlStructureHash || fingerprint.bodyTextHash || fingerprint.pathPattern || "",
      resolution.repairDomain,
      scriptIdentity,
      attemptVersion,
      failureType
    ].join("|")
  );

  return {
    repairDomain: resolution.repairDomain,
    targetType: resolution.targetType,
    scriptId: scriptIdentity,
    scriptName: resolution.scriptName,
    category: resolution.category,
    version: attemptVersion,
    issueKey,
    failureType,
    sourceHost,
    shouldAutoRepair: resolution.shouldAutoRepair,
    reason: resolution.reason,
    confidence: clampConfidence(resolution.confidence),
    evidence: resolution.evidence.length ? resolution.evidence : ["fallback classifier rule"]
  };
}

function buildDefaultResolution(input: ClassifyInput, attemptName: string): MutableResolution {
  const repairDomain = input.repairDomain || "PARSER_FAILURE";
  const targetType = input.targetType || "parser";
  return {
    repairDomain,
    targetType,
    category: targetType === "parser" ? "parsers" : targetType === "none" ? "none" : "js",
    scriptName: attemptName,
    shouldAutoRepair: targetType !== "none" && repairDomain !== "CLOUD_PARSE_FAILURE",
    reason: "parser failure",
    confidence: 0.55,
    evidence: []
  };
}

function applyExplicitStage(
  resolution: MutableResolution,
  stage: string,
  attemptName: string,
  content = "",
  hasCourseKeyword = false
): void {
  if (stage === "LOGIN_OR_CAPTCHA") {
    Object.assign(resolution, noRepair("LOGIN_OR_CAPTCHA", "login or captcha page", 0.95));
    return;
  }
  if (stage === "NON_TIMETABLE_PAGE") {
    Object.assign(resolution, noRepair("NON_TIMETABLE_PAGE", "non timetable page", 0.92));
    return;
  }
  if (stage === "TERM_EXTRACT") {
    Object.assign(resolution, {
      repairDomain: "TERM_EXTRACT_FAILURE",
      targetType: "term_extractor",
      category: "js",
      scriptName: "auto_sync_extractor.js",
      shouldAutoRepair: true,
      reason: "term option extraction failed",
      confidence: 0.9
    });
    return;
  }
  if (stage === "NAVIGATION") {
    Object.assign(resolution, {
      repairDomain: "NAVIGATION_FAILURE",
      targetType: "navigation",
      category: "js",
      scriptName: "zf_nav.js",
      shouldAutoRepair: true,
      reason: "navigation failed",
      confidence: 0.9
    });
    return;
  }
  if (stage === "CLOUD_PARSE") {
    // 只有当云端兜底携带了明确包含课表结构的脱敏正文时，才自动升级为可修复的解析器目标；
    // 无有效课表样本时维持诊断态，不盲目消耗脚本修复模型。
    if (content && (hasCourseKeyword || looksLikeTimetable(content))) {
      resolution.evidence.push("cloud_fallback_promoted_to_parser");
      Object.assign(resolution, {
        repairDomain: "PARSER_FAILURE",
        targetType: "parser",
        category: "parsers",
        scriptName: attemptName,
        shouldAutoRepair: true,
        reason: "cloud fallback failed with timetable sample; promoted to parser repair",
        confidence: 0.84
      });
      return;
    }
    Object.assign(resolution, {
      repairDomain: "CLOUD_PARSE_FAILURE",
      targetType: "cloud_parse",
      category: "parsers",
      scriptName: attemptName,
      shouldAutoRepair: false,
      reason: "cloud fallback failed; awaiting concrete repair target",
      confidence: 0.82
    });
    return;
  }
  Object.assign(resolution, {
    repairDomain: "PARSER_FAILURE",
    targetType: "parser",
    category: "parsers",
    scriptName: attemptName,
    shouldAutoRepair: true,
    reason: "parser failure",
    confidence: 0.85
  });
}

function applyHeuristics(
  resolution: MutableResolution,
  input: {
    systemType: string;
    sourceHost: string;
    sourceUrlText: string;
    content: string;
    failureText: string;
    fingerprint: PageFingerprintInput;
    attemptName: string;
  }
): void {
  const { systemType, sourceHost, sourceUrlText, content, failureText, fingerprint, attemptName } = input;
  const hasTimetableStructure = Boolean(fingerprint.hasCourseKeyword) || looksLikeTimetable(content);
  const nonContentFailureText = `${sourceUrlText} ${failureText.slice(0, Math.max(0, failureText.length - Math.min(content.length, 800)))}`;
  if (fingerprint.hasCaptcha || (!hasTimetableStructure && includesAny(failureText, ["captcha", "验证码", "校验码", "图形码", "verify code"]))) {
    resolution.evidence.push("captcha marker detected");
    Object.assign(resolution, noRepair("LOGIN_OR_CAPTCHA", "login or captcha page", 0.9));
    return;
  }
  // 课表页导航栏常带「退出登录 / 修改密码 / 账号管理」等词，
  // 只有缺乏课表正文结构（或明确含密码输入框）时才判定为登录页，避免误杀真实课表样本。
  const hasPasswordInput = /<input[^>]+type=["']?password["']?/i.test(content);
  if (
    (!hasTimetableStructure &&
      (fingerprint.hasLoginKeyword ||
        hasPasswordInput ||
        includesAny(failureText, ["login", "未登录", "登录", "账号", "密码", "统一身份认证", "password"]))) ||
    (!hasTimetableStructure && includesAny(nonContentFailureText, ["login", "未登录"]))
  ) {
    resolution.evidence.push("login marker detected");
    Object.assign(resolution, noRepair("LOGIN_OR_CAPTCHA", "user needs login", 0.88));
    return;
  }
  if (includesAny(failureText, ["term", "semester", "学期", "学年", "学年学期", "选项为空", "extractor_empty", "term_options_empty"])) {
    resolution.evidence.push("term extraction marker detected");
    Object.assign(resolution, {
      repairDomain: "TERM_EXTRACT_FAILURE",
      targetType: "term_extractor",
      category: "js",
      scriptName: "auto_sync_extractor.js",
      shouldAutoRepair: true,
      reason: "term option extraction failed",
      confidence: 0.78
    });
    return;
  }
  if (includesAny(failureText, ["nav", "navigation", "入口", "菜单", "跳转", "未识别到登录入口", "未进入课表页"])) {
    resolution.evidence.push("navigation marker detected");
    Object.assign(resolution, {
      repairDomain: "NAVIGATION_FAILURE",
      targetType: "navigation",
      category: "js",
      scriptName: "zf_nav.js",
      shouldAutoRepair: true,
      reason: "navigation failed",
      confidence: 0.78
    });
    return;
  }
  if (includesAny(failureText, ["cloud", "云端", "云端解析", "cloud_empty_result"])) {
    resolution.evidence.push("cloud fallback marker detected");
    Object.assign(resolution, {
      repairDomain: "CLOUD_PARSE_FAILURE",
      targetType: "cloud_parse",
      category: "parsers",
      scriptName: attemptName,
      shouldAutoRepair: false,
      reason: "cloud fallback failed; awaiting concrete repair target",
      confidence: 0.72
    });
    return;
  }
  if (!fingerprint.hasCourseKeyword && !looksLikeTimetable(content) && looksLikeZhengfangPortal(systemType, sourceHost, sourceUrlText, content)) {
    resolution.evidence.push("zhengfang portal detected without timetable markers");
    Object.assign(resolution, {
      repairDomain: "NAVIGATION_FAILURE",
      targetType: "navigation",
      category: "js",
      scriptName: "zf_nav.js",
      shouldAutoRepair: true,
      reason: "zhengfang portal detected but timetable page not reached",
      confidence: 0.74
    });
    return;
  }
  if (!fingerprint.hasCourseKeyword && !looksLikeTimetable(content)) {
    resolution.evidence.push("no timetable markers detected");
    Object.assign(resolution, noRepair("NON_TIMETABLE_PAGE", "non timetable page", 0.7));
  }
}

function noRepair(domain: RepairDomain, reason: string, confidence: number): Partial<MutableResolution> {
  return {
    repairDomain: domain,
    targetType: "none",
    category: "none",
    scriptName: "none",
    shouldAutoRepair: false,
    reason,
    confidence
  };
}

function normalizeFailureStage(value: string | undefined): string {
  const raw = String(value || "").trim().toUpperCase();
  return STAGE_ALIASES[raw] || raw;
}

function looksLikeTimetable(content: string): boolean {
  if (!content) return false;
  return /课表|课程|星期|周次|节次|上课|教师|教室|教学班|timetable|schedule|kbtable|xskb|kbcx|kblist/.test(content);
}

function looksLikeZhengfangPortal(systemType: string, sourceHost: string, sourceUrlText: string, content: string): boolean {
  if (normalizeSystemType(systemType) !== "ZF") return false;
  const combined = `${sourceHost} ${sourceUrlText} ${content.slice(0, 300)}`.toLowerCase();
  return /(jwglxt|jwxt|xtgl|mmgl_|index_initmenu|xskb|xskbcx|kbcx|jsxsd)/.test(combined);
}

function normalizeFailureType(value: string | undefined, domain: RepairDomain): string {
  const raw = String(value || "").toLowerCase();
  if (domain === "TERM_EXTRACT_FAILURE") return "term_extract_failure";
  if (domain === "NAVIGATION_FAILURE") return "navigation_failure";
  if (domain === "LOGIN_OR_CAPTCHA") return "login_or_captcha";
  if (domain === "NON_TIMETABLE_PAGE") return "non_timetable_page";
  if (domain === "CLOUD_PARSE_FAILURE") return "cloud_parse_failure";
  if (raw.includes("empty")) return "parser_empty";
  if (raw.includes("schema")) return "schema_invalid";
  if (raw.includes("crash") || raw.includes("exception")) return "parser_crash";
  return "parser_failure";
}

function includesAny(value: string, needles: string[]): boolean {
  return needles.some((needle) => value.includes(needle.toLowerCase()));
}

function clampConfidence(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0.5));
}
