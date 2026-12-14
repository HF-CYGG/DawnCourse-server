<script setup lang="ts">
/**
 * 组件说明：编辑级交互式云端自愈闭环拓扑图。
 * 融合 diagram-design 的无重阴影 hairline 精密排版与 archify 的可探索节点路径追踪：
 * 直观展示「单条上报 → 分类门禁 → 短防抖 → LLM+沙箱评分 → 自动校内灰度 → 回滚守护」实时指标，
 * 支持悬停追踪上下游链路、键盘聚焦与点击直达对应工作台。
 */
import { computed, ref } from "vue";
import { ArrowRight, ExternalLink } from "lucide-vue-next";
import { useAdminStore } from "@/composables/useAdminStore";
import type { AdminDashboardData, AdminViewKey } from "@/types/admin";
import { formatNumber, formatPercent } from "@/utils/format";

const props = defineProps<{
  summary?: AdminDashboardData["summary"];
  activationBadRate: number;
}>();

const store = useAdminStore();
const activeNodeId = ref<string | null>(null);

interface PipelineNode {
  id: string;
  step: string;
  title: string;
  metric: string;
  sub: string;
  detail: string;
  target: AdminViewKey;
  targetLabel: string;
  tone: "neutral" | "accent" | "success" | "warning" | "danger";
}

const nodes = computed<PipelineNode[]>(() => {
  const s = props.summary;
  const minQueue = s?.minQueueSize ?? 1;
  const openIssues = s?.openIssues ?? 0;
  const debouncing = s?.debouncingIssues ?? 0;
  const runningJobs = s?.runningJobs ?? 0;
  const canary = s?.canaryReleases ?? 0;
  const active = s?.activeReleases ?? 0;
  const autoPub = s?.autoPublishedReleases ?? 0;
  const rollbacks = s?.rollbackCount24h ?? 0;

  return [
    {
      id: "ingest",
      step: "01",
      title: "客户端上报",
      metric: formatPercent(s?.successRate),
      sub: `${formatNumber(s?.totalSessions)} 次会话`,
      detail: "客户端解析失败或触发本地熔断后，携带授权脱敏 HTML 样本上报至服务端。",
      target: "schools",
      targetLabel: "查看学校与指纹",
      tone: (s?.successRate ?? 1) >= 0.8 ? "success" : "warning"
    },
    {
      id: "classify",
      step: "02",
      title: "分类与去重",
      metric: `${formatNumber(openIssues)} 工单`,
      sub: `需人工 ${s?.needsHumanIssues ?? 0}`,
      detail: "识别教务系统与问题域，过滤登录/验证码/空白页误报，归并同校同脚本工单。",
      target: "repair",
      targetLabel: "进入修复工单",
      tone: (s?.needsHumanIssues ?? 0) > 0 ? "warning" : "neutral"
    },
    {
      id: "debounce",
      step: "03",
      title: "单条短防抖",
      metric: `≥ ${minQueue} 条即修`,
      sub: debouncing > 0 ? `${debouncing} 条倒计时中` : "空闲待命",
      detail: "1 条有效脱敏上报即进入 15 秒短防抖合并窗口，到期必触发修复且锁定校级隔离。",
      target: "config",
      targetLabel: "调整触发阈值",
      tone: debouncing > 0 ? "accent" : "neutral"
    },
    {
      id: "sandbox",
      step: "04",
      title: "修复与质量分",
      metric: runningJobs > 0 ? `${runningJobs} 运行中` : `${s?.goldenSampleCount ?? 0} 黄金基线`,
      sub: "隔离 Runner 验算",
      detail: "LLM 生成修复补丁并在隔离沙箱执行，按课名/节次/周次/地点/教师/重复率综合打分。",
      target: "sandbox",
      targetLabel: "打开沙箱调试台",
      tone: runningJobs > 0 ? "accent" : "neutral"
    },
    {
      id: "canary",
      step: "05",
      title: "自动校内灰度",
      metric: `${canary} 灰度 / ${active} 全量`,
      sub: `自动校推 ${autoPub} 个`,
      detail: "质量分达标且通过静态门禁后，自动签名推送至该校灰度轨道（起步期默认 100% 校内直推）。",
      target: "releases",
      targetLabel: "管理脚本发布",
      tone: canary > 0 || autoPub > 0 ? "accent" : "success"
    },
    {
      id: "guard",
      step: "06",
      title: "自动熔断守护",
      metric: formatPercent(props.activationBadRate),
      sub: rollbacks > 0 ? `24h 熔断 ${rollbacks} 次` : "24h 零熔断",
      detail: "持续监测客户端激活失败、隔离与回滚率，异常超线立即自动回退父版本或触发 Kill Switch。",
      target: "releases",
      targetLabel: "查看激活与巡检",
      tone: rollbacks > 0 || props.activationBadRate >= 0.3 ? "danger" : "success"
    }
  ];
});

const activeNode = computed(() => nodes.value.find((n) => n.id === activeNodeId.value) || null);
const activeIdx = computed(() => nodes.value.findIndex((n) => n.id === activeNodeId.value));

function isEdgeHighlighted(edgeIndex: number): boolean {
  if (activeIdx.value < 0) return false;
  return edgeIndex === activeIdx.value - 1 || edgeIndex === activeIdx.value;
}

function toneDotClass(tone: PipelineNode["tone"]): string {
  if (tone === "success") return "bg-[var(--success)]";
  if (tone === "warning") return "bg-[var(--warning)]";
  if (tone === "danger") return "bg-[var(--danger)]";
  if (tone === "accent") return "bg-[var(--accent)]";
  return "bg-[var(--text-muted)]";
}

function openTarget(view: AdminViewKey) {
  store.navigateTo(view);
}
</script>

<template>
  <section class="surface-card rounded-2xl overflow-hidden">
    <!-- 顶部编辑风格标题条 -->
    <div class="px-5 py-3.5 border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2.5">
        <h3 class="section-title">云端脚本自愈闭环架构</h3>
        <span class="badge badge-accent">单条上报即修 · 校级隔离</span>
      </div>
      <div class="text-[11px] text-[var(--text-muted)]">
        悬停节点追踪数据流 · 点击直达对应工作台
      </div>
    </div>

    <!-- 画布区（带极淡点阵与水平闭环拓扑） -->
    <div class="p-5 bg-[var(--bg-subtle)]/65 bg-dot-grid space-y-4">
      <!-- 6 节点自适应连线流 -->
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6 gap-3 relative">
        <div
          v-for="(node, idx) in nodes"
          :key="node.id"
          class="relative flex items-stretch"
        >
          <button
            type="button"
            class="group w-full text-left rounded-xl p-3.5 bg-[var(--bg-surface)] border transition-all cursor-pointer flex flex-col justify-between"
            :class="
              activeNodeId === node.id
                ? 'border-[var(--accent)] ring-2 ring-[var(--accent-soft)] -translate-y-0.5'
                : activeNodeId && Math.abs(activeIdx - idx) === 1
                  ? 'border-[var(--accent-border)]'
                  : 'border-[var(--border-strong)]/70 hover:border-[var(--accent-border)]'
            "
            @mouseenter="activeNodeId = node.id"
            @mouseleave="activeNodeId = null"
            @focus="activeNodeId = node.id"
            @blur="activeNodeId = null"
            @click="openTarget(node.target)"
          >
            <div>
              <div class="flex items-center justify-between gap-2">
                <span class="font-mono text-[10px] font-semibold text-[var(--text-muted)]">{{ node.step }}</span>
                <span class="w-2 h-2 rounded-full" :class="toneDotClass(node.tone)" />
              </div>
              <div class="mt-2 text-xs font-semibold text-[var(--text-secondary)]">{{ node.title }}</div>
              <div class="mt-1 text-[15px] font-bold tracking-tight tabular-nums text-[var(--text-primary)]">
                {{ node.metric }}
              </div>
            </div>
            <div class="mt-3 pt-2 border-t border-[var(--border-subtle)] flex items-center justify-between gap-1 text-[11px] text-[var(--text-muted)]">
              <span class="truncate">{{ node.sub }}</span>
              <ExternalLink class="w-3 h-3 shrink-0 opacity-0 group-hover:opacity-100 text-[var(--accent)] transition-opacity" />
            </div>
          </button>

          <!-- 桌面宽屏节点间连接箭头指示 -->
          <div
            v-if="idx < nodes.length - 1"
            class="hidden 2xl:flex items-center justify-center w-3 -mr-3 z-10 pointer-events-none"
            aria-hidden="true"
          >
            <ArrowRight
              class="w-3.5 h-3.5 transition-colors"
              :class="isEdgeHighlighted(idx) ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]/60'"
            />
          </div>
        </div>
      </div>

      <!-- 底部精细 SVG 回环反馈轨道 + 当前悬停节点说明 -->
      <div class="flex flex-col md:flex-row md:items-center justify-between gap-3 pt-1">
        <div class="flex items-center gap-2.5 min-w-0 text-xs">
          <svg viewBox="0 0 64 16" class="w-12 h-3.5 shrink-0 text-[var(--accent)]" fill="none" aria-hidden="true">
            <path
              d="M2 8 H56"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-dasharray="4 4"
              class="animate-flow-dash"
            />
            <path d="M52 4 L58 8 L52 12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <p class="m-0 text-[var(--text-secondary)] truncate" :title="activeNode?.detail">
            <template v-if="activeNode">
              <strong class="text-[var(--text-primary)]">{{ activeNode.step }} {{ activeNode.title }}：</strong>
              {{ activeNode.detail }}
            </template>
            <template v-else>
              闭环反馈：客户端异常遥测实时回流至自动熔断守护，异常超线自动止损并触发二次修复。
            </template>
          </p>
        </div>

        <button
          v-if="activeNode"
          type="button"
          class="text-xs font-semibold text-[var(--accent)] hover:underline shrink-0 cursor-pointer self-start md:self-auto"
          @click="openTarget(activeNode.target)"
        >
          {{ activeNode.targetLabel }} →
        </button>
      </div>
    </div>
  </section>
</template>
