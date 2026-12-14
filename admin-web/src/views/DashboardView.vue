<script setup lang="ts">
/**
 * 视图说明：全景总览监控台。
 * 包含：基础设施实时状态条、行动待办提示、编辑级交互自愈闭环拓扑图、
 * 6 项精密核心 KPI 指标带、交互式 SVG 7 日解析复合趋势图、教务系统分布、
 * 学校维度排行、最近失败明细与客户端脚本拉取统计。
 */
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import {
  AlertTriangle,
  ArrowUpRight,
  Cpu,
  Database,
  Flame,
  KeyRound,
  Layers,
  ShieldAlert
} from "lucide-vue-next";
import RepairPipelineDiagram from "@/components/RepairPipelineDiagram.vue";
import { useAdminStore } from "@/composables/useAdminStore";
import { adminApi } from "@/services/api";
import type { AdminDashboardData, ComponentHealthData } from "@/types/admin";
import { formatNumber, formatPercent, formatTime, formatUptime, SYSTEM_TYPE_LABELS } from "@/utils/format";

const store = useAdminStore();
const loading = ref(true);
const data = ref<AdminDashboardData | null>(null);
const health = ref<ComponentHealthData | null>(null);
const schoolKeyword = ref("");
const systemFilter = ref("");
const hoveredDayIdx = ref<number | null>(null);

async function load() {
  loading.value = true;
  try {
    const [stats, comp] = await Promise.all([
      adminApi.dashboard(),
      adminApi.healthComponents().catch(() => null)
    ]);
    data.value = stats;
    health.value = comp;
  } catch (err: any) {
    store.pushToast("加载总览数据失败", "error", err?.message || String(err));
  } finally {
    loading.value = false;
  }
}

const summary = computed(() => data.value?.summary);

const schoolRows = computed(() => {
  const map = data.value?.schools || {};
  const kw = schoolKeyword.value.trim().toLowerCase();
  const sys = systemFilter.value;
  return Object.values(map)
    .filter((item) => {
      if (sys && item.schoolSystemType !== sys) return false;
      if (kw && !`${item.schoolId} ${item.schoolName}`.toLowerCase().includes(kw)) return false;
      return true;
    })
    .sort((a, b) => b.failureCount - a.failureCount || b.totalSessions - a.totalSessions);
});

const systemEntries = computed(() => {
  const bySystem = data.value?.scriptSessionFeedback?.bySystem || {};
  return Object.entries(bySystem)
    .map(([key, stat]) => ({ key, label: SYSTEM_TYPE_LABELS[key] || key, ...stat }))
    .sort((a, b) => b.totalCount - a.totalCount);
});

const trendDays = computed(() => data.value?.trend7d || []);
const maxTrendTotal = computed(() => Math.max(1, ...trendDays.value.map((d) => d.total)));

/** 7 日复合 SVG 图表几何坐标计算 */
const chartPoints = computed(() => {
  const list = trendDays.value;
  const count = list.length;
  if (!count) return [];
  const plotLeft = 36;
  const plotRight = 616;
  const plotTop = 18;
  const plotBottom = 166;
  const plotH = plotBottom - plotTop;
  const step = (plotRight - plotLeft) / Math.max(1, count);

  return list.map((day, idx) => {
    const cx = plotLeft + step * idx + step / 2;
    const totalH = (day.total / maxTrendTotal.value) * (plotH - 8);
    const successH = day.total > 0 ? (day.success / day.total) * totalH : 0;
    const failureH = Math.max(0, totalH - successH);
    const rateY = plotBottom - Math.max(0, Math.min(1, day.successRate)) * (plotH - 8);
    return {
      ...day,
      idx,
      cx,
      barX: cx - 14,
      barW: 28,
      successY: plotBottom - successH,
      successH,
      failureY: plotBottom - successH - failureH,
      failureH,
      rateY,
      plotBottom
    };
  });
});

const ratePolyline = computed(() => chartPoints.value.map((p) => `${p.cx.toFixed(1)},${p.rateY.toFixed(1)}`).join(" "));

const focusedDay = computed(() => {
  if (!trendDays.value.length) return null;
  if (hoveredDayIdx.value !== null && trendDays.value[hoveredDayIdx.value]) {
    return trendDays.value[hoveredDayIdx.value];
  }
  return trendDays.value[trendDays.value.length - 1];
});

const activationTotal = computed(() => {
  const a = data.value?.activationSummary;
  if (!a) return 0;
  return a.activated + a.trialPassed + a.failed + a.quarantined + a.rolledBack;
});

const activationBadRate = computed(() => {
  const a = data.value?.activationSummary;
  if (!a || activationTotal.value <= 0) return 0;
  return (a.failed + a.quarantined + a.rolledBack) / activationTotal.value;
});

const unsub = store.onLiveEvent((evt) => {
  if (["issue.reported", "release.changed", "rollback.triggered", "repair.job_updated"].includes(evt.type)) {
    void load();
  }
});

watch(() => store.refreshTick.value, () => void load());
onMounted(() => void load());
onUnmounted(() => unsub());
</script>

<template>
  <div class="space-y-5">
    <!-- 顶部基础设施精密状态条 -->
    <section class="surface-card rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
      <div class="flex flex-wrap items-center gap-2">
        <span class="text-[11px] font-semibold text-[var(--text-muted)] mr-1">基础设施</span>
        <span class="badge" :class="health?.postgres.ok ? 'badge-success' : 'badge-danger'">
          <Database class="w-3 h-3" />
          PostgreSQL {{ health ? `${health.postgres.latencyMs}ms` : "检测中" }}
        </span>
        <span class="badge" :class="health?.runner.ok ? 'badge-success' : 'badge-danger'">
          <Cpu class="w-3 h-3" />
          沙箱 Runner {{ health?.runner.ok ? `${health.runner.latencyMs}ms` : health?.runner.error || "离线" }}
        </span>
        <span class="badge" :class="health?.signing.ok ? 'badge-success' : 'badge-warning'">
          <KeyRound class="w-3 h-3" />
          RSA 验签 {{ health?.signing.ok ? "就绪" : "未就绪" }}
        </span>
        <span class="badge" :class="health?.models.summaryConfigured ? 'badge-neutral' : 'badge-warning'">
          模型1 · {{ health?.models.summaryConfigured ? health.models.summaryModel : "未配置" }}
        </span>
        <span class="badge" :class="health?.models.scriptConfigured ? 'badge-neutral' : 'badge-warning'">
          模型2 · {{ health?.models.scriptConfigured ? health.models.scriptModel : "未配置" }}
        </span>
      </div>
      <div class="flex items-center gap-3 text-[11px] text-[var(--text-muted)] tabular-nums">
        <span>运行 {{ formatUptime(health?.uptimeMs) }}</span>
        <span class="text-[var(--border-strong)]">|</span>
        <span class="font-medium text-[var(--text-secondary)]">触发阈值 ≥ {{ summary?.minQueueSize ?? 1 }} 条</span>
      </div>
    </section>

    <!-- 行动待办告警条（仅存在待处理项时显现） -->
    <section
      v-if="summary && (summary.pendingReleases > 0 || summary.needsHumanIssues > 0 || summary.rollbackCount24h > 0 || summary.debouncingIssues > 0)"
      class="flex flex-wrap items-center gap-2.5"
    >
      <button
        v-if="summary.pendingReleases > 0"
        type="button"
        class="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[var(--warning-soft)] border border-[var(--warning)]/25 text-[var(--warning)] text-xs font-semibold hover:brightness-95 transition cursor-pointer"
        @click="store.navigateTo('releases')"
      >
        <Layers class="w-3.5 h-3.5" />
        {{ summary.pendingReleases }} 个候选脚本待审发布
        <ArrowUpRight class="w-3.5 h-3.5" />
      </button>
      <button
        v-if="summary.needsHumanIssues > 0"
        type="button"
        class="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[var(--danger-soft)] border border-[var(--danger)]/25 text-[var(--danger)] text-xs font-semibold hover:brightness-95 transition cursor-pointer"
        @click="store.navigateTo('repair')"
      >
        <AlertTriangle class="w-3.5 h-3.5" />
        {{ summary.needsHumanIssues }} 条工单需人工介入
        <ArrowUpRight class="w-3.5 h-3.5" />
      </button>
      <button
        v-if="summary.debouncingIssues > 0"
        type="button"
        class="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent)] text-xs font-semibold hover:brightness-95 transition cursor-pointer"
        @click="store.navigateTo('repair')"
      >
        <Flame class="w-3.5 h-3.5" />
        {{ summary.debouncingIssues }} 条单样本工单短防抖倒计时中
        <ArrowUpRight class="w-3.5 h-3.5" />
      </button>
      <button
        v-if="summary.rollbackCount24h > 0"
        type="button"
        class="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[var(--danger-soft)] border border-[var(--danger)]/30 text-[var(--danger)] text-xs font-semibold cursor-pointer"
        @click="store.navigateTo('releases')"
      >
        <ShieldAlert class="w-3.5 h-3.5" />
        近 24h 触发 {{ summary.rollbackCount24h }} 次自动回滚/熔断
      </button>
    </section>

    <!-- 统一 hairline 网格 KPI 指标带（告别 6 张孤立重复小卡片） -->
    <section class="surface-card rounded-2xl overflow-hidden">
      <div class="grid grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6 divide-y sm:divide-y-0 sm:divide-x divide-[var(--border-subtle)]">
        <div class="p-4 lg:p-5">
          <div class="text-xs text-[var(--text-muted)] font-medium">解析成功率</div>
          <div class="mt-1.5 text-2xl font-bold tracking-tight tabular-nums text-[var(--text-primary)]">
            {{ formatPercent(summary?.successRate) }}
          </div>
          <div class="mt-1 text-[11px] text-[var(--text-muted)] tabular-nums">
            成功 {{ formatNumber(summary?.successSessions) }} / {{ formatNumber(summary?.totalSessions) }}
          </div>
        </div>

        <div class="p-4 lg:p-5">
          <div class="text-xs text-[var(--text-muted)] font-medium">活跃修复工单</div>
          <div class="mt-1.5 text-2xl font-bold tracking-tight tabular-nums text-[var(--text-primary)]">
            {{ formatNumber(summary?.openIssues) }}
          </div>
          <div class="mt-1 text-[11px] text-[var(--text-muted)] tabular-nums">
            运行中 {{ summary?.runningJobs ?? 0 }} · 退避 {{ summary?.backoffIssues ?? 0 }}
          </div>
        </div>

        <div class="p-4 lg:p-5">
          <div class="text-xs text-[var(--text-muted)] font-medium">灰度 / 全量轨道</div>
          <div class="mt-1.5 text-2xl font-bold tracking-tight tabular-nums text-[var(--text-primary)]">
            {{ summary?.canaryReleases ?? 0 }}
            <span class="text-sm font-medium text-[var(--text-muted)]">/ {{ summary?.activeReleases ?? 0 }}</span>
          </div>
          <div class="mt-1 text-[11px] text-[var(--accent)] font-medium tabular-nums">
            自动校推 {{ summary?.autoPublishedReleases ?? 0 }} 个
          </div>
        </div>

        <div class="p-4 lg:p-5">
          <div class="text-xs text-[var(--text-muted)] font-medium">客户端 7 日异常率</div>
          <div
            class="mt-1.5 text-2xl font-bold tracking-tight tabular-nums"
            :class="activationBadRate >= 0.3 ? 'text-[var(--danger)]' : 'text-[var(--success)]'"
          >
            {{ formatPercent(activationBadRate) }}
          </div>
          <div class="mt-1 text-[11px] text-[var(--text-muted)] tabular-nums">
            激活 {{ formatNumber(data?.activationSummary?.activated) }} · 隔离 {{ formatNumber(data?.activationSummary?.quarantined) }}
          </div>
        </div>

        <div class="p-4 lg:p-5">
          <div class="text-xs text-[var(--text-muted)] font-medium">黄金回归基线</div>
          <div class="mt-1.5 text-2xl font-bold tracking-tight tabular-nums text-[var(--text-primary)]">
            {{ formatNumber(summary?.goldenSampleCount) }}
          </div>
          <div class="mt-1 text-[11px] text-[var(--text-muted)]">启用中的标准样本</div>
        </div>

        <div class="p-4 lg:p-5">
          <div class="text-xs text-[var(--text-muted)] font-medium">今日 LLM 消耗</div>
          <div class="mt-1.5 text-2xl font-bold tracking-tight tabular-nums text-[var(--text-primary)]">
            {{ formatNumber(summary?.todayLlmCalls) }}
            <span class="text-xs font-normal text-[var(--text-muted)]">次</span>
          </div>
          <div class="mt-1 text-[11px] text-[var(--text-muted)] tabular-nums truncate">
            {{ formatNumber(summary?.todayLlmTokens) }} tok · ¥{{ Number(summary?.todayLlmCost || 0).toFixed(3) }}
            <span v-if="(summary?.dailyLlmBudget || 0) > 0"> / ¥{{ summary?.dailyLlmBudget }}</span>
          </div>
        </div>
      </div>
    </section>

    <!-- 交互式云端自愈闭环拓扑图（diagram-design + archify） -->
    <RepairPipelineDiagram :summary="summary" :activation-bad-rate="activationBadRate" />

    <!-- 7 日交互式 SVG 复合趋势图 + 教务系统分布 -->
    <section class="grid grid-cols-1 lg:grid-cols-12 gap-5">
      <div class="surface-card rounded-2xl p-5 lg:col-span-8 flex flex-col justify-between">
        <div class="flex flex-wrap items-start justify-between gap-3 mb-4">
          <div>
            <h3 class="section-title">近 7 日解析会话与成功率趋势</h3>
            <p class="section-subtitle mt-0.5">柱高表示当日导入量，折线追踪实时解析成功率</p>
          </div>

          <!-- 悬停动态读数条 -->
          <div v-if="focusedDay" class="flex flex-wrap items-center gap-3 text-xs tabular-nums bg-[var(--bg-subtle)] border border-[var(--border-subtle)] rounded-lg px-3 py-1.5">
            <span class="font-mono font-semibold text-[var(--text-primary)]">{{ focusedDay.date }}</span>
            <span class="text-[var(--success)]">成功 {{ focusedDay.success }}</span>
            <span class="text-[var(--danger)]">失败 {{ focusedDay.failure }}</span>
            <span class="font-semibold text-[var(--accent)]">成功率 {{ formatPercent(focusedDay.successRate) }}</span>
          </div>
        </div>

        <div v-if="chartPoints.length" class="w-full overflow-x-auto">
          <svg viewBox="0 0 640 198" class="w-full min-w-[480px] h-auto" role="img" aria-label="近 7 日解析趋势图">
            <!-- 水平网格标尺 -->
            <g stroke="var(--border-subtle)" stroke-width="1">
              <line x1="36" y1="26" x2="616" y2="26" stroke-dasharray="3 3" />
              <line x1="36" y1="73" x2="616" y2="73" stroke-dasharray="3 3" />
              <line x1="36" y1="120" x2="616" y2="120" stroke-dasharray="3 3" />
              <line x1="36" y1="166" x2="616" y2="166" />
            </g>
            <!-- 右侧成功率刻度 -->
            <g fill="var(--text-muted)" font-size="10" font-family="monospace">
              <text x="6" y="30">100%</text>
              <text x="12" y="124">33%</text>
              <text x="18" y="170">0%</text>
            </g>

            <!-- 每日堆叠柱（成功 + 失败） -->
            <g v-for="pt in chartPoints" :key="pt.date">
              <!-- 交互感应热区 -->
              <rect
                :x="pt.cx - 34"
                y="14"
                width="68"
                height="168"
                rx="6"
                :fill="hoveredDayIdx === pt.idx ? 'var(--accent-soft)' : 'transparent'"
                class="cursor-pointer transition-colors"
                @mouseenter="hoveredDayIdx = pt.idx"
                @mouseleave="hoveredDayIdx = null"
              />
              <!-- 失败柱 -->
              <rect
                v-if="pt.failureH > 0"
                :x="pt.barX"
                :y="pt.failureY"
                :width="pt.barW"
                :height="pt.failureH"
                rx="4"
                fill="var(--danger)"
                fill-opacity="0.72"
                class="pointer-events-none"
              />
              <!-- 成功柱 -->
              <rect
                v-if="pt.successH > 0"
                :x="pt.barX"
                :y="pt.successY"
                :width="pt.barW"
                :height="pt.successH"
                rx="4"
                fill="var(--success)"
                fill-opacity="0.78"
                class="pointer-events-none"
              />
              <!-- X 轴日期 -->
              <text
                :x="pt.cx"
                y="186"
                text-anchor="middle"
                font-size="11"
                font-family="monospace"
                :fill="hoveredDayIdx === pt.idx ? 'var(--text-primary)' : 'var(--text-muted)'"
                :font-weight="hoveredDayIdx === pt.idx ? '700' : '500'"
                class="pointer-events-none"
              >
                {{ pt.date.slice(5) }}
              </text>
            </g>

            <!-- 成功率折线 -->
            <polyline
              :points="ratePolyline"
              fill="none"
              stroke="var(--accent)"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              class="pointer-events-none"
            />
            <!-- 折线数据点 -->
            <g v-for="pt in chartPoints" :key="`dot-${pt.date}`" class="pointer-events-none">
              <circle
                :cx="pt.cx"
                :cy="pt.rateY"
                :r="hoveredDayIdx === pt.idx ? 5 : 3.5"
                fill="var(--bg-surface)"
                stroke="var(--accent)"
                stroke-width="2"
              />
            </g>
          </svg>
        </div>

        <div v-else class="h-48 flex items-center justify-center text-xs text-[var(--text-muted)]">
          {{ loading ? "正在加载趋势数据…" : "近 7 天暂无客户端解析会话记录" }}
        </div>

        <div class="mt-2 pt-3 border-t border-[var(--border-subtle)] flex items-center gap-4 text-[11px] text-[var(--text-muted)]">
          <span class="inline-flex items-center gap-1.5"><span class="w-2.5 h-2.5 rounded-xs bg-[var(--success)]/80" />成功会话</span>
          <span class="inline-flex items-center gap-1.5"><span class="w-2.5 h-2.5 rounded-xs bg-[var(--danger)]/75" />失败会话</span>
          <span class="inline-flex items-center gap-1.5"><span class="w-3 h-0.5 bg-[var(--accent)]" />成功率曲线</span>
        </div>
      </div>

      <!-- 教务系统分布 -->
      <div class="surface-card rounded-2xl p-5 lg:col-span-4 flex flex-col">
        <div class="mb-4">
          <h3 class="section-title">教务系统解析分布</h3>
          <p class="section-subtitle mt-0.5">按教务厂商统计真实导入成功率</p>
        </div>

        <div v-if="systemEntries.length" class="space-y-3.5 flex-1">
          <div v-for="sys in systemEntries" :key="sys.key" class="space-y-1.5">
            <div class="flex items-center justify-between text-xs">
              <span class="font-medium text-[var(--text-primary)]">{{ sys.label }}</span>
              <span class="text-[var(--text-muted)] tabular-nums">
                <strong class="text-[var(--text-primary)]">{{ formatPercent(sys.successRate) }}</strong>
                <span class="ml-1 text-[11px]">({{ sys.successCount }}/{{ sys.totalCount }})</span>
              </span>
            </div>
            <div class="h-1.5 rounded-full bg-[var(--bg-elevated)] overflow-hidden">
              <div
                class="h-full rounded-full transition-all duration-300"
                :class="sys.successRate >= 0.8 ? 'bg-[var(--success)]' : sys.successRate >= 0.5 ? 'bg-[var(--warning)]' : 'bg-[var(--danger)]'"
                :style="{ width: `${Math.round(sys.successRate * 100)}%` }"
              />
            </div>
          </div>
        </div>
        <div v-else class="flex-1 flex items-center justify-center py-12 text-xs text-[var(--text-muted)]">
          暂无教务系统统计数据
        </div>
      </div>
    </section>

    <!-- 学校统计 + 最近失败 -->
    <section class="grid grid-cols-1 xl:grid-cols-2 gap-5">
      <div class="surface-card rounded-2xl overflow-hidden flex flex-col">
        <div class="px-5 py-4 border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2.5">
          <div>
            <h3 class="section-title">学校维度解析统计</h3>
            <p class="section-subtitle mt-0.5">共 {{ schoolRows.length }} 所上报学校（优先按失败量降序）</p>
          </div>
          <div class="flex items-center gap-2">
            <input v-model="schoolKeyword" type="text" class="input-base text-xs py-1 w-36" placeholder="搜索学校名/ID" />
            <select v-model="systemFilter" class="input-base text-xs py-1">
              <option value="">全部教务</option>
              <option v-for="(label, key) in SYSTEM_TYPE_LABELS" :key="key" :value="key">{{ label }}</option>
            </select>
          </div>
        </div>
        <div class="overflow-x-auto max-h-80">
          <table class="ops-table">
            <thead class="sticky top-0 z-10">
              <tr>
                <th>学校</th>
                <th>教务系统</th>
                <th>成功率</th>
                <th>成功/失败</th>
                <th>最近上报</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in schoolRows.slice(0, 30)" :key="row.schoolId">
                <td>
                  <div class="font-semibold text-[var(--text-primary)]">{{ row.schoolName }}</div>
                  <div class="text-[11px] font-mono text-[var(--text-muted)] truncate max-w-[170px]">{{ row.schoolId }}</div>
                </td>
                <td><span class="badge badge-neutral">{{ SYSTEM_TYPE_LABELS[row.schoolSystemType] || row.schoolSystemType }}</span></td>
                <td class="tabular-nums font-semibold" :class="row.successRate >= 0.8 ? 'text-[var(--success)]' : 'text-[var(--warning)]'">
                  {{ formatPercent(row.successRate) }}
                </td>
                <td class="tabular-nums text-[var(--text-secondary)]">{{ row.successCount }} / {{ row.failureCount }}</td>
                <td class="text-[var(--text-muted)] tabular-nums text-[11px]">{{ formatTime(row.updatedAt) }}</td>
              </tr>
              <tr v-if="!schoolRows.length">
                <td colspan="5" class="py-10 text-center text-[var(--text-muted)]">暂无匹配的学校统计记录</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div class="surface-card rounded-2xl overflow-hidden flex flex-col">
        <div class="px-5 py-4 border-b border-[var(--border-subtle)]">
          <h3 class="section-title">最近失败上报</h3>
          <p class="section-subtitle mt-0.5">直达关联工单，快速查看脱敏样本与沙箱复现</p>
        </div>
        <div class="overflow-x-auto max-h-80">
          <table class="ops-table">
            <thead class="sticky top-0 z-10">
              <tr>
                <th>学校 / 脚本</th>
                <th>失败域</th>
                <th>时间</th>
                <th class="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="fail in data?.failures || []" :key="fail.sessionId">
                <td>
                  <div class="font-semibold text-[var(--text-primary)]">{{ fail.schoolName }}</div>
                  <div class="text-[11px] font-mono text-[var(--text-muted)]">{{ fail.scriptName }} · {{ fail.failureType }}</div>
                </td>
                <td><span class="badge badge-warning">{{ fail.repairDomain || fail.failureType }}</span></td>
                <td class="text-[var(--text-muted)] tabular-nums text-[11px]">{{ formatTime(fail.ts) }}</td>
                <td class="text-right">
                  <button
                    v-if="fail.issueId"
                    type="button"
                    class="text-[var(--accent)] hover:underline font-semibold text-xs cursor-pointer"
                    @click="store.openIssue(fail.issueId)"
                  >
                    查看工单 →
                  </button>
                  <span v-else class="text-[var(--text-muted)]">-</span>
                </td>
              </tr>
              <tr v-if="!(data?.failures || []).length">
                <td colspan="4" class="py-10 text-center text-[var(--text-muted)]">暂无失败记录</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- 客户端脚本拉取统计 -->
    <section class="surface-card rounded-2xl overflow-hidden">
      <div class="px-5 py-4 border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 class="section-title">客户端脚本拉取统计</h3>
          <p class="section-subtitle mt-0.5">观测云端分发（/api/v1/script_pull）、本地缓存与内置 Assets 命中占比</p>
        </div>
      </div>
      <div class="overflow-x-auto">
        <table class="ops-table">
          <thead>
            <tr>
              <th>脚本名称</th>
              <th>分类</th>
              <th>总拉取</th>
              <th>云端拉取</th>
              <th>本地/内置</th>
              <th>云端占比</th>
              <th>最近活跃</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="pull in data?.scriptPulls || []" :key="`${pull.category}-${pull.scriptName}`">
              <td class="font-mono font-semibold text-[var(--text-primary)]">{{ pull.scriptName }}</td>
              <td><span class="badge badge-neutral">{{ pull.category }}</span></td>
              <td class="tabular-nums">{{ formatNumber(pull.totalPulls) }}</td>
              <td class="tabular-nums font-medium text-[var(--accent)]">{{ formatNumber(pull.cloudPulls) }}</td>
              <td class="tabular-nums text-[var(--text-secondary)]">{{ formatNumber(pull.localPulls) }}</td>
              <td class="tabular-nums">
                <div class="inline-flex items-center gap-2">
                  <div class="w-14 h-1.5 rounded-full bg-[var(--bg-elevated)] overflow-hidden">
                    <div class="h-full bg-[var(--accent)] rounded-full" :style="{ width: `${Math.round(pull.cloudRatio * 100)}%` }" />
                  </div>
                  <span>{{ formatPercent(pull.cloudRatio) }}</span>
                </div>
              </td>
              <td class="text-[var(--text-muted)] tabular-nums text-[11px]">{{ formatTime(pull.updatedAt) }}</td>
            </tr>
            <tr v-if="!(data?.scriptPulls || []).length">
              <td colspan="7" class="py-10 text-center text-[var(--text-muted)]">暂无客户端脚本拉取上报数据</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>
