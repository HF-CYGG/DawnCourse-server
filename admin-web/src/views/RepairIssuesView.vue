<script setup lang="ts">
/**
 * 视图说明：修复工单中心。
 * 对齐新版 14 阶段枚举、支持 SSE 实时推流进度、交互式可点击阶段流水线、
 * 脱敏样本一键送沙箱/升格黄金用例、退避重置、人工接管切换与人工改判分类。
 */
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import {
  AlertCircle,
  Check,
  Clock,
  FlaskConical,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Tag,
  Trash2,
  UserCheck,
  Zap
} from "lucide-vue-next";
import { useAdminStore } from "@/composables/useAdminStore";
import { adminApi } from "@/services/api";
import type { RepairIssueEventItem, RepairIssueItem } from "@/types/admin";
import {
  AUTO_REPAIR_STATE_LABELS,
  formatDuration,
  formatRelative,
  formatTime,
  REPAIR_STAGE_LABELS,
  REPAIR_STAGE_ORDER,
  SYSTEM_TYPE_LABELS
} from "@/utils/format";

const store = useAdminStore();
const loading = ref(true);
const issues = ref<RepairIssueItem[]>([]);
const keyword = ref("");
const stateFilter = ref("");
const selectedId = ref("");

const detailLoading = ref(false);
const detailTab = ref<"overview" | "timeline" | "logs" | "jobs">("overview");
const detail = ref<{ issue: RepairIssueItem | null; samples: any[]; reports: any[]; jobs: any[] }>({
  issue: null,
  samples: [],
  reports: [],
  jobs: []
});
const timeline = ref<RepairIssueEventItem[]>([]);
const logStage = ref("");
const logLevel = ref("");
const logKeyword = ref("");
const busyAction = ref("");

// 人工改判弹窗
const reclassifyModal = ref(false);
const reclassifyForm = ref({
  repairDomain: "PARSER_FAILURE",
  targetType: "parser",
  affectedCategory: "parsers",
  affectedScriptName: "zhengfang.js",
  schoolSystemType: "ZF"
});

const filteredIssues = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  const st = stateFilter.value;
  return issues.value.filter((item) => {
    if (st === "blocked" && !item.autoRepairBlockedReason) return false;
    if (st && st !== "blocked" && item.autoRepairState !== st) return false;
    if (kw && !`${item.issueId} ${item.schoolName} ${item.schoolId} ${item.affectedScriptId} ${item.failureType}`.toLowerCase().includes(kw)) {
      return false;
    }
    return true;
  });
});

const activeIssue = computed(() => detail.value.issue || issues.value.find((i) => i.issueId === selectedId.value) || null);

const stageIndex = computed(() => {
  const stage = activeIssue.value?.currentStage || "";
  return REPAIR_STAGE_ORDER.indexOf(stage as any);
});

const filteredLogs = computed(() => {
  const kw = logKeyword.value.trim().toLowerCase();
  return [...timeline.value]
    .reverse()
    .filter((evt) => {
      if (logStage.value && evt.stage !== logStage.value) return false;
      if (logLevel.value && evt.level !== logLevel.value) return false;
      if (kw && !`${evt.stage} ${evt.message} ${evt.actor} ${evt.source}`.toLowerCase().includes(kw)) return false;
      return true;
    });
});

/** 点击流水线节点直接跳转并筛选该阶段日志 */
function inspectStageLogs(stage: string) {
  logStage.value = stage;
  detailTab.value = "logs";
}

async function loadIssues() {
  loading.value = true;
  try {
    const res = await adminApi.listIssues();
    issues.value = res.list || [];
    if (store.selectedIssueId.value) {
      selectedId.value = store.selectedIssueId.value;
      store.selectedIssueId.value = "";
      await loadDetail(selectedId.value);
    } else if (!selectedId.value && issues.value.length) {
      selectedId.value = issues.value[0].issueId;
      await loadDetail(selectedId.value);
    } else if (selectedId.value) {
      await loadDetail(selectedId.value);
    }
  } catch (err: any) {
    store.pushToast("加载修复工单失败", "error", err?.message || String(err));
  } finally {
    loading.value = false;
  }
}

async function loadDetail(issueId: string) {
  if (!issueId) return;
  selectedId.value = issueId;
  detailLoading.value = true;
  try {
    const [d, tl] = await Promise.all([adminApi.issueDetail(issueId), adminApi.issueTimeline(issueId)]);
    detail.value = d;
    timeline.value = tl.list || [];
  } catch (err: any) {
    store.pushToast("加载工单详情失败", "error", err?.message || String(err));
  } finally {
    detailLoading.value = false;
  }
}

async function runAction(name: string, fn: () => Promise<void>) {
  if (!selectedId.value) return;
  busyAction.value = name;
  try {
    await fn();
    await loadIssues();
  } catch (err: any) {
    store.pushToast("操作失败", "error", err?.message || String(err));
  } finally {
    busyAction.value = "";
  }
}

function handleRunTest() {
  void runAction("test", async () => {
    const res = await adminApi.runIssueTest(selectedId.value);
    store.pushToast(res.ok ? "基线故障复现成功" : "基线未复现故障", res.ok ? "success" : "warning", res.reason || "");
  });
}

function handleRetry() {
  void runAction("retry", async () => {
    const res = await adminApi.retryIssue(selectedId.value);
    store.pushToast("已提交重试修复", "success", res.jobId ? `作业 ${res.jobId}` : "");
  });
}

function handleForceRepair() {
  void runAction("force", async () => {
    const res = await adminApi.forceRepairIssue(selectedId.value);
    store.pushToast("已强制启动修复作业", "success", res.jobId ? `作业 ${res.jobId} 正在后台执行` : "");
  });
}

function handleResetBackoff() {
  void runAction("reset", async () => {
    await adminApi.resetIssueBackoff(selectedId.value);
    store.pushToast("已重置退避窗口与失败计数", "success");
  });
}

function handleToggleHuman() {
  if (!activeIssue.value) return;
  const next = activeIssue.value.autoRepairState === "needs_human" ? "enabled" : "needs_human";
  void runAction("state", async () => {
    await adminApi.setIssueState(selectedId.value, next);
    store.pushToast(next === "needs_human" ? "已转为人工接管" : "已恢复自动修复", "info");
  });
}

function openReclassifyModal() {
  if (!activeIssue.value) return;
  reclassifyForm.value = {
    repairDomain: activeIssue.value.repairDomain || "PARSER_FAILURE",
    targetType: activeIssue.value.targetType === "none" ? "parser" : activeIssue.value.targetType || "parser",
    affectedCategory: activeIssue.value.targetType === "parser" || activeIssue.value.targetType === "none" ? "parsers" : "js",
    affectedScriptName:
      activeIssue.value.lastParserName && activeIssue.value.lastParserName !== "none"
        ? activeIssue.value.lastParserName
        : "zhengfang.js",
    schoolSystemType: activeIssue.value.schoolSystemType || "ZF"
  };
  reclassifyModal.value = true;
}

async function submitReclassify() {
  reclassifyModal.value = false;
  await runAction("reclassify", async () => {
    await adminApi.reclassifyIssue(selectedId.value, reclassifyForm.value);
    store.pushToast("人工改判成功", "success", "工单已重置为自动就绪状态");
  });
}

function handleDelete() {
  if (!selectedId.value) return;
  if (!window.confirm(`确认永久删除工单 ${selectedId.value} 及其全部样本、日志与历史作业？`)) return;
  void runAction("delete", async () => {
    await adminApi.deleteIssue(selectedId.value);
    selectedId.value = "";
    store.pushToast("工单已删除", "info");
  });
}

async function promoteSampleToGolden(sample: any) {
  try {
    const res = await adminApi.createGoldenSample({
      sampleId: sample.sample_id,
      minResultCount: 1
    });
    store.pushToast("已沉淀为黄金回归用例", "success", `${res.scriptName} (${res.goldenId})`);
  } catch (err: any) {
    store.pushToast("升格黄金用例失败", "error", err?.message || String(err));
  }
}

function openSampleInSandbox(sample: any) {
  store.openInSandbox({
    sampleId: sample.sample_id,
    scriptName: activeIssue.value?.lastParserName || "zhengfang.js",
    category: activeIssue.value?.targetType === "parser" ? "parsers" : "js",
    targetType: activeIssue.value?.targetType || "parser",
    sampleLabel: `${activeIssue.value?.schoolName || ""} (${sample.sample_id})`
  });
}

const unsub = store.onLiveEvent((evt) => {
  if (evt.type === "issue.reported" || evt.type === "repair.job_updated") {
    void loadIssues();
  } else if (evt.type === "repair.stage_changed" && evt.payload.issueId === selectedId.value) {
    void loadDetail(selectedId.value);
  }
});

watch(() => store.refreshTick.value, () => void loadIssues());
onMounted(() => void loadIssues());
onUnmounted(() => unsub());
</script>

<template>
  <div class="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
    <!-- 左侧工单列表 -->
    <section class="surface-card rounded-2xl overflow-hidden xl:col-span-4 flex flex-col">
      <div class="p-4 border-b border-[var(--border-subtle)] space-y-3">
        <div class="flex items-center justify-between">
          <h3 class="section-title">修复工单（{{ filteredIssues.length }}）</h3>
          <span class="text-[11px] text-[var(--text-muted)] inline-flex items-center gap-1.5">
            <span class="w-1.5 h-1.5 rounded-full bg-[var(--success)]" /> 实时同步
          </span>
        </div>
        <div class="flex gap-2">
          <input v-model="keyword" type="text" class="input-base text-xs flex-1" placeholder="搜索学校 / 脚本 / ID" />
          <select v-model="stateFilter" class="input-base text-xs">
            <option value="">全部状态</option>
            <option value="debouncing">短防抖排队</option>
            <option value="enabled">自动就绪</option>
            <option value="backoff">退避冷却</option>
            <option value="needs_human">需人工</option>
            <option value="blocked">分类拦截</option>
          </select>
        </div>
      </div>

      <div class="divide-y divide-[var(--border-subtle)] max-h-[74vh] overflow-y-auto">
        <button
          v-for="item in filteredIssues"
          :key="item.issueId"
          type="button"
          class="relative w-full text-left px-4 py-3.5 transition-colors cursor-pointer"
          :class="
            item.issueId === selectedId
              ? 'bg-[var(--accent-soft)]/70'
              : 'hover:bg-[var(--bg-subtle)]'
          "
          @click="loadDetail(item.issueId)"
        >
          <span
            v-if="item.issueId === selectedId"
            class="absolute left-0 top-0 bottom-0 w-[3px] bg-[var(--accent)]"
          />
          <div class="flex items-start justify-between gap-2">
            <div class="font-semibold text-[13px] text-[var(--text-primary)] truncate">
              {{ item.schoolName || item.schoolId || "未命名学校" }}
            </div>
            <span
              class="badge shrink-0"
              :class="
                item.currentStage === 'ACTIVE'
                  ? 'badge-success'
                  : item.currentStage === 'CANARY'
                    ? 'badge-accent'
                    : item.autoRepairState === 'needs_human'
                      ? 'badge-danger'
                      : item.autoRepairState === 'debouncing'
                        ? 'badge-info'
                        : 'badge-warning'
              "
            >
              {{ REPAIR_STAGE_LABELS[item.currentStage] || item.currentStage }}
            </span>
          </div>
          <div class="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
            <span class="badge badge-neutral">{{ SYSTEM_TYPE_LABELS[item.schoolSystemType] || item.schoolSystemType }}</span>
            <span class="font-mono text-[var(--text-secondary)]">{{ item.lastParserName || item.affectedScriptId }}</span>
            <span>· 样本 {{ item.sampleCount }}</span>
          </div>
          <div class="mt-2 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
            <span>{{ AUTO_REPAIR_STATE_LABELS[item.autoRepairState] || item.autoRepairState }}</span>
            <span class="tabular-nums">{{ formatRelative(item.lastSeenAt) }}</span>
          </div>
        </button>
        <div v-if="!filteredIssues.length" class="py-16 text-center text-xs text-[var(--text-muted)]">
          {{ loading ? "加载工单中…" : "暂无符合条件的修复工单" }}
        </div>
      </div>
    </section>

    <!-- 右侧详情工作区 -->
    <section class="surface-card rounded-2xl p-5 xl:col-span-8 space-y-5">
      <template v-if="activeIssue">
        <!-- 头部标题与操作栏 -->
        <div class="flex flex-wrap items-start justify-between gap-3 pb-4 border-b border-[var(--border-subtle)]">
          <div class="space-y-1.5">
            <div class="flex flex-wrap items-center gap-2">
              <h2 class="text-base font-bold tracking-tight">{{ activeIssue.schoolName || activeIssue.schoolId }}</h2>
              <span class="badge badge-accent">{{ activeIssue.scriptRepairWorkflowLabel }}</span>
              <span class="badge badge-neutral font-mono">{{ activeIssue.issueId }}</span>
            </div>
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-muted)]">
              <span>系统：{{ SYSTEM_TYPE_LABELS[activeIssue.schoolSystemType] || activeIssue.schoolSystemType }}</span>
              <span>脚本：<span class="font-mono text-[var(--text-primary)]">{{ activeIssue.lastParserName || activeIssue.affectedScriptId }}</span></span>
              <span class="tabular-nums">脱敏样本 {{ activeIssue.sampleCount }} 条（影响 {{ activeIssue.userCount }} 用户）</span>
              <span class="tabular-nums">自动修复 {{ activeIssue.repairAttemptCount }} 次</span>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-1.5">
            <button type="button" class="btn-secondary text-xs py-1.5 px-2.5" :disabled="!!busyAction" @click="handleRunTest">
              <Play class="w-3.5 h-3.5" /> 复现
            </button>
            <button type="button" class="btn-secondary text-xs py-1.5 px-2.5" :disabled="!!busyAction" @click="handleRetry">
              <RefreshCw class="w-3.5 h-3.5" /> 重试
            </button>
            <button type="button" class="btn-primary text-xs py-1.5 px-3" :disabled="!!busyAction" @click="handleForceRepair">
              <Zap class="w-3.5 h-3.5" /> 立即强制修复
            </button>
            <button type="button" class="btn-secondary text-xs py-1.5 px-2.5" :disabled="!!busyAction" @click="handleResetBackoff">
              <RotateCcw class="w-3.5 h-3.5" /> 重置退避
            </button>
            <button type="button" class="btn-secondary text-xs py-1.5 px-2.5" :disabled="!!busyAction" @click="handleToggleHuman">
              <UserCheck class="w-3.5 h-3.5" /> {{ activeIssue.autoRepairState === "needs_human" ? "恢复自动" : "转人工" }}
            </button>
            <button type="button" class="btn-secondary text-xs py-1.5 px-2.5" :disabled="!!busyAction" @click="openReclassifyModal">
              <Tag class="w-3.5 h-3.5" /> 改判分类
            </button>
            <button type="button" class="btn-danger text-xs py-1.5 px-2" :disabled="!!busyAction" title="删除工单" @click="handleDelete">
              <Trash2 class="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <!-- 状态告警 / 退避倒计时条 -->
        <div
          v-if="activeIssue.autoRepairBlockedReason || activeIssue.autoRepairState !== 'enabled'"
          class="rounded-xl px-3.5 py-2.5 text-xs flex items-center gap-2 border"
          :class="
            activeIssue.autoRepairState === 'debouncing'
              ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent)]'
              : 'bg-[var(--warning-soft)] border-[var(--warning)]/25 text-[var(--warning)]'
          "
        >
          <Clock v-if="activeIssue.autoRepairState === 'debouncing' || activeIssue.autoRepairState === 'backoff'" class="w-4 h-4 shrink-0" />
          <AlertCircle v-else class="w-4 h-4 shrink-0" />
          <span class="font-medium leading-relaxed">
            <template v-if="activeIssue.autoRepairBlockedReason">
              当前分类拦截自动修复（{{ activeIssue.autoRepairBlockedReason }}），如确认是课表页可点击「改判分类」放行。
            </template>
            <template v-else-if="activeIssue.autoRepairState === 'debouncing'">
              短防抖窗口排队中，计划于 {{ formatTime(activeIssue.nextRepairAt) }} 自动拉起修复（{{ formatRelative(activeIssue.nextRepairAt) }}）。
            </template>
            <template v-else-if="activeIssue.autoRepairState === 'backoff'">
              退避冷却中，下次允许自动修复：{{ formatTime(activeIssue.nextRepairAt) }}。
            </template>
            <template v-else>
              当前处于人工接管状态，自动修复已暂停。
            </template>
          </span>
        </div>

        <!-- 12 主阶段交互式流水线节点链（点击可筛选对应阶段日志） -->
        <div class="rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)] p-3.5 overflow-x-auto">
          <div class="flex items-center justify-between text-[11px] text-[var(--text-muted)] mb-2.5">
            <span class="font-semibold text-[var(--text-secondary)]">修复阶段流水线</span>
            <span>点击任意节点可直达该阶段日志</span>
          </div>
          <div class="flex items-center min-w-[660px]">
            <button
              v-for="(stage, idx) in REPAIR_STAGE_ORDER"
              :key="stage"
              type="button"
              class="group flex-1 flex flex-col items-center gap-1.5 cursor-pointer"
              @click="inspectStageLogs(stage)"
            >
              <div class="w-full flex items-center">
                <div
                  class="h-[2px] flex-1"
                  :class="idx === 0 ? 'opacity-0' : idx <= stageIndex ? 'bg-[var(--accent)]' : 'bg-[var(--border-strong)]'"
                />
                <div
                  class="w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0 transition-transform group-hover:scale-110"
                  :class="
                    idx < stageIndex
                      ? 'bg-[var(--success)] text-white'
                      : idx === stageIndex
                        ? 'bg-[var(--accent)] text-white ring-4 ring-[var(--accent-soft)]'
                        : 'bg-[var(--bg-surface)] border border-[var(--border-strong)] text-[var(--text-muted)]'
                  "
                >
                  <Check v-if="idx < stageIndex" class="w-3 h-3" />
                  <span v-else>{{ idx + 1 }}</span>
                </div>
                <div
                  class="h-[2px] flex-1"
                  :class="idx === REPAIR_STAGE_ORDER.length - 1 ? 'opacity-0' : idx < stageIndex ? 'bg-[var(--accent)]' : 'bg-[var(--border-strong)]'"
                />
              </div>
              <span
                class="text-[10px] text-center transition-colors"
                :class="idx === stageIndex ? 'font-bold text-[var(--accent)]' : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'"
              >
                {{ REPAIR_STAGE_LABELS[stage] }}
              </span>
            </button>
          </div>
        </div>

        <!-- 详情子页签（Segmented Control） -->
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="segmented-control">
            <button
              v-for="tab in [
                { key: 'overview', label: `脱敏样本 (${detail.samples.length})` },
                { key: 'timeline', label: `事件时间线 (${timeline.length})` },
                { key: 'logs', label: '结构化日志' },
                { key: 'jobs', label: `修复作业 (${detail.jobs.length})` }
              ]"
              :key="tab.key"
              type="button"
              class="segmented-item"
              :data-active="detailTab === tab.key"
              @click="detailTab = tab.key as any"
            >
              {{ tab.label }}
            </button>
          </div>
        </div>

        <!-- Tab 1: 样本与概览 -->
        <div v-if="detailTab === 'overview'" class="space-y-4">
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <div class="surface-subtle rounded-xl p-3.5 space-y-1">
              <div class="text-[11px] font-semibold text-[var(--text-muted)]">最近诊断/错误摘要</div>
              <div class="font-medium break-all text-[var(--text-primary)] leading-relaxed">{{ activeIssue.lastErrorMessage || "无错误摘要" }}</div>
            </div>
            <div class="surface-subtle rounded-xl p-3.5 space-y-1">
              <div class="text-[11px] font-semibold text-[var(--text-muted)]">来源域名与工作流</div>
              <div class="font-medium font-mono text-[var(--text-primary)]">{{ activeIssue.sourceUrlHost || "-" }} · {{ activeIssue.repairDomain }}</div>
              <div class="text-[11px] text-[var(--text-muted)]">{{ activeIssue.scriptRepairWorkflowDescription }}</div>
            </div>
          </div>

          <div class="space-y-3">
            <div class="flex items-center justify-between">
              <h4 class="text-xs font-semibold text-[var(--text-secondary)]">已授权脱敏样本（可直达在线沙箱试跑或升格为黄金用例）</h4>
            </div>
            <div v-for="sample in detail.samples" :key="sample.sample_id" class="border border-[var(--border-subtle)] rounded-xl overflow-hidden">
              <div class="px-3.5 py-2.5 bg-[var(--bg-subtle)] border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
                <div class="flex items-center gap-2">
                  <span class="font-mono font-semibold text-[var(--text-primary)]">{{ sample.sample_id }}</span>
                  <span class="badge badge-neutral">v{{ sample.sanitizer_version || 1 }}</span>
                  <span class="text-[11px] text-[var(--text-muted)] tabular-nums">{{ formatTime(sample.created_at) }}</span>
                </div>
                <div class="flex items-center gap-1.5">
                  <button type="button" class="btn-secondary text-xs py-1 px-2.5" @click="openSampleInSandbox(sample)">
                    <FlaskConical class="w-3.5 h-3.5 text-[var(--accent)]" /> 沙箱调试
                  </button>
                  <button type="button" class="btn-secondary text-xs py-1 px-2.5" @click="promoteSampleToGolden(sample)">
                    <Sparkles class="w-3.5 h-3.5 text-[var(--warning)]" /> 升格黄金用例
                  </button>
                </div>
              </div>
              <pre class="code-font text-[11px] bg-[var(--bg-code)] text-slate-300 p-3.5 max-h-40 overflow-auto whitespace-pre-wrap break-all m-0">{{ sample.preview || "(空样本)" }}</pre>
            </div>
            <div v-if="!detail.samples.length" class="py-10 text-center text-xs text-[var(--text-muted)] border border-dashed border-[var(--border-strong)] rounded-xl">
              该工单暂未携带已授权脱敏页面样本（纯失败统计无法自动生成脚本）
            </div>
          </div>
        </div>

        <!-- Tab 2: 时间线 -->
        <div v-if="detailTab === 'timeline'" class="space-y-2 max-h-[520px] overflow-y-auto pr-1">
          <div
            v-for="evt in timeline"
            :key="evt.stepId"
            class="surface-subtle rounded-xl px-3.5 py-3 text-xs flex items-start justify-between gap-3"
          >
            <div class="space-y-1 min-w-0">
              <div class="flex flex-wrap items-center gap-2">
                <span
                  class="badge"
                  :class="evt.level === 'error' ? 'badge-danger' : evt.level === 'warning' ? 'badge-warning' : 'badge-info'"
                >
                  {{ REPAIR_STAGE_LABELS[evt.stage] || evt.stage }}
                </span>
                <span class="font-medium text-[var(--text-primary)]">{{ evt.message }}</span>
              </div>
              <div class="text-[11px] text-[var(--text-muted)]">
                来源 {{ evt.source }} · 操作者 {{ evt.actor }}
                <span v-if="evt.durationMs" class="tabular-nums"> · 耗时 {{ formatDuration(evt.durationMs) }}</span>
              </div>
            </div>
            <span class="text-[11px] text-[var(--text-muted)] shrink-0 tabular-nums">{{ formatTime(evt.ts) }}</span>
          </div>
        </div>

        <!-- Tab 3: 新版 14 阶段结构化日志筛选 -->
        <div v-if="detailTab === 'logs'" class="space-y-3">
          <div class="flex flex-wrap gap-2">
            <select v-model="logStage" class="input-base text-xs">
              <option value="">全部阶段（14 阶段）</option>
              <option v-for="(label, key) in REPAIR_STAGE_LABELS" :key="key" :value="key">{{ label }} ({{ key }})</option>
            </select>
            <select v-model="logLevel" class="input-base text-xs">
              <option value="">全部级别</option>
              <option value="info">info</option>
              <option value="warning">warning</option>
              <option value="error">error</option>
            </select>
            <input v-model="logKeyword" type="text" class="input-base text-xs flex-1 min-w-[180px]" placeholder="关键词过滤日志内容…" />
          </div>
          <div class="rounded-xl overflow-hidden border border-[var(--border-code)] bg-[var(--bg-code)]">
            <div class="px-3.5 py-1.5 bg-[var(--bg-code-header)] border-b border-[var(--border-code)] text-[11px] text-slate-400 font-mono flex items-center justify-between">
              <span>repair-events.log</span>
              <span>{{ filteredLogs.length }} 条记录</span>
            </div>
            <div class="text-slate-200 p-3.5 code-font text-xs max-h-[440px] overflow-auto space-y-1.5">
              <div v-for="evt in filteredLogs" :key="evt.stepId" class="border-b border-white/6 pb-1.5 last:border-b-0">
                <span class="text-slate-500 mr-2 tabular-nums">[{{ formatTime(evt.ts) }}]</span>
                <span
                  class="mr-2 font-semibold"
                  :class="evt.level === 'error' ? 'text-rose-400' : evt.level === 'warning' ? 'text-amber-400' : 'text-sky-400'"
                >
                  [{{ evt.stage }}]
                </span>
                <span>{{ evt.message }}</span>
              </div>
              <div v-if="!filteredLogs.length" class="py-8 text-center text-slate-500">无匹配日志</div>
            </div>
          </div>
        </div>

        <!-- Tab 4: 作业与沙箱报告 -->
        <div v-if="detailTab === 'jobs'" class="rounded-xl border border-[var(--border-subtle)] overflow-hidden">
          <div class="overflow-x-auto">
            <table class="ops-table">
              <thead>
                <tr>
                  <th>作业 ID</th>
                  <th>状态 / 阶段</th>
                  <th>轮次</th>
                  <th>质量分 / 自动灰度</th>
                  <th>错误摘要</th>
                  <th>开始时间</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="job in detail.jobs" :key="job.job_id">
                  <td class="font-mono">{{ job.job_id }}</td>
                  <td>
                    <span class="badge" :class="job.status === 'completed' ? 'badge-success' : job.status === 'failed' ? 'badge-danger' : 'badge-info'">
                      {{ job.status }} · {{ REPAIR_STAGE_LABELS[job.current_stage] || job.current_stage }}
                    </span>
                  </td>
                  <td class="tabular-nums">第 {{ job.round || 1 }} 轮</td>
                  <td>
                    <span v-if="job.meta_json?.qualityScore" class="badge badge-accent tabular-nums">
                      {{ job.meta_json.qualityScore }} 分{{ job.meta_json.autoPublishedCanary ? " · 自动校推" : "" }}
                    </span>
                    <span v-else class="text-[var(--text-muted)]">-</span>
                  </td>
                  <td class="text-[var(--danger)] max-w-xs truncate">{{ job.error_summary || "-" }}</td>
                  <td class="text-[var(--text-muted)] tabular-nums text-[11px]">{{ formatTime(job.started_at || job.created_at) }}</td>
                </tr>
                <tr v-if="!detail.jobs.length">
                  <td colspan="6" class="py-8 text-center text-[var(--text-muted)]">暂无修复作业记录</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </template>

      <div v-else class="py-24 text-center text-xs text-[var(--text-muted)]">
        {{ detailLoading ? "正在加载工单详情…" : "请从左侧选择一条修复工单" }}
      </div>
    </section>

    <!-- 人工改判分类弹窗 -->
    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="reclassifyModal"
          class="fixed inset-0 z-50 bg-black/50 backdrop-blur-[3px] flex items-center justify-center p-4"
          @click.self="reclassifyModal = false"
        >
          <div class="bg-[var(--bg-surface)] border border-[var(--border-strong)] rounded-2xl p-6 w-full max-w-md space-y-4" style="box-shadow: var(--shadow-float)">
            <div>
              <h3 class="text-base font-bold">人工改判工单分类</h3>
              <p class="text-xs text-[var(--text-muted)] mt-1">纠正分类器误杀后，将自动重置退避并放行单条自动修复。</p>
            </div>
            <div class="space-y-3 text-xs">
              <div>
                <label class="block font-semibold text-[var(--text-secondary)] mb-1">问题域</label>
                <select v-model="reclassifyForm.repairDomain" class="input-base w-full">
                  <option value="PARSER_FAILURE">PARSER_FAILURE（课表解析）</option>
                  <option value="NAVIGATION_FAILURE">NAVIGATION_FAILURE（自动导航）</option>
                  <option value="TERM_EXTRACT_FAILURE">TERM_EXTRACT_FAILURE（学期提取）</option>
                </select>
              </div>
              <div>
                <label class="block font-semibold text-[var(--text-secondary)] mb-1">目标脚本类型</label>
                <select v-model="reclassifyForm.targetType" class="input-base w-full">
                  <option value="parser">parser（解析器）</option>
                  <option value="navigation">navigation（导航脚本）</option>
                  <option value="term_extractor">term_extractor（学期脚本）</option>
                </select>
              </div>
              <div>
                <label class="block font-semibold text-[var(--text-secondary)] mb-1">目标脚本文件名</label>
                <input v-model="reclassifyForm.affectedScriptName" type="text" class="input-base w-full font-mono" />
              </div>
              <div>
                <label class="block font-semibold text-[var(--text-secondary)] mb-1">教务系统</label>
                <select v-model="reclassifyForm.schoolSystemType" class="input-base w-full">
                  <option v-for="(label, key) in SYSTEM_TYPE_LABELS" :key="key" :value="key">{{ label }}</option>
                </select>
              </div>
            </div>
            <div class="flex justify-end gap-2 pt-2">
              <button type="button" class="btn-secondary" @click="reclassifyModal = false">取消</button>
              <button type="button" class="btn-primary" @click="submitReclassify">确认改判</button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>
