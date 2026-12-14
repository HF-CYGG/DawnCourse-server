<script setup lang="ts">
/**
 * 视图说明：在线沙箱调试工作台（Playground）。
 * 采用 IDE 分屏质感布局：左侧为带文件状态头的脚本编辑器与脱敏样本输入区，
 * 右侧提供静态门禁状态、SVG 综合质量分环形仪表盘、6 项字段覆盖率精密条与课程预览表。
 */
import { computed, onMounted, ref, watch } from "vue";
import { AlertTriangle, CheckCircle2, Play, ShieldCheck, Sparkles, Upload } from "lucide-vue-next";
import { useAdminStore } from "@/composables/useAdminStore";
import { adminApi } from "@/services/api";
import { formatDuration, formatPercent } from "@/utils/format";

const store = useAdminStore();
const scriptName = ref("zhengfang.js");
const category = ref("parsers");
const targetType = ref("parser");
const scriptContent = ref(
  `function scheduleHtmlParser(html) {\n  // 在此编写或载入教务解析脚本，点击右侧「沙箱试跑」查看解析结果与质量分\n  return [];\n}\n`
);
const sampleId = ref("");
const goldenId = ref("");
const sampleLabel = ref("");
const customSampleContent = ref("");

const releases = ref<any[]>([]);
const running = ref(false);
const result = ref<any>(null);

const scriptLineCount = computed(() => (scriptContent.value ? scriptContent.value.split("\n").length : 0));
const sampleByteLength = computed(() => customSampleContent.value.length);

/** SVG 环形质量仪表盘弧长计算（半径 38，周长约 238.76） */
const ringCircumference = 2 * Math.PI * 38;
const qualityScore = computed(() => Math.max(0, Math.min(100, Number(result.value?.quality?.score || 0))));
const ringDashOffset = computed(() => ringCircumference * (1 - qualityScore.value / 100));

const qualityDimensions = computed(() => {
  const m = result.value?.quality?.metrics;
  if (!m) return [];
  return [
    { label: "课程名有效", value: m.nameCoverage ?? 0, invert: false },
    { label: "节次/星期合法", value: m.sectionCoverage ?? 0, invert: false },
    { label: "周次范围合法", value: m.weekCoverage ?? 0, invert: false },
    { label: "上课地点完整", value: m.locationCoverage ?? 0, invert: false },
    { label: "任课教师完整", value: m.teacherCoverage ?? 0, invert: false },
    { label: "课程重复率", value: m.duplicateRatio ?? 0, invert: true }
  ];
});

async function loadOptions() {
  try {
    const relRes = await adminApi.listReleases();
    releases.value = (relRes.list || []).slice(0, 60);
  } catch {
    // 忽略次要下拉加载失败
  }
}

async function applyPrefill() {
  const prefill = store.sandboxPrefill.value;
  if (!prefill) return;
  if (prefill.scriptName) scriptName.value = prefill.scriptName;
  if (prefill.category) category.value = prefill.category;
  if (prefill.targetType) targetType.value = prefill.targetType;
  if (prefill.scriptContent) {
    scriptContent.value = prefill.scriptContent;
  } else if (prefill.scriptName) {
    const matched = releases.value.find((r) => r.name === prefill.scriptName && (r.releaseStage === "active" || r.releaseStage === "canary"));
    if (matched) {
      const detail = await adminApi.releaseDetail(matched.releaseId).catch(() => null);
      if (detail?.content) scriptContent.value = detail.content;
    }
  }
  sampleId.value = prefill.sampleId || "";
  goldenId.value = prefill.goldenId || "";
  sampleLabel.value = prefill.sampleLabel || "";
  if (prefill.sampleId) {
    const sampleData = await adminApi.issueSample(prefill.sampleId).catch(() => null);
    if (sampleData?.content) customSampleContent.value = sampleData.content;
  }
  store.sandboxPrefill.value = null;
}

async function loadReleaseScript(releaseId: string) {
  if (!releaseId) return;
  try {
    const detail = await adminApi.releaseDetail(releaseId);
    scriptName.value = detail.release.name;
    category.value = detail.release.category;
    targetType.value = detail.release.targetType;
    scriptContent.value = detail.content || "";
    store.pushToast("已载入脚本源码", "info", `${detail.release.name} v${detail.release.version}`);
  } catch (err: any) {
    store.pushToast("载入脚本失败", "error", err?.message || String(err));
  }
}

async function runPlayground() {
  running.value = true;
  try {
    result.value = await adminApi.runSandbox({
      scriptContent: scriptContent.value,
      sampleId: customSampleContent.value.trim() ? undefined : sampleId.value || undefined,
      goldenId: customSampleContent.value.trim() ? undefined : goldenId.value || undefined,
      sampleContent: customSampleContent.value.trim() || undefined,
      targetType: targetType.value,
      category: category.value,
      scriptName: scriptName.value
    });
  } catch (err: any) {
    store.pushToast("沙箱执行失败", "error", err?.message || String(err));
  } finally {
    running.value = false;
  }
}

async function saveAsGolden() {
  if (!customSampleContent.value.trim() && !sampleId.value) {
    store.pushToast("缺少样本内容", "warning", "请先载入或粘贴脱敏 HTML 样本");
    return;
  }
  try {
    const minCount = Math.max(1, Number(result.value?.report?.resultCount || 1));
    const res = await adminApi.createGoldenSample({
      sampleId: sampleId.value || undefined,
      sanitizedContent: customSampleContent.value.trim() || undefined,
      scriptName: scriptName.value,
      category: category.value,
      targetType: targetType.value,
      minResultCount: minCount
    });
    store.pushToast("已保存为黄金回归用例", "success", `${res.scriptName} · 最低产出 ${minCount} 门课`);
  } catch (err: any) {
    store.pushToast("保存黄金用例失败", "error", err?.message || String(err));
  }
}

async function quickCreateCandidate() {
  const scopeId = window.prompt("请输入目标作用域 ID（学校 ID 或教务系统标识，如 ZF）：", "ZF");
  if (!scopeId?.trim()) return;
  const scopeKind = ["ZF", "QIANGZHI", "KINGOSOFT", "QIDI", "SHUWEI", "URP", "WISEDU"].includes(scopeId.trim().toUpperCase())
    ? "system"
    : "school";
  try {
    const res = await adminApi.uploadScript({
      name: scriptName.value,
      category: category.value,
      targetType: targetType.value,
      scopeKind,
      scopeId: scopeId.trim(),
      schoolSystemType: scopeKind === "system" ? scopeId.trim().toUpperCase() : "UNKNOWN",
      content: scriptContent.value,
      changelog: `Sandbox Playground validated (score=${result.value?.quality?.score ?? 0})`
    });
    store.pushToast("已保存为待审候选版本", "success", `${res.scriptKey} v${res.version}`);
  } catch (err: any) {
    store.pushToast("创建候选失败", "error", err?.message || String(err));
  }
}

watch(() => store.sandboxPrefill.value, () => void applyPrefill());
onMounted(async () => {
  await loadOptions();
  await applyPrefill();
});
</script>

<template>
  <div class="space-y-4">
    <!-- 顶部 IDE 风格控制条 -->
    <section class="surface-card rounded-xl px-4 py-3 flex flex-wrap items-center gap-2.5">
      <select class="input-base text-xs max-w-[230px]" @change="loadReleaseScript(($event.target as HTMLSelectElement).value)">
        <option value="">从线上版本载入脚本…</option>
        <option v-for="r in releases" :key="r.releaseId" :value="r.releaseId">
          {{ r.name }} v{{ r.version }} ({{ r.releaseStage }})
        </option>
      </select>
      <input v-model="scriptName" type="text" class="input-base text-xs font-mono w-40" placeholder="脚本名.js" />
      <select v-model="targetType" class="input-base text-xs">
        <option value="parser">parser（课表解析）</option>
        <option value="navigation">navigation（导航）</option>
        <option value="term_extractor">term_extractor（学期）</option>
      </select>

      <div class="ml-auto flex flex-wrap items-center gap-2">
        <button type="button" class="btn-secondary text-xs" @click="saveAsGolden">
          <Sparkles class="w-3.5 h-3.5 text-[var(--warning)]" /> 样本存为黄金用例
        </button>
        <button type="button" class="btn-secondary text-xs" :disabled="!result?.ok" @click="quickCreateCandidate">
          <Upload class="w-3.5 h-3.5 text-[var(--success)]" /> 存为待审候选
        </button>
        <button type="button" class="btn-primary text-xs" :disabled="running" @click="runPlayground">
          <Play class="w-3.5 h-3.5" /> {{ running ? "沙箱运行中…" : "沙箱试跑" }}
        </button>
      </div>
    </section>

    <!-- 左右分栏：代码编辑器+样本 vs 质量分仪表盘+预览 -->
    <section class="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
      <div class="xl:col-span-7 space-y-4">
        <!-- 脚本编辑器 -->
        <div class="rounded-2xl overflow-hidden border border-[var(--border-code)] bg-[var(--bg-code)]">
          <div class="px-4 py-2.5 bg-[var(--bg-code-header)] border-b border-[var(--border-code)] flex flex-wrap items-center justify-between gap-2 text-xs">
            <div class="flex items-center gap-2">
              <span class="font-mono font-semibold text-slate-100">{{ scriptName || "untitled.js" }}</span>
              <span class="text-[11px] text-slate-500">· 与客户端共用 script_host.js 契约</span>
            </div>
            <span class="text-[11px] font-mono text-slate-500 tabular-nums">{{ scriptLineCount }} 行</span>
          </div>
          <textarea
            v-model="scriptContent"
            rows="17"
            spellcheck="false"
            class="w-full p-4 code-font text-xs leading-[1.6] bg-transparent text-slate-100 outline-none resize-y block"
          />
        </div>

        <!-- 脱敏样本输入 -->
        <div class="rounded-2xl overflow-hidden border border-[var(--border-code)] bg-[var(--bg-code)]">
          <div class="px-4 py-2.5 bg-[var(--bg-code-header)] border-b border-[var(--border-code)] flex flex-wrap items-center justify-between gap-2 text-xs">
            <div class="flex items-center gap-2">
              <span class="font-semibold text-slate-200">脱敏页面样本（HTML / JSON）</span>
              <span v-if="sampleLabel" class="badge badge-info">{{ sampleLabel }}</span>
            </div>
            <span class="text-[11px] font-mono text-slate-500 tabular-nums">{{ sampleByteLength }} 字符</span>
          </div>
          <textarea
            v-model="customSampleContent"
            rows="8"
            spellcheck="false"
            class="w-full p-4 code-font text-xs leading-[1.55] bg-transparent text-slate-300 outline-none resize-y block placeholder:text-slate-600"
            placeholder="从修复工单点击「沙箱调试」将自动载入脱敏样本，或直接粘贴脱敏 HTML…"
          />
        </div>
      </div>

      <div class="xl:col-span-5 space-y-4">
        <!-- 静态门禁与质量分环形仪表盘 -->
        <div class="surface-card rounded-2xl p-5 space-y-4">
          <div class="flex items-center justify-between">
            <h3 class="section-title">静态门禁与解析质量分</h3>
            <span v-if="result?.report" class="text-[11px] font-mono text-[var(--text-muted)] tabular-nums">
              耗时 {{ formatDuration(result.report.durationMs) }}
            </span>
          </div>

          <template v-if="result">
            <div v-if="result.error" class="rounded-xl p-3 bg-[var(--danger-soft)] border border-[var(--danger)]/25 text-xs text-[var(--danger)]">
              {{ result.error }}
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <span class="badge" :class="result.gate?.ok ? 'badge-success' : 'badge-danger'">
                <ShieldCheck class="w-3.5 h-3.5" />
                静态门禁：{{ result.gate?.ok ? "通过" : result.gate?.code }}
              </span>
              <span v-if="result.report" class="badge" :class="result.ok ? 'badge-success' : 'badge-danger'">
                <CheckCircle2 v-if="result.ok" class="w-3.5 h-3.5" />
                <AlertTriangle v-else class="w-3.5 h-3.5" />
                沙箱：{{ result.ok ? `通过 (${result.report.resultCount} 条)` : result.report.errorCode || "失败" }}
              </span>
            </div>

            <div v-if="result.gate?.reasons?.length" class="rounded-xl p-3 bg-[var(--danger-soft)] text-xs text-[var(--danger)] space-y-1">
              <div v-for="(reason, idx) in result.gate.reasons" :key="idx">• {{ reason }}</div>
            </div>

            <div v-if="result.quality" class="surface-subtle rounded-xl p-4 space-y-4">
              <div class="flex items-center gap-4">
                <!-- 精密 SVG 质量分环形仪表 -->
                <div class="relative w-24 h-24 shrink-0">
                  <svg viewBox="0 0 96 96" class="w-24 h-24 -rotate-90" aria-hidden="true">
                    <circle cx="48" cy="48" r="38" fill="none" stroke="var(--border-strong)" stroke-width="7" />
                    <circle
                      cx="48"
                      cy="48"
                      r="38"
                      fill="none"
                      :stroke="result.quality.passed ? 'var(--success)' : 'var(--warning)'"
                      stroke-width="7"
                      stroke-linecap="round"
                      :stroke-dasharray="ringCircumference"
                      :stroke-dashoffset="ringDashOffset"
                      class="transition-all duration-500"
                    />
                  </svg>
                  <div class="absolute inset-0 flex flex-col items-center justify-center">
                    <span class="text-2xl font-bold tabular-nums leading-none">{{ result.quality.score }}</span>
                    <span class="text-[10px] font-semibold text-[var(--text-muted)] mt-1">等级 {{ result.quality.grade }}</span>
                  </div>
                </div>

                <div class="space-y-1.5 min-w-0">
                  <span class="badge" :class="result.quality.passed ? 'badge-success' : 'badge-warning'">
                    {{ result.quality.passed ? "达到自动校内灰度线 (≥70)" : "未达自动灰度线 (<70)" }}
                  </span>
                  <p class="text-xs text-[var(--text-secondary)] leading-relaxed m-0">
                    综合课程名、节次、周次、地点、教师完整度与去重率自动评估。
                  </p>
                </div>
              </div>

              <!-- 6 维字段覆盖率精密进度条 -->
              <div class="grid grid-cols-2 gap-x-4 gap-y-2.5 text-xs">
                <div v-for="dim in qualityDimensions" :key="dim.label" class="space-y-1">
                  <div class="flex items-center justify-between">
                    <span class="text-[11px] text-[var(--text-secondary)]">{{ dim.label }}</span>
                    <span class="font-semibold tabular-nums text-[11px]">{{ formatPercent(dim.value) }}</span>
                  </div>
                  <div class="h-1.5 rounded-full bg-[var(--bg-elevated)] overflow-hidden">
                    <div
                      class="h-full rounded-full transition-all duration-300"
                      :class="
                        dim.invert
                          ? dim.value <= 0.15
                            ? 'bg-[var(--success)]'
                            : 'bg-[var(--danger)]'
                          : dim.value >= 0.8
                            ? 'bg-[var(--success)]'
                            : dim.value >= 0.5
                              ? 'bg-[var(--warning)]'
                              : 'bg-[var(--danger)]'
                      "
                      :style="{ width: `${Math.round(Math.min(1, Math.max(0, dim.value)) * 100)}%` }"
                    />
                  </div>
                </div>
              </div>

              <div v-if="result.quality.warnings?.length" class="pt-2 border-t border-[var(--border-subtle)] text-[11px] text-[var(--warning)] space-y-1">
                <div v-for="(w, idx) in result.quality.warnings" :key="idx">• {{ w }}</div>
              </div>
            </div>
          </template>
          <div v-else class="py-12 text-center text-xs text-[var(--text-muted)] border border-dashed border-[var(--border-strong)] rounded-xl">
            点击上方「沙箱试跑」即可实时校验脚本并生成质量评分
          </div>
        </div>

        <!-- 解析课程预览表 -->
        <div v-if="result?.coursesPreview?.length" class="surface-card rounded-2xl overflow-hidden">
          <div class="px-4 py-3 border-b border-[var(--border-subtle)] flex items-center justify-between">
            <h4 class="text-xs font-semibold">课程解析预览（前 {{ result.coursesPreview.length }} 条）</h4>
          </div>
          <div class="max-h-72 overflow-auto">
            <table class="ops-table">
              <thead class="sticky top-0 z-10">
                <tr>
                  <th>课程</th>
                  <th>时间</th>
                  <th>地点</th>
                  <th>教师</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(c, idx) in result.coursesPreview" :key="idx">
                  <td class="font-medium text-[var(--text-primary)]">{{ c.name || "-" }}</td>
                  <td class="tabular-nums text-[11px]">
                    周{{ c.dayOfWeek ?? c.day ?? "?" }} 第{{ c.startSection ?? (Array.isArray(c.sections) ? c.sections[0] : "?") }}节
                  </td>
                  <td class="text-[var(--text-muted)] text-[11px]">{{ c.location || c.position || "-" }}</td>
                  <td class="text-[var(--text-muted)] text-[11px]">{{ c.teacher || "-" }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- 沙箱控制台日志 -->
        <div v-if="result?.report?.console?.length || result?.report?.errorMessage" class="rounded-2xl overflow-hidden border border-[var(--border-code)] bg-[var(--bg-code)]">
          <div class="px-4 py-2 bg-[var(--bg-code-header)] border-b border-[var(--border-code)] text-[11px] font-mono text-slate-400">
            sandbox-console.log
          </div>
          <pre class="code-font text-[11px] text-slate-300 p-3.5 max-h-40 overflow-auto m-0">{{ [result.report.errorMessage, ...(result.report.console || [])].filter(Boolean).join("\n") }}</pre>
        </div>
      </div>
    </section>
  </div>
</template>
