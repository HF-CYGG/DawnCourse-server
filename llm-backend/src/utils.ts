import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { ensureSigningKeyPair } from "./runtimeConfig.js";

export function nowIso(): string {
  return new Date().toISOString();
}

export function id(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

export function sha256(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function signContent(content: string): string {
  const key = ensureSigningKeyPair().privateKey;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(content);
  signer.end();
  return signer.sign(key, "base64");
}

export function safeSegment(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) return null;
  return /^[a-zA-Z0-9_.-]+$/.test(trimmed) ? trimmed : null;
}

export function hostFromUrl(value?: string | null): string {
  if (!value) return "";
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return value.replace(/^https?:\/\//, "").split("/")[0].toLowerCase();
  }
}

export function normalizeSystemType(value?: string | null): string {
  const raw = (value || "").toLowerCase();
  if (raw.includes("qiang") || raw.includes("强智") || raw.includes("jsxsd")) return "QIANGZHI";
  if (raw.includes("kingo") || raw.includes("青果")) return "KINGOSOFT";
  if (raw.includes("qidi") || raw.includes("启迪")) return "QIDI";
  if (raw.includes("shuwei") || raw.includes("树维") || raw.includes("eams")) return "SHUWEI";
  if (raw.includes("urp") || raw.includes("清元")) return "URP";
  if (raw.includes("wisedu") || raw.includes("金智")) return "WISEDU";
  if (raw.includes("zf") || raw.includes("zheng") || raw.includes("正方") || raw.includes("jwglxt")) return "ZF";
  return "UNKNOWN";
}

/**
 * 借鉴 campus-edu-mcp 教务厂商路径+脚本指纹表：
 * 主机名并不可靠，通过 URL 路径特征与页面脚本标记自动识别教务系统类型。
 */
export function detectSystemTypeFromFingerprint(input: {
  sourceUrl?: string;
  pathPattern?: string;
  content?: string;
}): { systemType: string; evidence: string } {
  const urlText = `${input.sourceUrl || ""} ${input.pathPattern || ""}`.toLowerCase();
  const bodySnippet = String(input.content || "").slice(0, 6000).toLowerCase();
  const combined = `${urlText} ${bodySnippet}`;

  if (/\/jsxsd\/|logintoxk|verifycode\.servlet|id=["']timetable["']/.test(combined)) {
    return { systemType: "QIANGZHI", evidence: "fingerprint:qiangzhi(/jsxsd/)" };
  }
  if (/\/jwglxt\/|gnmkdm=n|xskbcx_cxxskbcxindex|index_initmenu/.test(combined)) {
    return { systemType: "ZF", evidence: "fingerprint:zf(/jwglxt/)" };
  }
  if (/\/eams5-student\/|\/eams\/|eams-ui|homeext\.action/.test(combined)) {
    return { systemType: "SHUWEI", evidence: "fingerprint:shuwei(/eams/)" };
  }
  if (/\/jwweb\/|setkingoencrypt|cas\/logon\.action/.test(combined)) {
    return { systemType: "KINGOSOFT", evidence: "fingerprint:kingosoft(/jwweb/)" };
  }
  if (/j_spring_security_check|loginaction\.do|\/student\/courseSelect/i.test(combined)) {
    return { systemType: "URP", evidence: "fingerprint:urp(loginAction/j_spring)" };
  }
  if (/\/authserver\/login|pwddefaultencryptsalt|wisedu/.test(combined)) {
    return { systemType: "WISEDU", evidence: "fingerprint:wisedu(/authserver/)" };
  }
  return { systemType: "UNKNOWN", evidence: "" };
}

export function parserForSystem(systemType: string): string {
  switch (normalizeSystemType(systemType)) {
    case "QIANGZHI":
      return "qiangzhi.js";
    case "KINGOSOFT":
      return "kingosoft.js";
    case "ZF":
      return "zhengfang.js";
    case "SHUWEI":
      return "shuwei.js";
    case "URP":
      return "urp.js";
    case "WISEDU":
      return "wisedu.js";
    default:
      return "zhengfang.js";
  }
}

export function scriptId(category: string, name: string): string {
  return `${category}.${name.replace(/\.js$/i, "")}`;
}

export function scriptPath(category: string, name: string): string {
  const safeCategory = safeSegment(category);
  const safeName = safeSegment(name);
  if (!safeCategory || !safeName) throw new Error("invalid script path");
  return path.join(config.scriptOutputDir, safeCategory === "parsers" ? safeName : safeName);
}

export function readFileIfExists(file: string): string | null {
  try {
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

export function safeJsonParse<T>(value: unknown, fallback: T): T {
  if (value == null || value === "") return fallback;
  if (typeof value === "object") return value as T;
  try {
    return JSON.parse(String(value)) as T;
  } catch {
    return fallback;
  }
}

export function limitString(value: unknown, max = 1000): string {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}...` : text;
}
