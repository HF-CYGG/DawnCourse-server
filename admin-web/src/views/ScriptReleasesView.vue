<script setup lang="ts">
/**
 * 视图说明：脚本发布与 Diff 评审台。
 * 包含：轨道统计速览条、发布轨道（质量分精密条 / 自动校内灰度标记 / 四模式 Diff / 校级升系统 / 黄金回归 / 熔断巡检）、
 * 候选脚本上传、客户端激活指标监控。
 */
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import {
  ArrowUpCircle,
  CheckCircle2,
  Code2,
  FlaskConical,
  PowerOff,
  Rocket,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Upload,
  X
} from "lucide-vue-next";
import CodeDiffViewer from "@/components/CodeDiffViewer.vue";
import { useAdminStore } from "@/composables/useAdminStore";
import { adminApi } from "@/services/api";
import type { ScriptReleaseItem } from "@/types/admin";
import { formatTime, RELEASE_STAGE_LABELS, SYSTEM_TYPE_LABELS } from "@/utils/format";

const store = useAdminStore();
const subTab = ref<"releases" | "upload" | "activation">("releases");
const releases = ref<ScriptReleaseItem[]>([]);
const activationList = ref<any[]>([]);
const loading = ref(true);

const filterSystem = ref("");
const filterScope = ref("");
const filterStage = ref("");

// 代码评审弹窗
const inspectModal = ref(false);
const inspectLoading = ref(false);
const inspectData = ref<any>(null);

// 灰度放量弹窗
const canaryModal = ref<ScriptReleaseItem | null>(null);
const canaryPercent = ref(100);
const canaryAckNoBaseline = ref(true);

// 上传候选表单
const uploadForm = ref({
  name: "",
  category: "parsers",
  targetType: "parser",
  scopeKind: "school",
  scopeId: "",
  schoolSystemType: "ZF",
  content: "",
  changelog: "",
  testSchoolId: "",
  pageStage: "timetable",
  manualValidationResult: "",
  manualValidationPassed: false
});
const uploading = ref(false);

const stageStats = computed(() => {
  let active = 0;
  let canary = 0;
  let pending = 0;
  let risky = 0;
  for (const r of releases.value) {
    if (r.releaseStage === "active") active += 1;
    if (r.releaseStage === "canary") canary += 1;
    if (r.releaseStage === "pending") pending += 1;
    if ((r.activation?.failed || 0) + (r.activation?.quarantined || 0) > 0) risky += 1;
  }
  return { active, canary, pending, risky };
});

const filteredReleases = computed(() =>
  releases.value.filter((item) => {
    if (filterSystem.value && item.schoolSystemType !== filterSystem.value) return false;
    if (filterScope.value && item.scopeKind !== filterScope.value) return false;
    if (filterStage.value && item.releaseStage !== filterStage.value) return false;
    return true;
  })
);

function toggleStageFilter(stage: string) {
  filterStage.value = filterStage.value === stage ? "" : stage;
}

async function load() {
  loading.value = true;
  try {
    const [relRes, actRes] = await Promise.all([adminApi.listReleases(), adminApi.activationMetrics()]);
    releases.value = relRes.list || [];
    activationList.value = actRes.list || [];
  } catch (err: any) {
    store.pushToast("加载脚本发布列表失败", "error", err?.message || String(err));
  } finally {
    loading.value = false;
  }
}

async function openInspect(release: ScriptReleaseItem) {
  inspectModal.value = true;
  inspectLoading.value = true;
  inspectData.value = null;
  try {
    inspectData.value = await adminApi.releaseDetail(release.releaseId);
  } catch (err: any) {
    store.pushToast("加载脚本详情失败", "error", err?.message || String(err));
    inspectModal.value = false;
  } finally {
    inspectLoading.value = false;
  }
}

function openCanaryDialog(release: ScriptReleaseItem) {
  canaryModal.value = release;
  canaryPercent.value = release.scopeKind === "school" ? 100 : 20;
  canaryAckNoBaseline.value = !release.requiresBaselineAck;
}

async function confirmCanaryPublish() {
  const rel = canaryModal.value;
  if (!rel) return;
  try {
    await adminApi.publishRelease({
      releaseId: rel.releaseId,
      stage: "canary",
      rolloutPercent: canaryPercent.value,
      acknowledgeNoBaseline: rel.requiresBaselineAck ? canaryAckNoBaseline.value : false,
      allowFullSchoolCanary: rel.scopeKind === "school"
    });
    canaryModal.value = null;
    store.pushToast("灰度发布成功", "success", `${rel.name} v${rel.version} 已放量 ${canaryPercent.value}%`);
    await load();
  } catch (err: any) {
    store.pushToast("灰度发布失败", "error", err?.message || String(err));
  }
}

async function publishActive(rel: ScriptReleaseItem) {
  const needsAck = rel.requiresBaselineAck;
  const confirmMsg = needsAck
    ? `版本 ${rel.name} v${rel.version} 当前无黄金回归基线（no_baseline），确认直接发布为全量生效吗？`
    : `确认将 ${rel.name} v${rel.version}（${rel.scopeKind === "school" ? `校级:${rel.scopeId}` : rel.scopeKind}）发布为全量生效？`;
  if (!window.confirm(confirmMsg)) return;
  try {
    await adminApi.publishRelease({
      releaseId: rel.releaseId,
      stage: "active",
      rolloutPercent: 100,
      acknowledgeNoBaseline: needsAck
    });
    store.pushToast("全量发布成功", "success", `${rel.name} v${rel.version}`);
    await load();
  } catch (err: any) {
    store.pushToast("全量发布失败", "error", err?.message || String(err));
  }
}

async function handleRollback(rel: ScriptReleaseItem) {
  if (!window.confirm(`确认回滚 ${rel.name} v${rel.version} 并恢复父版本 v${rel.rollbackTargetVersion}？`)) return;
  try {
    await adminApi.rollbackRelease(rel.releaseId);
    store.pushToast("已回滚至父版本", "warning", `${rel.name} -> v${rel.rollbackTargetVersion}`);
    await load();
  } catch (err: any) {
    store.pushToast("回滚失败", "error", err?.message || String(err));
  }
}

async function handleDisable(rel: ScriptReleaseItem) {
  const reason = window.prompt(`请输入停用（Kill Switch）${rel.name} v${rel.version} 的原因：`, "线上解析异常紧急止损");
  if (!reason?.trim()) return;
  try {
    await adminApi.disableRelease(rel.releaseId, reason.trim());
    store.pushToast("已触发 Kill Switch 停用", "warning", rel.releaseId);
    await load();
  } catch (err: any) {
    store.pushToast("停用失败", "error", err?.message || String(err));
  }
}

async function handleRunGolden(rel: ScriptReleaseItem) {
  try {
    const res = await adminApi.runReleaseGolden(rel.releaseId);
    store.pushToast(
      `黄金回归完成（${res.passedCount}/${res.total}）`,
      res.validationStatus === "passed" ? "success" : "warning",
      `状态更新为 ${res.validationStatus}`
    );
    await load();
  } catch (err: any) {
    store.pushToast("执行黄金回归失败", "error", err?.message || String(err));
  }
}

async function handlePromoteSystem(rel: ScriptReleaseItem) {
  if (!window.confirm(`确认将校级脚本 ${rel.name} v${rel.version} 复制为 ${rel.schoolSystemType} 系统通用待审候选？`)) return;
  try {
    const res = await adminApi.promoteReleaseToSystem(rel.releaseId);
    store.pushToast("已生成系统通用候选", "success", `新版本 ${res.releaseId}，请先跑黄金回归后再发布`);
    await load();
  } catch (err: any) {
    store.pushToast("提升失败", "error", err?.message || String(err));
  }
}

async function handleAutoRollbackSweep() {
  try {
    const res = await adminApi.runAutoRollbackSweep();
    store.pushToast("自动熔断巡检完成", "info", `扫描 ${res.checked} 个版本，自动止损 ${res.rolledBack} 个`);
    await load();
  } catch (err: any) {
    store.pushToast("巡检失败", "error", err?.message || String(err));
  }
}

function handleFileSelect(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  uploadForm.value.name = file.name;
  const reader = new FileReader();
  reader.onload = () => {
    uploadForm.value.content = String(reader.result || "");
  };
  reader.readAsText(file, "utf-8");
}

async function submitUpload() {
  uploading.value = true;
  try {
    const res = await adminApi.uploadScript(uploadForm.value);
    store.pushToast("候选脚本创建成功", "success", `${res.scriptKey} v${res.version} (${res.validationStatus})`);
    subTab.value = "releases";
    await load();
  } catch (err: any) {
    store.pushToast("上传验证失败", "error", err?.message || String(err));
  } finally {
    uploading.value = false;
  }
}

const unsub = store.onLiveEvent((evt) => {
  if (evt.type === "release.changed" || evt.type === "rollback.triggered") void load();
});

watch(() => store.refreshTick.value, () => void load());
onMounted(() => void load());
onUnmounted(() => unsub());
</script>

<template>
  <div class="space-y-5">
    <!-- 顶部切换与自动熔断巡检 -->
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="segmented-control">
        <button
          v-for="tab in [
            { key: 'releases', label: `发布轨道 (${releases.length})` },
            { key: 'upload', label: '上传候选脚本' },
            { key: 'activation', label: `客户端激活指标 (${activationList.length})` }
          ]"
          :key="tab.key"
          type="button"
          class="segmented-item"
          :data-active="subTab === tab.key"
          @click="subTab = tab.key as any"
        >
          {{ tab.label }}
        </button>
      </div>
      <button type="button" class="btn-secondary text-xs" @click="handleAutoRollbackSweep">
        <ShieldAlert class="w-3.5 h-3.5 text-[var(--danger)]" /> 执行自动熔断巡检
      </button>
    </div>

    <!-- 子视图 1：发布轨道 -->
    <template v-if="subTab === 'releases'">
      <!-- 4 格轨道速览筛选带 -->
      <section class="surface-card rounded-2xl overflow-hidden">
        <div class="grid grid-cols-2 lg:grid-cols-4 divide-x divide-[var(--border-subtle)]">
          <button
            type="button"
            class="p-4 text-left transition-colors cursor-pointer"
            :class="filterStage === 'active' ? 'bg-[var(--success-soft)]/60' : 'hover:bg-[var(--bg-subtle)]'"
            @click="toggleStageFilter('active')"
          >
            <div class="text-[11px] font-medium text-[var(--text-muted)]">全量生效</div>
            <div class="mt-1 text-xl font-bold tabular-nums text-[var(--success)]">{{ stageStats.active }}</div>
          </button>
          <button
            type="button"
            class="p-4 text-left transition-colors cursor-pointer"
            :class="filterStage === 'canary' ? 'bg-[var(--accent-soft)]/70' : 'hover:bg-[var(--bg-subtle)]'"
            @click="toggleStageFilter('canary')"
          >
            <div class="text-[11px] font-medium text-[var(--text-muted)]">灰度放量中</div>
            <div class="mt-1 text-xl font-bold tabular-nums text-[var(--accent)]">{{ stageStats.canary }}</div>
          </button>
          <button
            type="button"
            class="p-4 text-left transition-colors cursor-pointer"
            :class="filterStage === 'pending' ? 'bg-[var(--warning-soft)]/70' : 'hover:bg-[var(--bg-subtle)]'"
            @click="toggleStageFilter('pending')"
          >
            <div class="text-[11px] font-medium text-[var(--text-muted)]">待审候选</div>
            <div class="mt-1 text-xl font-bold tabular-nums text-[var(--warning)]">{{ stageStats.pending }}</div>
          </button>
          <div class="p-4 text-left">
            <div class="text-[11px] font-medium text-[var(--text-muted)]">存在客户端异常版本</div>
            <div class="mt-1 text-xl font-bold tabular-nums" :class="stageStats.risky > 0 ? 'text-[var(--danger)]' : 'text-[var(--text-primary)]'">
              {{ stageStats.risky }}
            </div>
          </div>
        </div>
      </section>

      <!-- 筛选条 -->
      <section class="surface-card rounded-xl px-4 py-3 flex flex-wrap items-center gap-2.5">
        <select v-model="filterSystem" class="input-base text-xs">
          <option value="">全部教务系统</option>
          <option v-for="(label, key) in SYSTEM_TYPE_LABELS" :key="key" :value="key">{{ label }}</option>
        </select>
        <select v-model="filterScope" class="input-base text-xs">
          <option value="">全部作用域</option>
          <option value="school">学校专属（隔离）</option>
          <option value="system">系统通用</option>
          <option value="global">全局运行时</option>
        </select>
        <select v-model="filterStage" class="input-base text-xs">
          <option value="">全部阶段</option>
          <option v-for="(label, key) in RELEASE_STAGE_LABELS" :key="key" :value="key">{{ label }}</option>
        </select>
        <span class="text-xs text-[var(--text-muted)] ml-auto tabular-nums">共 {{ filteredReleases.length }} 个版本</span>
      </section>

      <!-- 发布列表 -->
      <section class="surface-card rounded-2xl overflow-hidden">
        <div class="overflow-x-auto">
          <table class="ops-table">
            <thead>
              <tr>
                <th>脚本与作用域轨道</th>
                <th>版本 / 阶段</th>
                <th>质量分 / 回归基线</th>
                <th>客户端激活健康</th>
                <th class="text-right">治理操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="rel in filteredReleases" :key="rel.releaseId">
                <td>
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="font-mono font-semibold text-[13px] text-[var(--text-primary)]">{{ rel.name }}</span>
                    <span class="badge" :class="rel.scopeKind === 'school' ? 'badge-accent' : 'badge-neutral'">
                      {{ rel.scopeKind === "school" ? `校级:${rel.scopeId}` : rel.scopeKind === "system" ? `系统:${rel.scopeId}` : "全局" }}
                    </span>
                    <span v-if="rel.autoPublished" class="badge badge-info">自动校推</span>
                  </div>
                  <div class="mt-1 text-[11px] text-[var(--text-muted)] font-mono truncate max-w-md">{{ rel.releaseId }} · {{ rel.scriptKey }}</div>
                </td>
                <td>
                  <div class="flex items-center gap-1.5">
                    <span class="font-bold tabular-nums text-[var(--text-primary)]">v{{ rel.version }}</span>
                    <span
                      class="badge"
                      :class="
                        rel.releaseStage === 'active'
                          ? 'badge-success'
                          : rel.releaseStage === 'canary'
                            ? 'badge-accent'
                            : rel.releaseStage === 'pending'
                              ? 'badge-warning'
                              : 'badge-danger'
                      "
                    >
                      {{ RELEASE_STAGE_LABELS[rel.releaseStage] || rel.releaseStage }}
                      <template v-if="rel.releaseStage === 'canary'"> {{ rel.rolloutPercent }}%</template>
                    </span>
                  </div>
                  <div class="mt-1 text-[11px] text-[var(--text-muted)] tabular-nums">{{ formatTime(rel.updatedAt) }}</div>
                </td>
                <td>
                  <div class="space-y-1.5">
                    <div class="flex items-center gap-1.5">
                      <span
                        v-if="rel.qualityScore > 0"
                        class="badge tabular-nums"
                        :class="rel.qualityScore >= 85 ? 'badge-success' : rel.qualityScore >= 70 ? 'badge-info' : 'badge-warning'"
                      >
                        {{ rel.qualityScore }} 分
                      </span>
                      <span
                        class="badge"
                        :class="rel.validationStatus === 'passed' ? 'badge-success' : rel.validationStatus === 'no_baseline' ? 'badge-warning' : 'badge-danger'"
                      >
                        {{ rel.validationStatus === "passed" ? "回归通过" : rel.validationStatus === "no_baseline" ? "无基线" : rel.validationStatus }}
                      </span>
                    </div>
                    <div v-if="rel.qualityScore > 0" class="w-24 h-1 rounded-full bg-[var(--bg-elevated)] overflow-hidden">
                      <div
                        class="h-full rounded-full"
                        :class="rel.qualityScore >= 85 ? 'bg-[var(--success)]' : rel.qualityScore >= 70 ? 'bg-[var(--accent)]' : 'bg-[var(--warning)]'"
                        :style="{ width: `${Math.min(100, rel.qualityScore)}%` }"
                      />
                    </div>
                  </div>
                </td>
                <td class="tabular-nums">
                  <div class="text-[var(--success)] font-medium">激活 {{ rel.activation.activated }} · 试跑 {{ rel.activation.trialPassed }}</div>
                  <div class="text-[11px]" :class="rel.activation.failed + rel.activation.quarantined > 0 ? 'text-[var(--danger)] font-semibold' : 'text-[var(--text-muted)]'">
                    失败 {{ rel.activation.failed }} · 隔离 {{ rel.activation.quarantined }} · 回滚 {{ rel.activation.rolledBack }}
                  </div>
                </td>
                <td class="text-right">
                  <div class="inline-flex flex-wrap justify-end gap-1.5">
                    <button type="button" class="btn-secondary text-xs py-1 px-2" @click="openInspect(rel)">
                      <Code2 class="w-3.5 h-3.5" /> Diff
                    </button>
                    <button type="button" class="btn-secondary text-xs py-1 px-2" @click="handleRunGolden(rel)">
                      <Sparkles class="w-3.5 h-3.5 text-[var(--warning)]" /> 回归
                    </button>
                    <button
                      v-if="rel.releaseStage === 'pending' || rel.releaseStage === 'canary'"
                      type="button"
                      class="btn-secondary text-xs py-1 px-2"
                      @click="openCanaryDialog(rel)"
                    >
                      <Rocket class="w-3.5 h-3.5 text-[var(--accent)]" /> 灰度
                    </button>
                    <button
                      v-if="rel.releaseStage === 'pending' || rel.releaseStage === 'canary'"
                      type="button"
                      class="btn-primary text-xs py-1 px-2"
                      @click="publishActive(rel)"
                    >
                      <CheckCircle2 class="w-3.5 h-3.5" /> 全量
                    </button>
                    <button
                      v-if="rel.scopeKind === 'school' && (rel.releaseStage === 'canary' || rel.releaseStage === 'active')"
                      type="button"
                      class="btn-secondary text-xs py-1 px-2"
                      title="提升为系统通用轨道候选"
                      @click="handlePromoteSystem(rel)"
                    >
                      <ArrowUpCircle class="w-3.5 h-3.5 text-[var(--success)]" /> 升系统
                    </button>
                    <button
                      v-if="rel.rollbackAvailable && (rel.releaseStage === 'active' || rel.releaseStage === 'canary')"
                      type="button"
                      class="btn-secondary text-xs py-1 px-2"
                      @click="handleRollback(rel)"
                    >
                      <RotateCcw class="w-3.5 h-3.5" /> 回滚
                    </button>
                    <button
                      v-if="rel.releaseStage === 'active' || rel.releaseStage === 'canary'"
                      type="button"
                      class="btn-danger text-xs py-1 px-2"
                      @click="handleDisable(rel)"
                    >
                      <PowerOff class="w-3.5 h-3.5" /> 停用
                    </button>
                  </div>
                </td>
              </tr>
              <tr v-if="!filteredReleases.length">
                <td colspan="5" class="py-14 text-center text-[var(--text-muted)]">
                  {{ loading ? "加载发布记录…" : "暂无符合条件的脚本发布版本" }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>

    <!-- 子视图 2：上传候选脚本 -->
    <section v-else-if="subTab === 'upload'" class="surface-card rounded-2xl p-6 max-w-3xl">
      <h3 class="section-title">上传新候选脚本（含静态门禁与 RSA 自动签名）</h3>
      <p class="section-subtitle mt-1 mb-5">支持直接选择 .js 文件或粘贴代码；系统会自动校验语法、入口函数与安全 API。</p>
      <form class="space-y-4 text-xs" @submit.prevent="submitUpload">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">选择 .js 文件（可选）</label>
            <input type="file" accept=".js,text/javascript" class="input-base w-full" @change="handleFileSelect" />
          </div>
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">脚本文件名（*.js）</label>
            <input v-model="uploadForm.name" type="text" required class="input-base w-full font-mono" placeholder="如 zhengfang.js" />
          </div>
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">分类</label>
            <select v-model="uploadForm.category" class="input-base w-full">
              <option value="parsers">parsers（课表解析器）</option>
              <option value="js">js（WebView 导航/学期脚本）</option>
            </select>
          </div>
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">目标类型</label>
            <select v-model="uploadForm.targetType" class="input-base w-full">
              <option value="parser">parser</option>
              <option value="navigation">navigation</option>
              <option value="term_extractor">term_extractor</option>
            </select>
          </div>
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">发布作用域</label>
            <select v-model="uploadForm.scopeKind" class="input-base w-full">
              <option value="school">school（仅特定学校生效）</option>
              <option value="system">system（整套教务系统通用）</option>
            </select>
          </div>
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">作用域 ID</label>
            <input v-model="uploadForm.scopeId" type="text" required class="input-base w-full" placeholder="学校 ID 或系统标识（如 ZF）" />
          </div>
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">教务系统</label>
            <select v-model="uploadForm.schoolSystemType" class="input-base w-full">
              <option v-for="(label, key) in SYSTEM_TYPE_LABELS" :key="key" :value="key">{{ label }}</option>
            </select>
          </div>
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">变更说明</label>
            <input v-model="uploadForm.changelog" type="text" required class="input-base w-full" placeholder="简要描述本次修复内容" />
          </div>
        </div>

        <div v-if="uploadForm.category === 'js'" class="grid grid-cols-1 md:grid-cols-3 gap-3 p-3.5 rounded-xl surface-subtle">
          <input v-model="uploadForm.testSchoolId" type="text" class="input-base" placeholder="测试学校 ID（必填）" />
          <input v-model="uploadForm.pageStage" type="text" class="input-base" placeholder="验证阶段（如 login/timetable）" />
          <input v-model="uploadForm.manualValidationResult" type="text" class="input-base" placeholder="人工真机验证结果（必填）" />
          <label class="flex items-center gap-2 md:col-span-3 cursor-pointer">
            <input v-model="uploadForm.manualValidationPassed" type="checkbox" />
            <span>确认已在真机测试学校验证通过</span>
          </label>
        </div>

        <div>
          <label class="block font-semibold text-[var(--text-secondary)] mb-1">脚本源码（UTF-8）</label>
          <textarea v-model="uploadForm.content" rows="10" required class="input-base w-full code-font text-xs" placeholder="粘贴或通过上方选择 .js 文件载入…" />
        </div>

        <button type="submit" class="btn-primary" :disabled="uploading">
          <Upload class="w-4 h-4" />
          {{ uploading ? "正在校验并创建候选…" : "校验并创建待审候选" }}
        </button>
      </form>
    </section>

    <!-- 子视图 3：客户端激活指标 -->
    <section v-else class="surface-card rounded-2xl overflow-hidden">
      <div class="overflow-x-auto">
        <table class="ops-table">
          <thead>
            <tr>
              <th>日期</th>
              <th>脚本 / Release</th>
              <th>学校 / 系统</th>
              <th>事件类型</th>
              <th>错误码</th>
              <th>次数</th>
              <th>最近上报</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(m, idx) in activationList" :key="idx">
              <td class="tabular-nums font-mono text-[11px]">{{ String(m.metric_date || "").slice(0, 10) }}</td>
              <td class="font-mono">{{ m.name }} · {{ m.release_id }}</td>
              <td>{{ m.school_id || "-" }} ({{ m.school_system_type }})</td>
              <td>
                <span
                  class="badge"
                  :class="
                    m.event_type === 'activated' || m.event_type === 'trial_passed'
                      ? 'badge-success'
                      : m.event_type === 'verified'
                        ? 'badge-info'
                        : 'badge-danger'
                  "
                >
                  {{ m.event_type }}
                </span>
              </td>
              <td class="font-mono text-[var(--danger)]">{{ m.error_code || "-" }}</td>
              <td class="tabular-nums font-semibold">{{ m.event_count }}</td>
              <td class="text-[var(--text-muted)] tabular-nums text-[11px]">{{ formatTime(m.last_event_at) }}</td>
            </tr>
            <tr v-if="!activationList.length">
              <td colspan="7" class="py-12 text-center text-[var(--text-muted)]">暂无客户端激活事件上报</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 代码 Diff 与版本详情抽屉弹窗 -->
    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="inspectModal"
          class="fixed inset-0 z-50 bg-black/55 backdrop-blur-[3px] flex items-center justify-center p-4"
          @click.self="inspectModal = false"
        >
          <div class="bg-[var(--bg-surface)] border border-[var(--border-strong)] rounded-2xl w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden" style="box-shadow: var(--shadow-float)">
            <div class="flex items-center justify-between px-5 py-4 border-b border-[var(--border-subtle)]">
              <div>
                <h3 class="text-base font-bold">
                  {{ inspectData?.release?.name || "脚本评审" }} v{{ inspectData?.release?.version || "-" }}
                </h3>
                <p class="text-xs text-[var(--text-muted)] font-mono mt-0.5">
                  {{ inspectData?.release?.scriptKey }} · SHA256 {{ String(inspectData?.release?.sha256 || "").slice(0, 16) }}
                </p>
              </div>
              <div class="flex items-center gap-2">
                <button
                  v-if="inspectData?.content"
                  type="button"
                  class="btn-secondary text-xs"
                  @click="
                    inspectModal = false;
                    store.openInSandbox({
                      scriptContent: inspectData.content,
                      scriptName: inspectData.release.name,
                      category: inspectData.release.category,
                      targetType: inspectData.release.targetType
                    });
                  "
                >
                  <FlaskConical class="w-3.5 h-3.5 text-[var(--accent)]" /> 载入沙箱试跑
                </button>
                <button type="button" class="btn-secondary p-1.5" aria-label="关闭弹窗" @click="inspectModal = false">
                  <X class="w-4 h-4" />
                </button>
              </div>
            </div>

            <div class="p-5 overflow-y-auto space-y-4">
              <div v-if="inspectLoading" class="py-16 text-center text-xs text-[var(--text-muted)]">正在加载源码与历史审计…</div>
              <template v-else-if="inspectData">
                <div v-if="inspectData.validationReport?.quality" class="surface-subtle rounded-xl p-3.5 text-xs flex flex-wrap items-center gap-3">
                  <span class="badge badge-accent tabular-nums">质量分 {{ inspectData.validationReport.quality.score }}/100</span>
                  <span class="text-[var(--text-secondary)]">{{ inspectData.validationReport.quality.summary }}</span>
                </div>
                <CodeDiffViewer
                  :old-code="inspectData.parentContent || ''"
                  :new-code="inspectData.content || ''"
                  :old-label="`父版本 v${inspectData.release.parentVersion || 0}`"
                  :new-label="`当前版本 v${inspectData.release.version}`"
                />
              </template>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>

    <!-- 灰度放量配置弹窗 -->
    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="canaryModal"
          class="fixed inset-0 z-50 bg-black/50 backdrop-blur-[3px] flex items-center justify-center p-4"
          @click.self="canaryModal = null"
        >
          <div class="bg-[var(--bg-surface)] border border-[var(--border-strong)] rounded-2xl p-6 w-full max-w-md space-y-4" style="box-shadow: var(--shadow-float)">
            <div>
              <h3 class="text-base font-bold">配置灰度发布</h3>
              <p class="text-xs text-[var(--text-muted)] mt-1">
                版本：<b class="text-[var(--text-primary)]">{{ canaryModal.name }} v{{ canaryModal.version }}</b>（{{ canaryModal.scopeKind === "school" ? `校级专属：${canaryModal.scopeId}` : "系统通用" }}）
              </p>
            </div>
            <div class="space-y-2.5 surface-subtle rounded-xl p-3.5">
              <div class="flex justify-between text-xs">
                <span class="font-semibold">放量比例</span>
                <span class="font-bold text-[var(--accent)] tabular-nums">{{ canaryPercent }}%</span>
              </div>
              <input
                v-model.number="canaryPercent"
                type="range"
                min="1"
                :max="canaryModal.scopeKind === 'school' ? 100 : 99"
                class="w-full accent-[var(--accent)]"
              />
              <div class="flex justify-between text-[10px] font-mono text-[var(--text-muted)]">
                <span>1%</span>
                <span>25%</span>
                <span>50%</span>
                <span>{{ canaryModal.scopeKind === "school" ? "100%" : "99%" }}</span>
              </div>
              <p class="text-[11px] text-[var(--text-muted)] leading-relaxed">
                {{ canaryModal.scopeKind === "school" ? "起步阶段校级轨道支持 100% 直接推送本校测试，并由自动回滚守护兜底。" : "系统通用轨道灰度上限 99%，验证稳定后再升全量。" }}
              </p>
            </div>
            <label v-if="canaryModal.requiresBaselineAck" class="flex items-start gap-2 text-xs text-[var(--warning)] cursor-pointer">
              <input v-model="canaryAckNoBaseline" type="checkbox" class="mt-0.5" />
              <span>我已知晓该版本暂无黄金回归用例（no_baseline），确认放行至灰度测试</span>
            </label>
            <div class="flex justify-end gap-2 pt-2">
              <button type="button" class="btn-secondary" @click="canaryModal = null">取消</button>
              <button type="button" class="btn-primary" @click="confirmCanaryPublish">确认推送灰度</button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>
