/**
 * 文件说明：App APK 分发、灰度分桶、镜像热切、精准强更与 SSRF 防护单元测试。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildClientUpdatePayload,
  inferMirrorProvider,
  isSafePublicProbeHost,
  isValidHttpsUrl,
  normalizeAbiPackages,
  normalizeMirrors,
  resolveDeviceBucket,
  selectReleaseForClient,
  writeStaticVersionJson
} from "../dist/appReleaseService.js";

const SAMPLE_SHA_UNIVERSAL = "a".repeat(64);
const SAMPLE_SHA_ARM64 = "b".repeat(64);

function createSampleRelease(overrides = {}) {
  return {
    releaseId: "apprel_1",
    versionCode: 141,
    versionName: "v2.0.0.00",
    channel: "stable",
    updateType: "standard",
    title: "Dawn Course 2.0",
    updateContent: "多源国内优先更新",
    releaseDate: "2026-12-14",
    forceUpdate: false,
    minSupportedVersionCode: 135,
    status: "active",
    rolloutPercent: 100,
    downloadPageUrl: "https://yyh163.xyz/download",
    universalSha256: SAMPLE_SHA_UNIVERSAL,
    universalFileSize: 17500000,
    mirrors: [
      {
        label: "CNB 国内高速",
        url: "https://cnb.cool/yyh/dawn/-/releases/download/v2.0.0.00/DawnCourse-v2.0.0.00-universal.apk",
        provider: "cnb",
        priority: 10,
        enabled: true
      },
      {
        label: "GitCode 国内备用",
        url: "https://gitcode.com/yyh/dawn/releases/download/v2.0.0.00/DawnCourse-v2.0.0.00-universal.apk",
        provider: "gitcode",
        priority: 20,
        enabled: true
      },
      {
        label: "GitHub Releases",
        url: "https://github.com/yyh/dawn/releases/download/v2.0.0.00/DawnCourse-v2.0.0.00-universal.apk",
        provider: "github",
        priority: 30,
        enabled: true
      }
    ],
    abiPackages: {
      "arm64-v8a": {
        sha256: SAMPLE_SHA_ARM64,
        fileSize: 11200000,
        mirrors: [
          {
            label: "CNB 国内高速",
            url: "https://cnb.cool/yyh/dawn/-/releases/download/v2.0.0.00/DawnCourse-v2.0.0.00-arm64-v8a.apk",
            provider: "cnb",
            priority: 10,
            enabled: true
          }
        ]
      }
    },
    createdBy: "admin",
    publishedAt: 1700000000000,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides
  };
}

test("HTTPS 校验与 SSRF 主机防护：拒绝明文 HTTP、userInfo 与私网地址", () => {
  assert.equal(isValidHttpsUrl("https://cnb.cool/a/b.apk"), true);
  assert.equal(isValidHttpsUrl("http://cnb.cool/a/b.apk"), false);
  assert.equal(isValidHttpsUrl("https://user:pass@cnb.cool/a/b.apk"), false);
  assert.equal(isSafePublicProbeHost("https://cnb.cool/a/b.apk"), true);
  assert.equal(isSafePublicProbeHost("https://127.0.0.1/a.apk"), false);
  assert.equal(isSafePublicProbeHost("https://192.168.1.10/a.apk"), false);
  assert.equal(isSafePublicProbeHost("https://10.0.0.1/a.apk"), false);
  assert.equal(isSafePublicProbeHost("https://localhost/a.apk"), false);
});

test("镜像自动识别 provider、去重与按 priority 排序", () => {
  assert.equal(inferMirrorProvider("https://cnb.cool/org/repo/-/releases/download/v1/a.apk"), "cnb");
  assert.equal(inferMirrorProvider("https://gitcode.com/org/repo/releases/download/v1/a.apk"), "gitcode");
  assert.equal(inferMirrorProvider("https://github.com/org/repo/releases/download/v1/a.apk"), "github");

  const normalized = normalizeMirrors([
    { url: "https://github.com/a/b.apk", priority: 30 },
    { url: "http://insecure.example.com/bad.apk", priority: 1 },
    { url: "https://cnb.cool/a/b.apk", priority: 5 },
    { url: "https://cnb.cool/a/b.apk", priority: 99 }
  ]);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].provider, "cnb");
  assert.equal(normalized[1].provider, "github");
});

test("ABI 分包规范化：过滤未知 ABI 与非法 SHA-256", () => {
  const abiMap = normalizeAbiPackages({
    "arm64-v8a": {
      sha256: SAMPLE_SHA_ARM64,
      fileSize: 11200000,
      mirrors: [{ url: "https://cnb.cool/a/arm64.apk" }]
    },
    "mips64": {
      sha256: SAMPLE_SHA_ARM64,
      fileSize: 100,
      mirrors: [{ url: "https://cnb.cool/a/mips.apk" }]
    },
    "armeabi-v7a": {
      sha256: "not-a-sha256",
      fileSize: 100,
      mirrors: [{ url: "https://cnb.cool/a/v7a.apk" }]
    }
  });
  assert.deepEqual(Object.keys(abiMap), ["arm64-v8a"]);
  assert.equal(abiMap["arm64-v8a"].sha256, SAMPLE_SHA_ARM64);
});

test("灰度分桶稳定性与 canary -> active 平滑回落", () => {
  const b1 = resolveDeviceBucket({ deviceId: "school-device-001" });
  const b2 = resolveDeviceBucket({ deviceId: "school-device-001" });
  assert.equal(b1, b2);
  assert.ok(b1 >= 0 && b1 <= 99);

  const stableActive = createSampleRelease({ releaseId: "r_140", versionCode: 140, status: "active" });
  const stableCanary = createSampleRelease({
    releaseId: "r_141",
    versionCode: 141,
    status: "canary",
    rolloutPercent: 20
  });
  const pausedRelease = createSampleRelease({ releaseId: "r_142", versionCode: 142, status: "paused" });

  // bucket=15 命中 20% 灰度；bucket=50 回落至 active 140；paused 142 永不下发
  const hitCanary = selectReleaseForClient([pausedRelease, stableCanary, stableActive], {
    channel: "stable",
    bucket: 15
  });
  assert.equal(hitCanary?.releaseId, "r_141");

  const fallbackActive = selectReleaseForClient([pausedRelease, stableCanary, stableActive], {
    channel: "stable",
    bucket: 50
  });
  assert.equal(fallbackActive?.releaseId, "r_140");
});

test("客户端更新载荷：热切主线路生效 + 精准强更 minSupportedVersionCode + 兼容老客户端字段", () => {
  const release = createSampleRelease({
    forceUpdate: false,
    minSupportedVersionCode: 138,
    mirrors: [
      {
        label: "CNB 国内高速",
        url: "https://cnb.cool/yyh/dawn/-/releases/download/v2.0.0.00/DawnCourse-universal.apk",
        provider: "cnb",
        priority: 10,
        enabled: false
      },
      {
        label: "GitCode 国内备用",
        url: "https://gitcode.com/yyh/dawn/releases/download/v2.0.0.00/DawnCourse-universal.apk",
        provider: "gitcode",
        priority: 20,
        enabled: true
      }
    ]
  });

  // 136 < minSupportedVersionCode(138) 应强制更新；且已禁用 CNB 后顶层 downloadUrl 自动切换为 GitCode
  const oldClientPayload = buildClientUpdatePayload(release, { currentVersionCode: 136 });
  assert.equal(oldClientPayload.forceUpdate, true);
  assert.equal(
    oldClientPayload.downloadUrl,
    "https://gitcode.com/yyh/dawn/releases/download/v2.0.0.00/DawnCourse-universal.apk"
  );
  assert.equal(oldClientPayload.mirrors.length, 1);
  assert.equal(oldClientPayload.type, "standard");
  assert.equal(oldClientPayload.sha256, SAMPLE_SHA_UNIVERSAL.toUpperCase());

  // 140 >= 138 不强制更新
  const newerClientPayload = buildClientUpdatePayload(release, { currentVersionCode: 140 });
  assert.equal(newerClientPayload.forceUpdate, false);
});

test("静态兜底 version.json 原子落盘可正确读回", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dawn-app-rel-"));
  try {
    const outPath = path.join(tempDir, "app_version.json");
    const payload = buildClientUpdatePayload(createSampleRelease());
    const ok = writeStaticVersionJson(payload, outPath);
    assert.equal(ok, true);
    const parsed = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.equal(parsed.versionCode, 141);
    assert.equal(parsed.mirrors.length, 3);
    assert.ok(parsed.abiPackages["arm64-v8a"]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
