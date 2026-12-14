/**
 * 文件说明：候选脚本的静态准入门禁。
 *
 * 此前 LLM 生成的候选脚本零静态校验就直接进沙箱、并在通过后签名落库。两个后果：
 * 1. 模型返回的解释性文字、被 max_tokens 截断的半截代码也会被当成脚本，白白消耗一轮沙箱；
 * 2. 危险 API（require/process/动态 import/constructor 逃逸）只靠沙箱运行期兜底，
 *    而沙箱是「遮蔽」不是「隔离」，多一道静态拦截是最便宜的纵深防御。
 *
 * 门禁是纯函数：不访问数据库、不执行脚本（只编译），因此可以放在沙箱之前，
 * 拒绝原因还会作为约束回灌给下一轮生成。
 */

import vm from "node:vm";
import { TargetType } from "./types.js";

/**
 * 共享执行契约识别的入口函数名。
 *
 * 必须与 script-runner/runner.js 的 `names` 数组保持一致——两边曾各写一份，
 * 导致「沙箱能认的入口」与「校验要求的入口」漂移。
 */
export const SCRIPT_ENTRY_NAMES = [
  "scheduleHtmlParser",
  "scheduleHtmlProvider",
  "scheduleTimer",
  "parse",
  "extractTermOptions",
  "detectPageState",
  "navigateToSchedule",
  "run"
] as const;

/** 各 targetType 首选的入口名；命中其一即可，兜底允许任意已知入口。 */
const PREFERRED_ENTRIES: Record<string, string[]> = {
  parser: ["scheduleHtmlParser", "scheduleHtmlProvider", "parse"],
  term_extractor: ["extractTermOptions", "run", "parse"],
  navigation: ["navigateToSchedule", "detectPageState", "run"],
  cloud_parse: ["parse", "run"]
};

/**
 * 始终禁止的模式：这些是「逃出 JS 引擎、拿到宿主能力」的路径，
 * 无论脚本最终跑在服务端沙箱还是客户端 WebView 里都不该出现。
 */
const FORBIDDEN_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: "require()", pattern: /\brequire\s*\(/ },
  { label: "process 对象", pattern: /\bprocess\s*[.[]/ },
  { label: "动态 import()", pattern: /\bimport\s*\(/ },
  { label: "import/export 语句", pattern: /^\s*(?:import|export)\s+/m },
  { label: "constructor 逃逸", pattern: /constructor\s*(?:\.|\[\s*["'])\s*constructor/ },
  { label: "eval()", pattern: /\beval\s*\(/ },
  { label: "Function 构造器", pattern: /\bnew\s+Function\s*\(/ },
  { label: "WebAssembly", pattern: /\bWebAssembly\b/ },
  { label: "Buffer", pattern: /\bBuffer\s*\./ },
  { label: "原型污染 __proto__ 赋值", pattern: /__proto__\s*=/ }
];

/**
 * 仅对「走沙箱执行的解析器」额外禁止的模式。
 *
 * parsers 只应做「输入页面内容 -> 输出课表」的纯计算，出网即异常；
 * 而 js 分类脚本运行在真实 WebView 里，自动登录与查询课表本来就要发请求，
 * 对它们套用同一套规则会把 zf_nav.js 这类现有脚本全部误杀。
 */
const PARSER_ONLY_FORBIDDEN_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: "网络请求 fetch()", pattern: /fetch\s*\(/ },
  { label: "网络请求 XMLHttpRequest", pattern: /XMLHttpRequest/ }
];

/** 脚本正文上限，与人工上传路径的 256KB 相比放宽一倍，仍足以拦住模型跑飞。 */
export const MAX_CANDIDATE_BYTES = 512 * 1024;

/** 候选相对旧脚本的最小长度比例，低于此值判定为疑似截断。 */
export const MIN_LENGTH_RATIO = 0.3;

export interface CandidateGateInput {
  script: string;
  targetType: TargetType | string;
  /** 脚本分类。parsers 走沙箱执行，规则最严；js 跑在真实 WebView 里，规则相应放宽。 */
  category?: string;
  previousScript?: string;
}

export interface CandidateGateResult {
  ok: boolean;
  /** 机器可读的拒绝码，写入事件与作业错误摘要 */
  code?: string;
  /** 面向模型的中文拒绝理由，会原样回灌进下一轮 prompt */
  reasons: string[];
}

export function inspectCandidateScript(input: CandidateGateInput): CandidateGateResult {
  const script = String(input.script || "");
  const trimmed = script.trim();
  if (!trimmed) {
    return { ok: false, code: "candidate_empty", reasons: ["候选脚本为空。"] };
  }

  const byteLength = Buffer.byteLength(script, "utf8");
  if (byteLength > MAX_CANDIDATE_BYTES) {
    return {
      ok: false,
      code: "candidate_too_large",
      reasons: [`候选脚本 ${byteLength} 字节，超过上限 ${MAX_CANDIDATE_BYTES} 字节。`]
    };
  }

  const previousLength = String(input.previousScript || "").trim().length;
  if (previousLength > 0 && trimmed.length < previousLength * MIN_LENGTH_RATIO) {
    return {
      ok: false,
      code: "candidate_truncated",
      reasons: [
        `候选脚本仅 ${trimmed.length} 字符，不足原脚本 ${previousLength} 字符的 ${Math.round(MIN_LENGTH_RATIO * 100)}%，` +
          "疑似被截断。请输出完整脚本，不要省略未修改的部分。"
      ]
    };
  }

  const syntaxError = findSyntaxError(script);
  if (syntaxError) {
    return { ok: false, code: "candidate_syntax_error", reasons: [`候选脚本存在语法错误：${syntaxError}`] };
  }

  const sandboxed = isSandboxedParser(input);
  const applicable = sandboxed ? [...FORBIDDEN_PATTERNS, ...PARSER_ONLY_FORBIDDEN_PATTERNS] : FORBIDDEN_PATTERNS;
  const forbidden = applicable.filter((item) => item.pattern.test(script)).map((item) => item.label);
  if (forbidden.length) {
    return {
      ok: false,
      code: "candidate_forbidden_api",
      reasons: [`候选脚本使用了禁止的能力：${forbidden.join("、")}。请只使用纯 JavaScript 与已注入的工具函数。`]
    };
  }

  // 入口函数契约只适用于走共享执行契约的解析器。js 分类脚本运行在 WebView 里，
  // 形态本来就是 IIFE 或自定义函数（zf_nav.js / auto_sync_extractor.js 都是如此），
  // 对它们要求 8 个入口名之一会把现有脚本全部判为不合格。
  if (sandboxed) {
    const missingEntry = findMissingEntry(script, String(input.targetType || ""));
    if (missingEntry) {
      return { ok: false, code: "candidate_no_entry", reasons: [missingEntry] };
    }
  }

  return { ok: true, reasons: [] };
}

/** 是否是走沙箱共享执行契约的解析器脚本。 */
function isSandboxedParser(input: CandidateGateInput): boolean {
  const category = String(input.category || "").trim();
  if (category) return category === "parsers";
  return String(input.targetType || "") === "parser";
}

/** 只编译不执行：拿到语法错误信息，同时绝不让候选脚本在后端进程里跑起来。 */
function findSyntaxError(script: string): string | null {
  try {
    // eslint-disable-next-line no-new
    new vm.Script(script, { filename: "candidate.js" });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function findMissingEntry(script: string, targetType: string): string | null {
  const declared = SCRIPT_ENTRY_NAMES.filter((name) => entryDeclarationPattern(name).test(script));
  if (!declared.length) {
    return `候选脚本没有声明任何可识别的入口函数，必须至少提供其中之一：${SCRIPT_ENTRY_NAMES.join(" / ")}。`;
  }
  const preferred = PREFERRED_ENTRIES[targetType];
  if (preferred && !preferred.some((name) => declared.includes(name as (typeof SCRIPT_ENTRY_NAMES)[number]))) {
    return `目标类型 ${targetType} 需要下列入口之一：${preferred.join(" / ")}，当前脚本只声明了 ${declared.join(" / ")}。`;
  }
  return null;
}

/**
 * 匹配 `function x(`、`var/let/const x =`、`x = function`、`window.x =` 等常见声明形态。
 *
 * 用 String.raw 写正则片段：普通模板字面量会先把 \s 之类的转义解释掉一层，
 * 很容易写出「看着是 \s、实际是字面 s」的坏正则。
 */
function entryDeclarationPattern(name: string): RegExp {
  const alternatives = [
    String.raw`function\s+${name}\s*\(`,
    String.raw`(?:var|let|const)\s+${name}\s*=`,
    String.raw`(?:^|[^\w.])${name}\s*=\s*(?:async\s*)?(?:function|\()`,
    String.raw`(?:window|globalThis)\.${name}\s*=`
  ];
  return new RegExp(`(?:${alternatives.join("|")})`, "m");
}
