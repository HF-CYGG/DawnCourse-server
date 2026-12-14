/**
 * 文件说明：App APK 分发与版本灰度治理核心服务。
 * 职责：
 * 1. 管理 Stable / Beta 双通道版本、百分比灰度、精准强更（minSupportedVersionCode）与一键撤回；
 * 2. 支持多镜像源（CNB / GitCode / GitHub）优先级热切、分 ABI 安装包映射与线上直链探测；
 * 3. 在稳定版发布或线路热切时原子刷新持久卷静态 version.json，保障 1.0.6.x 老客户端与无后端灾难兜底。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config } from "./config.js";
import { query, withTx } from "./db.js";
import { publishAdminEvent } from "./eventBus.js";
import { log } from "./log.js";
import { id } from "./utils.js";

/** 与 1.0.6.x 老客户端 Gson 枚举严格一致的更新类型集合（禁止新增未知枚举值）。 */
export const COMPATIBLE_UPDATE_TYPES = new Set([
  "standard",
  "bugfix",
  "security",
  "feature",
  "major"
] as const);

export type AppUpdateType = "standard" | "bugfix" | "security" | "feature" | "major";
export type AppReleaseChannel = "stable" | "beta";
export type AppReleaseStatus = "draft" | "canary" | "active" | "paused" | "archived";

export interface AppMirrorEntry {
  label: string;
  url: string;
  provider: string;
  priority: number;
  enabled: boolean;
}

export interface AppAbiPackageEntry {
  sha256: string;
  fileSize: number;
  mirrors: AppMirrorEntry[];
}

export interface AppReleaseRecord {
  releaseId: string;
  versionCode: number;
  versionName: string;
  channel: AppReleaseChannel;
  updateType: AppUpdateType;
  title: string;
  updateContent: string;
  releaseDate: string;
  forceUpdate: boolean;
  minSupportedVersionCode: number;
  status: AppReleaseStatus;
  rolloutPercent: number;
  downloadPageUrl: string;
  universalSha256: string;
  universalFileSize: number;
  mirrors: AppMirrorEntry[];
  abiPackages: Record<string, AppAbiPackageEntry>;
  createdBy: string;
  publishedAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface AppReleaseUpsertInput {
  releaseId?: string;
  versionCode: number;
  versionName: string;
  channel?: string;
  updateType?: string;
  title?: string;
  updateContent?: string;
  releaseDate?: string;
  forceUpdate?: boolean;
  minSupportedVersionCode?: number;
  status?: string;
  rolloutPercent?: number;
  downloadPageUrl?: string;
  universalSha256?: string;
  sha256?: string;
  universalFileSize?: number;
  fileSize?: number;
  downloadUrl?: string;
  mirrors?: unknown[];
  abiPackages?: Record<string, unknown>;
}

export interface ClientUpdatePayload {
  versionCode: number;
  versionName: string;
  title: string;
  type: AppUpdateType;
  updateContent: string;
  downloadUrl: string;
  date: string;
  sha256: string;
  forceUpdate: boolean;
  fileSize: number;
  minSupportedVersionCode: number;
  downloadPageUrl: string;
  channel: AppReleaseChannel;
  mirrors: Array<{ label: string; url: string; provider: string; priority: number }>;
  abiPackages: Record<
    string,
    {
      sha256: string;
      fileSize: number;
      mirrors: Array<{ label: string; url: string; provider: string; priority: number }>;
    }
  >;
}

export interface MirrorProbeResult {
  label: string;
  provider: string;
  url: string;
  ok: boolean;
  statusCode: number;
  latencyMs: number;
  contentLength: number;
  acceptRanges: boolean;
  zipHeaderOk: boolean;
  error: string;
}

const VALID_SHA256_RE = /^[0-9a-f]{64}$/i;
const ALLOWED_CHANNELS = new Set<AppReleaseChannel>(["stable", "beta"]);
const ALLOWED_STATUSES = new Set<AppReleaseStatus>(["draft", "canary", "active", "paused", "archived"]);
const ALLOWED_ABIS = new Set(["arm64-v8a", "armeabi-v7a", "x86_64", "x86", "universal"]);

/** 判断链接是否为合法 HTTPS 公网地址（禁止 userInfo 与非 HTTPS 协议）。 */
export function isValidHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    if (parsed.protocol !== "https:") return false;
    if (!parsed.hostname || parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

/** 拦截环回与私网主机名，防止在线探测接口被滥用为 SSRF 跳板。 */
export function isSafePublicProbeHost(rawUrl: string): boolean {
  if (!isValidHttpsUrl(rawUrl)) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (
      host === "localhost" ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host === "::1" ||
      host.startsWith("127.") ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe80:")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** 规范化 SHA-256 文本为 64 位小写十六进制；不合法则返回空字符串。 */
export function normalizeSha256(value: unknown): string {
  const trimmed = String(value || "").trim().toLowerCase();
  return VALID_SHA256_RE.test(trimmed) ? trimmed : "";
}

/** 根据主机名自动识别托管提供商标识。 */
export function inferMirrorProvider(url: string, explicit?: string): string {
  const raw = String(explicit || "").trim().toLowerCase();
  if (raw) return raw;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.includes("cnb.cool") || host.includes("cnb.build")) return "cnb";
    if (host.includes("gitcode.com") || host.includes("gitcode.net")) return "gitcode";
    if (host.includes("github.com") || host.includes("githubusercontent.com")) return "github";
    if (host.includes("gitee.com")) return "gitee";
    if (host.includes("r2.dev") || host.includes("cloudflare")) return "r2";
    return "custom";
  } catch {
    return "custom";
  }
}

/** 根据提供商生成可读默认标签。 */
export function defaultMirrorLabel(provider: string): string {
  switch (provider) {
    case "cnb":
      return "CNB 国内高速";
    case "gitcode":
      return "GitCode 国内备用";
    case "github":
      return "GitHub Releases";
    case "gitee":
      return "Gitee 备用";
    case "r2":
      return "Cloudflare R2";
    default:
      return "自定义镜像";
  }
}

/** 规范化并校验镜像列表，自动去重、按 priority 升序排列。 */
export function normalizeMirrors(rawMirrors: unknown, fallbackDownloadUrl?: string): AppMirrorEntry[] {
  const list: AppMirrorEntry[] = [];
  const seenUrls = new Set<string>();
  const sourceItems = Array.isArray(rawMirrors) ? rawMirrors : [];

  for (let idx = 0; idx < sourceItems.length; idx += 1) {
    const item = sourceItems[idx];
    const url = typeof item === "string" ? item.trim() : String((item as Record<string, unknown>)?.url || "").trim();
    if (!isValidHttpsUrl(url) || seenUrls.has(url)) continue;
    seenUrls.add(url);
    const obj = typeof item === "object" && item ? (item as Record<string, unknown>) : {};
    const provider = inferMirrorProvider(url, obj.provider as string | undefined);
    const label = String(obj.label || "").trim() || defaultMirrorLabel(provider);
    const priorityNum = Number(obj.priority);
    const priority = Number.isFinite(priorityNum) ? Math.max(0, Math.min(999, Math.round(priorityNum))) : (idx + 1) * 10;
    const enabled = obj.enabled === undefined ? true : Boolean(obj.enabled);
    list.push({ label, url, provider, priority, enabled });
  }

  const fallbackUrl = String(fallbackDownloadUrl || "").trim();
  if (fallbackUrl && isValidHttpsUrl(fallbackUrl) && !seenUrls.has(fallbackUrl)) {
    const provider = inferMirrorProvider(fallbackUrl);
    list.unshift({
      label: defaultMirrorLabel(provider),
      url: fallbackUrl,
      provider,
      priority: 10,
      enabled: true
    });
  }

  return list
    .sort((a, b) => a.priority - b.priority)
    .map((item, index) => ({
      ...item,
      priority: (index + 1) * 10
    }));
}

/** 规范化分 ABI 安装包配置。 */
export function normalizeAbiPackages(raw: unknown): Record<string, AppAbiPackageEntry> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, AppAbiPackageEntry> = {};
  for (const [abiKey, value] of Object.entries(raw as Record<string, unknown>)) {
    const abi = String(abiKey || "").trim();
    if (!ALLOWED_ABIS.has(abi) || !value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    const sha = normalizeSha256(entry.sha256);
    const mirrors = normalizeMirrors(entry.mirrors, entry.downloadUrl as string | undefined);
    if (!sha || !mirrors.length) continue;
    const fileSize = Math.max(0, Math.round(Number(entry.fileSize || 0) || 0));
    result[abi] = { sha256: sha, fileSize, mirrors };
  }
  return result;
}

/** 根据设备标识或数值桶计算稳定灰度分桶（0..99）。 */
export function resolveDeviceBucket(input: { bucket?: unknown; deviceId?: unknown }): number {
  if (input.bucket !== undefined && input.bucket !== null && String(input.bucket).trim() !== "") {
    const parsed = Number(input.bucket);
    if (Number.isFinite(parsed)) {
      return ((Math.floor(parsed) % 100) + 100) % 100;
    }
  }
  const seed = String(input.deviceId || "").trim();
  if (!seed) return 0;
  const digest = crypto.createHash("sha256").update(seed).digest();
  return digest.readUInt32BE(0) % 100;
}

/**
 * 根据请求参数从候选版本列表中选择应该下发的版本：
 * - 仅考虑 active 与 canary（paused / draft / archived 永不下发）；
 * - 按 versionCode 降序检查：active 直接命中；canary 仅当 bucket < rolloutPercent 命中；
 * - 这样灰度未命中的用户会自然回落到最新稳定 active 版本。
 */
export function selectReleaseForClient(
  releases: AppReleaseRecord[],
  options: { channel: AppReleaseChannel; bucket: number }
): AppReleaseRecord | null {
  const candidates = releases
    .filter((item) => item.channel === options.channel && (item.status === "active" || item.status === "canary"))
    .filter((item) => item.mirrors.some((mirror) => mirror.enabled && isValidHttpsUrl(mirror.url)) && Boolean(item.universalSha256))
    .sort((a, b) => b.versionCode - a.versionCode);

  for (const item of candidates) {
    if (item.status === "active") return item;
    if (item.status === "canary" && options.bucket < item.rolloutPercent) return item;
  }
  return null;
}

/**
 * 构建向后兼容客户端更新载荷（兼容 1.0.6.x 老客户端与新版多源/ABI 客户端）。
 */
export function buildClientUpdatePayload(
  release: AppReleaseRecord,
  options: { currentVersionCode?: number } = {}
): ClientUpdatePayload {
  const enabledUniversalMirrors = release.mirrors
    .filter((item) => item.enabled && isValidHttpsUrl(item.url))
    .sort((a, b) => a.priority - b.priority);
  const effectiveMirrors = enabledUniversalMirrors.length
    ? enabledUniversalMirrors
    : release.mirrors.filter((item) => isValidHttpsUrl(item.url)).sort((a, b) => a.priority - b.priority);

  const primaryUrl = effectiveMirrors[0]?.url || "";
  const currentVersionCode = Math.max(0, Number(options.currentVersionCode || 0) || 0);
  const effectiveForceUpdate =
    Boolean(release.forceUpdate) ||
    (currentVersionCode > 0 && release.minSupportedVersionCode > 0 && currentVersionCode < release.minSupportedVersionCode);

  const abiPackages: ClientUpdatePayload["abiPackages"] = {};
  for (const [abi, entry] of Object.entries(release.abiPackages || {})) {
    const enabledAbiMirrors = entry.mirrors
      .filter((item) => item.enabled && isValidHttpsUrl(item.url))
      .sort((a, b) => a.priority - b.priority);
    if (!enabledAbiMirrors.length || !entry.sha256) continue;
    abiPackages[abi] = {
      sha256: entry.sha256.toUpperCase(),
      fileSize: entry.fileSize,
      mirrors: enabledAbiMirrors.map((mirror) => ({
        label: mirror.label,
        url: mirror.url,
        provider: mirror.provider,
        priority: mirror.priority
      }))
    };
  }

  return {
    versionCode: release.versionCode,
    versionName: release.versionName,
    title: release.title || `发现新版本 ${release.versionName}`,
    type: COMPATIBLE_UPDATE_TYPES.has(release.updateType) ? release.updateType : "standard",
    updateContent: release.updateContent || "",
    downloadUrl: primaryUrl,
    date: release.releaseDate || new Date().toISOString().slice(0, 10),
    sha256: release.universalSha256.toUpperCase(),
    forceUpdate: effectiveForceUpdate,
    fileSize: release.universalFileSize,
    minSupportedVersionCode: release.minSupportedVersionCode,
    downloadPageUrl: isValidHttpsUrl(release.downloadPageUrl) ? release.downloadPageUrl : config.appDownloadPageUrl,
    channel: release.channel,
    mirrors: effectiveMirrors.map((mirror) => ({
      label: mirror.label,
      url: mirror.url,
      provider: mirror.provider,
      priority: mirror.priority
    })),
    abiPackages
  };
}

function rowToAppRelease(row: Record<string, unknown>): AppReleaseRecord {
  const channel = ALLOWED_CHANNELS.has(String(row.channel) as AppReleaseChannel)
    ? (String(row.channel) as AppReleaseChannel)
    : "stable";
  const updateType = COMPATIBLE_UPDATE_TYPES.has(String(row.update_type) as AppUpdateType)
    ? (String(row.update_type) as AppUpdateType)
    : "standard";
  const status = ALLOWED_STATUSES.has(String(row.status) as AppReleaseStatus)
    ? (String(row.status) as AppReleaseStatus)
    : "draft";
  const rawMirrors = typeof row.mirrors_json === "string" ? safeJsonParse(row.mirrors_json, []) : row.mirrors_json;
  const rawAbi = typeof row.abi_packages_json === "string" ? safeJsonParse(row.abi_packages_json, {}) : row.abi_packages_json;

  return {
    releaseId: String(row.release_id),
    versionCode: Number(row.version_code),
    versionName: String(row.version_name || ""),
    channel,
    updateType,
    title: String(row.title || ""),
    updateContent: String(row.update_content || ""),
    releaseDate: String(row.release_date || ""),
    forceUpdate: Boolean(row.force_update),
    minSupportedVersionCode: Number(row.min_supported_version_code || 0),
    status,
    rolloutPercent: Number(row.rollout_percent ?? 100),
    downloadPageUrl: String(row.download_page_url || config.appDownloadPageUrl),
    universalSha256: normalizeSha256(row.universal_sha256),
    universalFileSize: Number(row.universal_file_size || 0),
    mirrors: normalizeMirrors(rawMirrors),
    abiPackages: normalizeAbiPackages(rawAbi),
    createdBy: String(row.created_by || "system"),
    publishedAt: row.published_at ? new Date(String(row.published_at)).getTime() : 0,
    createdAt: row.created_at ? new Date(String(row.created_at)).getTime() : 0,
    updatedAt: row.updated_at ? new Date(String(row.updated_at)).getTime() : 0
  };
}

function safeJsonParse<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** 原子刷新持久卷中的静态 version.json，保证 Nginx 与老客户端零停机拿到最新稳定版与主线路。 */
export function writeStaticVersionJson(payload: ClientUpdatePayload, outputPath = config.appVersionJsonOutputPath): boolean {
  try {
    const dir = path.dirname(outputPath);
    fs.mkdirSync(dir, { recursive: true });
    const tempPath = `${outputPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.renameSync(tempPath, outputPath);
    return true;
  } catch (error) {
    log.warn("failed to sync static app version.json", {
      outputPath,
      error: error instanceof Error ? error.message : String(error)
    });
    return false;
  }
}

/** 查询全部 App 版本记录（按 versionCode 降序）。 */
export async function listAppReleases(channelFilter?: string): Promise<AppReleaseRecord[]> {
  const normalizedChannel = ALLOWED_CHANNELS.has(String(channelFilter) as AppReleaseChannel)
    ? String(channelFilter)
    : "";
  const result = normalizedChannel
    ? await query("SELECT * FROM app_releases WHERE channel = $1 ORDER BY version_code DESC, updated_at DESC", [
        normalizedChannel
      ])
    : await query("SELECT * FROM app_releases ORDER BY version_code DESC, updated_at DESC");
  return result.rows.map((row) => rowToAppRelease(row));
}

/** 根据当前数据库稳定版状态重新同步静态兜底 version.json。 */
export async function syncActiveStableToStaticFile(): Promise<ClientUpdatePayload | null> {
  const stableList = await listAppReleases("stable");
  const activeStable = stableList.find((item) => item.status === "active");
  if (!activeStable) return null;
  const payload = buildClientUpdatePayload(activeStable);
  if (!payload.downloadUrl || !payload.sha256) return null;
  writeStaticVersionJson(payload);
  return payload;
}

/**
 * 服务启动时若 app_releases 表为空，从现有静态 version.json 自动导入首条稳定版记录，
 * 确保升级后运维后台立即可见并管理现网版本。
 */
export async function seedInitialAppReleaseFromStatic(): Promise<void> {
  const countRes = await query<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM app_releases");
  if (Number(countRes.rows[0]?.cnt || 0) > 0) {
    await syncActiveStableToStaticFile();
    return;
  }

  const candidatePaths = [config.appVersionJsonOutputPath, config.appVersionJsonSeedPath];
  for (const filePath of candidatePaths) {
    if (!filePath || !fs.existsSync(filePath)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
      const versionCode = Number(raw.versionCode || 0);
      const versionName = String(raw.versionName || "").trim();
      const sha256 = normalizeSha256(raw.sha256);
      const mirrors = normalizeMirrors(raw.mirrors, String(raw.downloadUrl || ""));
      if (!versionCode || !versionName || !sha256 || !mirrors.length) continue;

      const updateType = COMPATIBLE_UPDATE_TYPES.has(String(raw.type) as AppUpdateType)
        ? (String(raw.type) as AppUpdateType)
        : "standard";
      const releaseId = id("apprel");
      await query(
        `INSERT INTO app_releases (
          release_id, version_code, version_name, channel, update_type, title, update_content,
          release_date, force_update, min_supported_version_code, status, rollout_percent,
          download_page_url, universal_sha256, universal_file_size, mirrors_json, abi_packages_json,
          created_by, published_at, created_at, updated_at
        ) VALUES (
          $1, $2, $3, 'stable', $4, $5, $6,
          $7, $8, $9, 'active', 100,
          $10, $11, $12, $13::jsonb, $14::jsonb,
          'bootstrap-seed', now(), now(), now()
        ) ON CONFLICT (channel, version_code) DO NOTHING`,
        [
          releaseId,
          versionCode,
          versionName,
          updateType,
          String(raw.title || ""),
          String(raw.updateContent || ""),
          String(raw.date || new Date().toISOString().slice(0, 10)),
          Boolean(raw.forceUpdate),
          Math.max(0, Number(raw.minSupportedVersionCode || 0) || 0),
          isValidHttpsUrl(String(raw.downloadPageUrl || "")) ? String(raw.downloadPageUrl) : config.appDownloadPageUrl,
          sha256,
          Math.max(0, Number(raw.fileSize || 0) || 0),
          JSON.stringify(mirrors),
          JSON.stringify(normalizeAbiPackages(raw.abiPackages))
        ]
      );
      await syncActiveStableToStaticFile();
      log.info("seeded initial app release from static version.json", { filePath, versionCode, versionName });
      return;
    } catch (error) {
      log.warn("failed to seed initial app release", {
        filePath,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
}

/** 校验并新增/更新一条 App 版本记录。 */
export async function upsertAppRelease(
  input: AppReleaseUpsertInput,
  actor: string
): Promise<AppReleaseRecord> {
  const versionCode = Math.floor(Number(input.versionCode || 0));
  if (!Number.isFinite(versionCode) || versionCode <= 0) {
    throw new Error("versionCode 必须为正整数");
  }
  const versionName = String(input.versionName || "").trim();
  if (!versionName) {
    throw new Error("versionName 不能为空");
  }
  const channel: AppReleaseChannel = ALLOWED_CHANNELS.has(String(input.channel || "stable") as AppReleaseChannel)
    ? (String(input.channel || "stable") as AppReleaseChannel)
    : "stable";
  const rawType = String(input.updateType || "standard").trim();
  if (!COMPATIBLE_UPDATE_TYPES.has(rawType as AppUpdateType)) {
    throw new Error("updateType 必须为老客户端兼容值：standard / bugfix / security / feature / major");
  }
  const updateType = rawType as AppUpdateType;
  const universalSha256 = normalizeSha256(input.universalSha256 ?? input.sha256);
  if (!universalSha256) {
    throw new Error("必须提供有效的 64 位十六进制 SHA-256 校验值");
  }
  const mirrors = normalizeMirrors(input.mirrors, input.downloadUrl);
  if (!mirrors.length) {
    throw new Error("至少需要一条有效的 HTTPS 下载镜像链接");
  }
  const abiPackages = normalizeAbiPackages(input.abiPackages);
  const universalFileSize = Math.max(0, Math.round(Number(input.universalFileSize ?? input.fileSize ?? 0) || 0));
  const minSupportedVersionCode = Math.max(0, Math.floor(Number(input.minSupportedVersionCode || 0) || 0));
  const rolloutPercent = Math.max(0, Math.min(100, Math.round(Number(input.rolloutPercent ?? 100) || 100)));
  const status: AppReleaseStatus = ALLOWED_STATUSES.has(String(input.status || "draft") as AppReleaseStatus)
    ? (String(input.status || "draft") as AppReleaseStatus)
    : "draft";
  const downloadPageUrl = isValidHttpsUrl(String(input.downloadPageUrl || ""))
    ? String(input.downloadPageUrl).trim()
    : config.appDownloadPageUrl;
  const releaseDate = String(input.releaseDate || "").trim() || new Date().toISOString().slice(0, 10);
  const title = String(input.title || "").trim() || `Dawn Course ${versionName}`;
  const updateContent = String(input.updateContent || "");
  const forceUpdate = Boolean(input.forceUpdate);

  const saved = await withTx(async (client) => {
    // 优先按 releaseId 定位，否则按 (channel, version_code) 幂等更新
    let existingId = String(input.releaseId || "").trim();
    if (!existingId) {
      const lookup = await client.query<{ release_id: string }>(
        "SELECT release_id FROM app_releases WHERE channel = $1 AND version_code = $2 LIMIT 1",
        [channel, versionCode]
      );
      existingId = lookup.rows[0]?.release_id || "";
    }

    if (status === "active") {
      await client.query(
        "UPDATE app_releases SET status = 'archived', updated_at = now() WHERE channel = $1 AND status = 'active' AND release_id <> $2",
        [channel, existingId || ""]
      );
    }

    if (existingId) {
      const updated = await client.query(
        `UPDATE app_releases
         SET version_code = $2,
             version_name = $3,
             channel = $4,
             update_type = $5,
             title = $6,
             update_content = $7,
             release_date = $8,
             force_update = $9,
             min_supported_version_code = $10,
             status = $11,
             rollout_percent = $12,
             download_page_url = $13,
             universal_sha256 = $14,
             universal_file_size = $15,
             mirrors_json = $16::jsonb,
             abi_packages_json = $17::jsonb,
             published_at = CASE WHEN $11 IN ('active', 'canary') THEN COALESCE(published_at, now()) ELSE published_at END,
             updated_at = now()
         WHERE release_id = $1
         RETURNING *`,
        [
          existingId,
          versionCode,
          versionName,
          channel,
          updateType,
          title,
          updateContent,
          releaseDate,
          forceUpdate,
          minSupportedVersionCode,
          status,
          rolloutPercent,
          downloadPageUrl,
          universalSha256,
          universalFileSize,
          JSON.stringify(mirrors),
          JSON.stringify(abiPackages)
        ]
      );
      if (updated.rows[0]) return rowToAppRelease(updated.rows[0]);
    }

    const newId = id("apprel");
    const inserted = await client.query(
      `INSERT INTO app_releases (
        release_id, version_code, version_name, channel, update_type, title, update_content,
        release_date, force_update, min_supported_version_code, status, rollout_percent,
        download_page_url, universal_sha256, universal_file_size, mirrors_json, abi_packages_json,
        created_by, published_at, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11, $12,
        $13, $14, $15, $16::jsonb, $17::jsonb,
        $18, CASE WHEN $11 IN ('active', 'canary') THEN now() ELSE NULL END, now(), now()
      ) RETURNING *`,
      [
        newId,
        versionCode,
        versionName,
        channel,
        updateType,
        title,
        updateContent,
        releaseDate,
        forceUpdate,
        minSupportedVersionCode,
        status,
        rolloutPercent,
        downloadPageUrl,
        universalSha256,
        universalFileSize,
        JSON.stringify(mirrors),
        JSON.stringify(abiPackages),
        actor
      ]
    );
    return rowToAppRelease(inserted.rows[0]);
  });

  if (saved.channel === "stable") {
    await syncActiveStableToStaticFile();
  }
  publishAdminEvent("app_release.updated", {
    action: "upsert",
    releaseId: saved.releaseId,
    versionName: saved.versionName,
    status: saved.status,
    actor
  });
  return saved;
}

/** 发布某版本为灰度（canary）或全量正式（active）。 */
export async function publishAppRelease(
  releaseId: string,
  options: { stage: "canary" | "active"; rolloutPercent?: number },
  actor: string
): Promise<AppReleaseRecord> {
  const stage = options.stage === "canary" ? "canary" : "active";
  const rolloutPercent =
    stage === "active" ? 100 : Math.max(1, Math.min(100, Math.round(Number(options.rolloutPercent ?? 20) || 20)));

  const updated = await withTx(async (client) => {
    const existingRes = await client.query("SELECT * FROM app_releases WHERE release_id = $1 FOR UPDATE", [releaseId]);
    if (!existingRes.rows[0]) throw new Error("未找到指定 App 版本");
    const current = rowToAppRelease(existingRes.rows[0]);
    if (!current.mirrors.some((item) => item.enabled && isValidHttpsUrl(item.url))) {
      throw new Error("该版本没有已启用的 HTTPS 下载镜像，禁止发布");
    }
    if (!current.universalSha256) {
      throw new Error("该版本缺少有效的 SHA-256 校验值，禁止发布");
    }

    if (stage === "active") {
      await client.query(
        "UPDATE app_releases SET status = 'archived', updated_at = now() WHERE channel = $1 AND status = 'active' AND release_id <> $2",
        [current.channel, releaseId]
      );
    }

    const res = await client.query(
      `UPDATE app_releases
       SET status = $2,
           rollout_percent = $3,
           published_at = COALESCE(published_at, now()),
           updated_at = now()
       WHERE release_id = $1
       RETURNING *`,
      [releaseId, stage, rolloutPercent]
    );
    return rowToAppRelease(res.rows[0]);
  });

  if (updated.channel === "stable") {
    await syncActiveStableToStaticFile();
  }
  publishAdminEvent("app_release.updated", {
    action: "publish",
    releaseId: updated.releaseId,
    versionName: updated.versionName,
    status: updated.status,
    rolloutPercent: updated.rolloutPercent,
    actor
  });
  return updated;
}

/** 一键暂停/紧急撤回版本；若撤回的是当前 active 稳定版，可选自动回退至上一归档稳定版。 */
export async function pauseAppRelease(
  releaseId: string,
  options: { rollbackPrevious?: boolean } = {},
  actor: string
): Promise<{ paused: AppReleaseRecord; restored: AppReleaseRecord | null }> {
  const result = await withTx(async (client) => {
    const existingRes = await client.query("SELECT * FROM app_releases WHERE release_id = $1 FOR UPDATE", [releaseId]);
    if (!existingRes.rows[0]) throw new Error("未找到指定 App 版本");
    const current = rowToAppRelease(existingRes.rows[0]);

    const pausedRes = await client.query(
      "UPDATE app_releases SET status = 'paused', updated_at = now() WHERE release_id = $1 RETURNING *",
      [releaseId]
    );
    const paused = rowToAppRelease(pausedRes.rows[0]);

    let restored: AppReleaseRecord | null = null;
    if (options.rollbackPrevious !== false && current.status === "active") {
      const prevRes = await client.query(
        `SELECT * FROM app_releases
         WHERE channel = $1 AND release_id <> $2 AND status = 'archived'
         ORDER BY version_code DESC
         LIMIT 1`,
        [current.channel, releaseId]
      );
      if (prevRes.rows[0]) {
        const reactivated = await client.query(
          "UPDATE app_releases SET status = 'active', rollout_percent = 100, updated_at = now() WHERE release_id = $1 RETURNING *",
          [prevRes.rows[0].release_id]
        );
        restored = rowToAppRelease(reactivated.rows[0]);
      }
    }
    return { paused, restored };
  });

  if (result.paused.channel === "stable") {
    await syncActiveStableToStaticFile();
  }
  publishAdminEvent("app_release.updated", {
    action: "pause",
    releaseId: result.paused.releaseId,
    restoredReleaseId: result.restored?.releaseId || "",
    actor
  });
  return result;
}

/**
 * 一键线路热切：实时调整某版本的镜像启用状态与优先级顺序（同时按 provider 同步更新各 ABI 分包镜像顺序）。
 */
export async function updateAppReleaseMirrors(
  releaseId: string,
  rawMirrors: unknown[],
  actor: string
): Promise<AppReleaseRecord> {
  const normalized = normalizeMirrors(rawMirrors);
  if (!normalized.some((item) => item.enabled)) {
    throw new Error("至少需要保留一条已启用的 HTTPS 镜像线路");
  }

  const updated = await withTx(async (client) => {
    const existingRes = await client.query("SELECT * FROM app_releases WHERE release_id = $1 FOR UPDATE", [releaseId]);
    if (!existingRes.rows[0]) throw new Error("未找到指定 App 版本");
    const current = rowToAppRelease(existingRes.rows[0]);

    // 将通用包的 provider 顺序与启用开关同步映射到各个 ABI 分包，做到运维台一键热切全架构生效。
    const providerOrder = new Map<string, { priority: number; enabled: boolean }>();
    normalized.forEach((mirror) => {
      if (!providerOrder.has(mirror.provider)) {
        providerOrder.set(mirror.provider, { priority: mirror.priority, enabled: mirror.enabled });
      }
    });

    const syncedAbiPackages: Record<string, AppAbiPackageEntry> = {};
    for (const [abi, pkg] of Object.entries(current.abiPackages)) {
      const updatedMirrors = pkg.mirrors
        .map((mirror) => {
          const override = providerOrder.get(mirror.provider);
          return override
            ? { ...mirror, priority: override.priority, enabled: override.enabled }
            : mirror;
        })
        .sort((a, b) => a.priority - b.priority)
        .map((mirror, idx) => ({ ...mirror, priority: (idx + 1) * 10 }));
      syncedAbiPackages[abi] = {
        ...pkg,
        mirrors: updatedMirrors
      };
    }

    const res = await client.query(
      `UPDATE app_releases
       SET mirrors_json = $2::jsonb,
           abi_packages_json = $3::jsonb,
           updated_at = now()
       WHERE release_id = $1
       RETURNING *`,
      [releaseId, JSON.stringify(normalized), JSON.stringify(syncedAbiPackages)]
    );
    return rowToAppRelease(res.rows[0]);
  });

  if (updated.channel === "stable" && updated.status === "active") {
    await syncActiveStableToStaticFile();
  }
  publishAdminEvent("app_release.updated", {
    action: "mirrors_reorder",
    releaseId: updated.releaseId,
    primaryUrl: updated.mirrors.find((item) => item.enabled)?.url || "",
    actor
  });
  return updated;
}

/**
 * 探测某条下载镜像直链健康度：
 * 发送带 Range: bytes=0-3 的 GET 请求，仅拉取前 4 个字节即可验证：
 * 1. 是否为 200/206；
 * 2. 是否支持 Range 断点续传；
 * 3. 首 4 字节是否为 ZIP/APK 文件头（PK\x03\x04），可立即识破 Gitee 登录 HTML 拦截页！
 */
export async function probeMirrorEndpoint(mirror: AppMirrorEntry, timeoutMs = 8000): Promise<MirrorProbeResult> {
  const startedAt = Date.now();
  if (!isSafePublicProbeHost(mirror.url)) {
    return {
      label: mirror.label,
      provider: mirror.provider,
      url: mirror.url,
      ok: false,
      statusCode: 0,
      latencyMs: 0,
      contentLength: 0,
      acceptRanges: false,
      zipHeaderOk: false,
      error: "拒绝探测非公网 HTTPS 地址"
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(mirror.url, {
      method: "GET",
      headers: {
        Range: "bytes=0-3",
        "User-Agent": "DawnCourse-MirrorProbe/2.0"
      },
      redirect: "follow",
      signal: controller.signal
    });
    const statusCode = response.status;
    const acceptRanges =
      statusCode === 206 || String(response.headers.get("accept-ranges") || "").toLowerCase().includes("bytes");
    const contentRange = String(response.headers.get("content-range") || "");
    const rangeTotalMatch = contentRange.match(/\/(\d+)$/);
    const contentLength = rangeTotalMatch
      ? Number(rangeTotalMatch[1])
      : Number(response.headers.get("content-length") || 0) || 0;

    // 仅读取前 4 字节验证 ZIP 文件头，立即取消剩余流避免消耗服务器带宽
    let headerBytes = Buffer.alloc(0);
    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (headerBytes.length < 4) {
          const { value, done } = await reader.read();
          if (done || !value) break;
          headerBytes = Buffer.concat([headerBytes, Buffer.from(value)]);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    }
    const zipHeaderOk =
      headerBytes.length >= 4 &&
      headerBytes[0] === 0x50 &&
      headerBytes[1] === 0x4b &&
      ((headerBytes[2] === 0x03 && headerBytes[3] === 0x04) ||
        (headerBytes[2] === 0x05 && headerBytes[3] === 0x06) ||
        (headerBytes[2] === 0x07 && headerBytes[3] === 0x08));
    const ok = (statusCode === 200 || statusCode === 206) && zipHeaderOk;
    return {
      label: mirror.label,
      provider: mirror.provider,
      url: mirror.url,
      ok,
      statusCode,
      latencyMs: Date.now() - startedAt,
      contentLength,
      acceptRanges,
      zipHeaderOk,
      error: ok
        ? ""
        : statusCode !== 200 && statusCode !== 206
          ? `HTTP ${statusCode}`
          : "响应不是有效 APK/ZIP 文件（可能被登录页或防盗链拦截）"
    };
  } catch (error) {
    return {
      label: mirror.label,
      provider: mirror.provider,
      url: mirror.url,
      ok: false,
      statusCode: 0,
      latencyMs: Date.now() - startedAt,
      contentLength: 0,
      acceptRanges: false,
      zipHeaderOk: false,
      error: error instanceof Error ? error.message : String(error)
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 恒定时间比对 CI 同步令牌。 */
function verifySyncBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!expectedToken) return false;
  const raw = String(authHeader || "").trim();
  const match = raw.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const provided = Buffer.from(match[1].trim(), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

/** 注册面向客户端与 CI 流水线的公开/受保护 App 分发路由。 */
export async function registerAppReleasePublicRoutes(app: FastifyInstance): Promise<void> {
  /**
   * 客户端动态检查更新接口：
   * 返回与静态 version.json 完全兼容的顶层结构，同时附带多镜像、ABI 分包、灰度与精准强更判定。
   */
  app.get("/api/v1/app/update/check", async (request, reply) => {
    const queryParams = (request.query || {}) as Record<string, string | undefined>;
    const channel: AppReleaseChannel = queryParams.channel === "beta" ? "beta" : "stable";
    const currentVersionCode = Math.max(0, Number(queryParams.versionCode || 0) || 0);
    const bucket = resolveDeviceBucket({
      bucket: queryParams.bucket,
      deviceId: queryParams.deviceId || request.ip
    });

    const releases = await listAppReleases();
    // Beta 通道在没有更高 Beta 版本时平滑回退到 Stable，避免切内测后反而拿不到稳定版
    const selected =
      selectReleaseForClient(releases, { channel, bucket }) ||
      (channel === "beta" ? selectReleaseForClient(releases, { channel: "stable", bucket }) : null);

    if (!selected) {
      return reply.code(404).send({ code: 404, msg: "no_active_app_release", data: null });
    }

    const payload = buildClientUpdatePayload(selected, { currentVersionCode });
    reply.header("Cache-Control", "no-store");
    return payload;
  });

  /**
   * GitHub Actions 自动发版同步接口：
   * 仅在配置了 APP_RELEASE_SYNC_TOKEN 时开放，允许 CI 在多源上传并验活后自动写入版本记录。
   */
  app.post("/api/v1/ci/app-releases/sync", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!config.appReleaseSyncToken) {
      return reply.code(503).send({ code: 503, msg: "ci_sync_token_not_configured", data: null });
    }
    if (!verifySyncBearerToken(request.headers.authorization, config.appReleaseSyncToken)) {
      return reply.code(401).send({ code: 401, msg: "unauthorized_ci_token", data: null });
    }

    const body = (request.body || {}) as AppReleaseUpsertInput & { autoActivate?: boolean };
    try {
      const desiredStatus = body.status
        ? body.status
        : body.autoActivate
          ? body.rolloutPercent !== undefined && Number(body.rolloutPercent) < 100
            ? "canary"
            : "active"
          : "draft";
      const saved = await upsertAppRelease(
        {
          ...body,
          status: desiredStatus
        },
        "github-actions"
      );
      return {
        code: 0,
        msg: "ok",
        data: {
          release: saved,
          clientPayload: buildClientUpdatePayload(saved)
        }
      };
    } catch (error) {
      return reply.code(400).send({
        code: 400,
        msg: error instanceof Error ? error.message : "invalid_app_release_payload",
        data: null
      });
    }
  });
}
