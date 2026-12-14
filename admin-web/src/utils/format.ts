/**
 * 文件说明：前端格式化工具、中文阶段映射与轻量代码 Diff 算法。
 */

export const REPAIR_STAGE_ORDER = [
  "REPORTED",
  "CLASSIFIED",
  "ISSUE_MERGED",
  "SAMPLE_READY",
  "REPLAY_BASELINE",
  "DIAGNOSED",
  "PATCH_GENERATED",
  "RUNNER_TESTED",
  "REGRESSION_TESTED",
  "PENDING_REVIEW",
  "CANARY",
  "ACTIVE"
] as const;

export const REPAIR_STAGE_LABELS: Record<string, string> = {
  REPORTED: "已上报",
  CLASSIFIED: "已分类",
  ISSUE_MERGED: "已归并",
  SAMPLE_READY: "样本就绪",
  REPLAY_BASELINE: "基线复现",
  DIAGNOSED: "根因诊断",
  PATCH_GENERATED: "生成候选",
  RUNNER_TESTED: "沙箱验证",
  REGRESSION_TESTED: "黄金回归",
  PENDING_REVIEW: "待审发布",
  CANARY: "校内灰度",
  ACTIVE: "全量生效",
  ROLLED_BACK: "已回滚",
  DISABLED: "已熔断停用"
};

export const RELEASE_STAGE_LABELS: Record<string, string> = {
  pending: "待发布",
  canary: "灰度中",
  active: "全量生效",
  rolled_back: "已回滚",
  disabled: "已停用"
};

export const AUTO_REPAIR_STATE_LABELS: Record<string, string> = {
  enabled: "自动就绪",
  debouncing: "短防抖排队",
  backoff: "退避冷却",
  needs_human: "需人工接管"
};

export const HEALTH_BADGE_LABELS: Record<string, { label: string; cls: string }> = {
  verified: { label: "已验证", cls: "badge-success" },
  canary: { label: "校内灰度", cls: "badge-accent" },
  experimental: { label: "待审候选", cls: "badge-warning" },
  system_covered: { label: "通用覆盖", cls: "badge-info" },
  stale: { label: "超183天待复核", cls: "badge-warning" },
  unmatched: { label: "未适配", cls: "badge-danger" }
};

export const SYSTEM_TYPE_LABELS: Record<string, string> = {
  ZF: "正方教务",
  QIANGZHI: "强智教务",
  KINGOSOFT: "青果教务",
  QIDI: "启迪教务",
  SHUWEI: "树维 EAMS",
  URP: "URP 清元",
  WISEDU: "金智 Wisedu",
  UNKNOWN: "未知系统"
};

export function formatTime(ts?: number | string | null): string {
  if (!ts) return "-";
  const date = typeof ts === "number" ? new Date(ts) : new Date(ts);
  if (Number.isNaN(date.getTime()) || date.getTime() <= 0) return "-";
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
}

export function formatRelative(ts?: number | string | null): string {
  if (!ts) return "-";
  const value = typeof ts === "number" ? ts : new Date(ts).getTime();
  if (!Number.isFinite(value) || value <= 0) return "-";
  const diff = Date.now() - value;
  const abs = Math.abs(diff);
  const suffix = diff >= 0 ? "前" : "后";
  if (abs < 60_000) return `${Math.max(1, Math.round(abs / 1000))} 秒${suffix}`;
  if (abs < 3600_000) return `${Math.round(abs / 60_000)} 分钟${suffix}`;
  if (abs < 86400_000) return `${Math.round(abs / 3600_000)} 小时${suffix}`;
  return `${Math.round(abs / 86400_000)} 天${suffix}`;
}

export function formatDuration(ms?: number): string {
  if (!ms || ms <= 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

export function formatUptime(ms?: number): string {
  if (!ms || ms <= 0) return "刚启动";
  const hours = Math.floor(ms / 3600_000);
  const mins = Math.floor((ms % 3600_000) / 60_000);
  if (hours >= 24) return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
  if (hours > 0) return `${hours} 小时 ${mins} 分钟`;
  return `${Math.max(1, mins)} 分钟`;
}

export function formatPercent(rate?: number): string {
  if (rate === undefined || rate === null || Number.isNaN(rate)) return "0%";
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatNumber(n?: number): string {
  return Number(n || 0).toLocaleString("zh-CN");
}

export interface DiffLine {
  type: "same" | "add" | "del";
  oldLine?: number;
  newLine?: number;
  text: string;
}

/**
 * 轻量逐行 LCS Diff 算法（对超大文件自动降级为块级对比，保证前端绝不卡顿）。
 */
export function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const a = (oldText || "").split(/\r?\n/);
  const b = (newText || "").split(/\r?\n/);
  if (!oldText) {
    return b.map((text, idx) => ({ type: "add", newLine: idx + 1, text }));
  }
  // 防御超大脚本导致 O(N*M) 内存膨胀
  if (a.length * b.length > 250_000) {
    const out: DiffLine[] = [];
    const maxLen = Math.max(a.length, b.length);
    for (let i = 0; i < maxLen; i += 1) {
      if (a[i] === b[i]) {
        if (a[i] !== undefined) out.push({ type: "same", oldLine: i + 1, newLine: i + 1, text: a[i] });
      } else {
        if (a[i] !== undefined) out.push({ type: "del", oldLine: i + 1, text: a[i] });
        if (b[i] !== undefined) out.push({ type: "add", newLine: i + 1, text: b[i] });
      }
    }
    return out;
  }

  const m = a.length;
  const n = b.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      result.push({ type: "same", oldLine: i + 1, newLine: j + 1, text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      result.push({ type: "del", oldLine: i + 1, text: a[i] });
      i += 1;
    } else {
      result.push({ type: "add", newLine: j + 1, text: b[j] });
      j += 1;
    }
  }
  while (i < m) {
    result.push({ type: "del", oldLine: i + 1, text: a[i] });
    i += 1;
  }
  while (j < n) {
    result.push({ type: "add", newLine: j + 1, text: b[j] });
    j += 1;
  }
  return result;
}
