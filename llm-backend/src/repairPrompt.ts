/**
 * 文件说明：脚本修复的提示词构造与上下文裁剪。
 *
 * 分离出来的原因：此前 prompt 直接内联在 repair.ts 里，且缺了最关键的一段上下文——
 * 沙箱会注入共享执行契约（script_host.js）与 common_parser_utils.js 依赖，并按契约的
 * inspectPayload 口径判定成败，但这些规则从没告诉过模型。模型盲写、沙箱按契约判死刑，
 * 是候选通过率低的首要原因。
 */

import { describeScriptRepairWorkflow, formatScriptRepairWorkflowLabel, ScriptRepairWorkflow } from "./repairWorkflow.js";
import { SCRIPT_ENTRY_NAMES } from "./candidateGate.js";
import { TargetType } from "./types.js";

/** 单次尝试的失败回执，用于下一轮生成时回灌。 */
export interface PreviousAttempt {
  round: number;
  /** 静态门禁拒绝原因（若在进沙箱前就被拦下） */
  gateReasons?: string[];
  errorCode?: string;
  errorMessage?: string;
  resultCount?: number;
  consoleTail?: string[];
}

export interface RepairPromptInput {
  workflow: ScriptRepairWorkflow;
  targetType: TargetType | string;
  scriptName: string;
  category: string;
  diagnosis: string;
  sample: string;
  oldScript: string;
  /** 当前对外服务的 script_host.js 源码，用于提取契约版本 */
  harnessSource?: string;
  /** 沙箱会一并注入的依赖脚本 */
  dependencies?: Array<{ name: string; content: string }>;
  previousAttempts?: PreviousAttempt[];
  sampleBudget?: number;
  oldScriptBudget?: number;
}

export const DEFAULT_SAMPLE_BUDGET = 12000;
export const DEFAULT_OLD_SCRIPT_BUDGET = 30000;

/**
 * 各 targetType 的返回值契约。
 *
 * 逐条对应 script_host.js 的 inspectParserPayload / inspectTermPayload / inspectNavigationPayload，
 * 包括「重复率超过 20% 直接判不合格」这种模型绝无可能猜到的规则。
 */
export function describeTargetContract(targetType: string): string {
  if (targetType === "parser") {
    return [
      "返回值契约（沙箱会严格按此校验，不满足即判失败）：",
      "- 返回课程数组，或可被 JSON.parse 成课程数组的字符串；",
      "- 每个课程需满足以下两种形态之一：",
      "  · Dawn 形态：name(非空字符串)、dayOfWeek(1-7)、startSection(正整数)、duration(正整数)、startWeek(正整数)、endWeek(正整数)；",
      "  · 小爱形态：day 或 dayOfWeek(1-7)、weeks(正整数数组)、sections(正整数数组，元素也可为 { section: n })；",
      "- 至少要有一门课通过上述校验，否则记 SCHEMA_INVALID；",
      "- 课程重复率超过 20% 会判 DUPLICATE_RATIO_HIGH——务必去重，不要对同一单元格重复产出；",
      "- 明确不处理该页面时可返回字符串 'do not continue'，但这会被视为 0 结果，不能用来绕过修复。"
    ].join("\n");
  }
  if (targetType === "term_extractor") {
    return [
      "返回值契约：返回学期选项数组（或含 terms/options 字段的对象），",
      "每项需有非空 label 与 value，且至少一项能匹配 /\\d{4}|semester|term/i。"
    ].join("\n");
  }
  if (targetType === "navigation") {
    return [
      "返回值契约：返回导航指令对象（或其数组），需含 action 与 target；",
      "action 需匹配 /navigate|click|open|redirect|state|menu|detect/i；",
      "target 需是 URL，或包含 xskb / schedule / timetable 之类的课表页标识。"
    ].join("\n");
  }
  return "返回值契约：返回与目标类型匹配的非空结构化对象或数组。";
}

/** 从 harness 源码里提取契约版本，失败则返回空串（仅用于提示，不影响流程）。 */
export function extractContractVersion(harnessSource: string): string {
  const match = /CONTRACT_VERSION\s*[=:]\s*['"]?([\w.]+)/.exec(harnessSource || "");
  return match ? match[1] : "";
}

/** 提取依赖脚本里的顶层函数名，告诉模型「这些工具已注入，直接调用即可」。 */
export function extractDependencyFunctions(source: string, limit = 40): string[] {
  const names: string[] = [];
  const pattern = /^\s*function\s+([A-Za-z_$][\w$]*)\s*\(/gm;
  let match = pattern.exec(source || "");
  while (match && names.length < limit) {
    if (!names.includes(match[1])) names.push(match[1]);
    match = pattern.exec(source || "");
  }
  return names;
}

/**
 * 样本裁剪。
 *
 * 直接 slice(0, N) 会把课表主体截掉——真正有信息量的 table 往往在页面靠后。
 * 这里优先保留含课表关键词的表格片段，再用页面头部补足剩余预算。
 */
export function clipSample(sample: string, budget = DEFAULT_SAMPLE_BUDGET): string {
  const text = String(sample || "");
  if (text.length <= budget) return text;

  const scored = extractTableBlocks(text)
    .map((block) => ({ block, score: scoreTimetableBlock(block) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  // 预留两成预算给页面头部（doctype、meta、学期下拉等定位信息）
  const headBudget = Math.floor(budget * 0.2);
  const tableBudget = budget - headBudget;

  const parts: string[] = [];
  let used = 0;
  for (const item of scored) {
    if (used >= tableBudget) break;
    const slice = item.block.slice(0, tableBudget - used);
    parts.push(slice);
    used += slice.length;
  }

  if (!parts.length) return `${text.slice(0, budget)}\n<!-- 样本已按长度截断 -->`;

  const head = text.slice(0, headBudget);
  return [
    `${head}\n<!-- …中间内容已省略… -->`,
    parts.join("\n<!-- …省略相邻内容… -->\n"),
    "<!-- 样本已按课表结构裁剪，非课表区域被省略 -->"
  ].join("\n");
}

/**
 * 旧脚本裁剪：保留头部（版本注释与常量）与入口函数附近，避免把关键实现截掉。
 */
export function clipOldScript(script: string, budget = DEFAULT_OLD_SCRIPT_BUDGET): string {
  const text = String(script || "");
  if (text.length <= budget) return text;

  const headBudget = Math.floor(budget * 0.3);
  const head = text.slice(0, headBudget);

  let entryIndex = -1;
  for (const name of SCRIPT_ENTRY_NAMES) {
    const index = text.indexOf(`function ${name}`);
    if (index >= 0 && (entryIndex < 0 || index < entryIndex)) entryIndex = index;
  }
  const tailBudget = budget - headBudget;
  const tail = entryIndex > headBudget ? text.slice(entryIndex, entryIndex + tailBudget) : text.slice(-tailBudget);
  return `${head}\n// …中间实现已省略，请在完整脚本中保留原有行为…\n${tail}`;
}

/** 构造诊断模型（低成本模型）的提示词。 */
export function buildDiagnosisPrompt(input: {
  targetType: string;
  scriptName: string;
  repairDomain: string;
  baselineErrorCode: string;
  baselineErrorMessage: string;
  consoleTail: string[];
  sample: string;
  oldScript: string;
}): string {
  return [
    "你是教务系统课表解析脚本的故障诊断助手。",
    "只输出严格 JSON，字段：rootCause(根因)、pageChanges(页面结构变化点数组)、fixHints(修改建议数组)。不要输出 markdown。",
    `问题域：${input.repairDomain}`,
    `目标类型：${input.targetType}`,
    `脚本：${input.scriptName}`,
    `沙箱基线报错：${input.baselineErrorCode || "(无错误码)"} ${input.baselineErrorMessage || ""}`.trim(),
    input.consoleTail.length ? `脚本运行日志尾部：\n${input.consoleTail.join("\n")}` : "",
    `脱敏页面样本：\n${clipSample(input.sample, 8000)}`,
    `当前脚本（可能已裁剪）：\n${clipOldScript(input.oldScript, 12000)}`
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** 构造脚本修复模型的提示词。 */
export function buildRepairPrompt(input: RepairPromptInput): string {
  const targetType = String(input.targetType || "");
  const contractVersion = extractContractVersion(input.harnessSource || "");
  const dependencies = input.dependencies || [];
  const dependencyLines = dependencies.map((dep) => {
    const functions = extractDependencyFunctions(dep.content);
    return functions.length ? `- ${dep.name}：${functions.join("、")}` : `- ${dep.name}`;
  });

  const workflowContract =
    input.workflow === "manual_capture"
      ? "这是「手动网页抓取后的固定页面解析脚本」。不要加入登录、跳转、验证码或页面导航逻辑，只负责从给定页面内容中提取课表。"
      : "这是「自动链路脚本」，可以包含自动登录、页面跳转、学期定位、页面状态识别与结构化提取。";

  const executionContract = [
    "运行环境（沙箱与真机使用同一份共享执行契约 script_host.js，两边判定完全一致）：",
    contractVersion ? `- 契约版本：${contractVersion}` : "",
    `- 脚本以裸源码方式执行，宿主从中提取入口函数，可识别的入口名：${SCRIPT_ENTRY_NAMES.join(" / ")}；`,
    "- 入口函数接收页面内容字符串作为唯一参数，可以同步返回，也可以返回 Promise；",
    "- 可用全局仅有 console 与 window（空对象）。document、fetch、XMLHttpRequest、process、require、Buffer、eval、" +
      "Function 构造器、动态 import 全部不可用，使用它们会被静态门禁直接拒绝；",
    "- 不要写 import / export 语句，输出必须是可直接执行的脚本源码。",
    dependencyLines.length
      ? `- 以下依赖会在你的脚本之前被注入，其中的函数可以直接调用，不要重复实现：\n${dependencyLines.join("\n")}`
      : ""
  ]
    .filter(Boolean)
    .join("\n");

  return [
    "你负责修复 Android 课表 App 使用的 JavaScript 教务解析/链路脚本。",
    "只输出严格 JSON，字段：diagnosis、patchSummary、proposedScript。不要输出 markdown，不要在 JSON 之外写任何解释。",
    "proposedScript 必须是完整、可直接运行的脚本全文，不允许写「其余保持不变」这类省略。",
    `修复工作流：${formatScriptRepairWorkflowLabel(input.workflow)}`,
    `工作流说明：${describeScriptRepairWorkflow(input.workflow)}`,
    workflowContract,
    executionContract,
    describeTargetContract(targetType),
    `诊断结论：${input.diagnosis}`,
    `目标类型：${targetType}`,
    `脚本名：${input.scriptName}（分类 ${input.category}）`,
    buildAttemptsBlock(input.previousAttempts || []),
    `脱敏页面样本：\n${clipSample(input.sample, input.sampleBudget ?? DEFAULT_SAMPLE_BUDGET)}`,
    `当前脚本：\n${clipOldScript(input.oldScript, input.oldScriptBudget ?? DEFAULT_OLD_SCRIPT_BUDGET)}`
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildAttemptsBlock(attempts: PreviousAttempt[]): string {
  if (!attempts.length) return "";
  const lines = attempts.map((attempt) => {
    const details: string[] = [];
    if (attempt.gateReasons?.length) details.push(`静态门禁拒绝：${attempt.gateReasons.join("；")}`);
    if (attempt.errorCode || attempt.errorMessage) {
      details.push(`沙箱报错：${attempt.errorCode || ""} ${attempt.errorMessage || ""}`.trim());
    }
    if (typeof attempt.resultCount === "number") details.push(`产出结果数：${attempt.resultCount}`);
    if (attempt.consoleTail?.length) details.push(`日志尾部：${attempt.consoleTail.join(" | ")}`);
    return `第 ${attempt.round} 轮失败 —— ${details.join("；") || "未知原因"}`;
  });
  return [
    "以下是你之前几轮修复的失败记录，请针对性修正，不要重复同样的错误：",
    ...lines,
    "请给出与上述失败点不同的修复思路。"
  ].join("\n");
}

/** 粗略抽取 HTML 中的表格块，用于样本裁剪。 */
function extractTableBlocks(text: string): string[] {
  const blocks: string[] = [];
  const pattern = /<table\b[\s\S]*?<\/table>/gi;
  let match = pattern.exec(text);
  while (match && blocks.length < 20) {
    blocks.push(match[0]);
    match = pattern.exec(text);
  }
  return blocks;
}

const TIMETABLE_KEYWORDS = ["星期", "周一", "第一节", "节次", "课程", "教室", "教师", "上课", "周次", "schedule", "timetable"];

function scoreTimetableBlock(block: string): number {
  let score = 0;
  for (const keyword of TIMETABLE_KEYWORDS) {
    if (block.includes(keyword)) score += 1;
  }
  // 行数多的表格更可能是课表主体
  const rows = (block.match(/<tr\b/gi) || []).length;
  return score > 0 ? score * 10 + Math.min(rows, 50) : 0;
}
