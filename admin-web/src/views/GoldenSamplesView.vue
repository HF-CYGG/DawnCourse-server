<script setup lang="ts">
/**
 * 视图说明：黄金回归用例库（repair_golden_samples）。
 * 展示各线上脚本的基线覆盖率与进度条，支持新增、启停、删除与一键送沙箱测试，彻底消灭 no_baseline 盲区。
 */
import { computed, onMounted, ref, watch } from "vue";
import { FlaskConical, Plus, Power, Sparkles, Trash2 } from "lucide-vue-next";
import { useAdminStore } from "@/composables/useAdminStore";
import { adminApi } from "@/services/api";
import type { GoldenSampleItem } from "@/types/admin";
import { formatTime, SYSTEM_TYPE_LABELS } from "@/utils/format";

const store = useAdminStore();
const loading = ref(true);
const list = ref<GoldenSampleItem[]>([]);
const coverage = ref<Array<{ scriptId: string; name: string; category: string; goldenCount: number }>>([]);
const filterScript = ref("");

const createModal = ref(false);
const createForm = ref({
  scriptName: "zhengfang.js",
  category: "parsers",
  targetType: "parser",
  schoolId: "",
  schoolSystemType: "ZF",
  minResultCount: 1,
  sanitizedContent: ""
});

const coverageRate = computed(() => {
  if (!coverage.value.length) return 0;
  const covered = coverage.value.filter((c) => c.goldenCount > 0).length;
  return Math.round((covered / coverage.value.length) * 100);
});

async function load() {
  loading.value = true;
  try {
    const res = await adminApi.listGoldenSamples(filterScript.value);
    list.value = res.list || [];
    coverage.value = res.coverage || [];
  } catch (err: any) {
    store.pushToast("加载黄金用例失败", "error", err?.message || String(err));
  } finally {
    loading.value = false;
  }
}

async function handleToggle(item: GoldenSampleItem) {
  try {
    await adminApi.toggleGoldenSample(item.goldenId, !item.enabled);
    store.pushToast(item.enabled ? "已停用用例" : "已启用用例", "info", item.goldenId);
    await load();
  } catch (err: any) {
    store.pushToast("切换状态失败", "error", err?.message || String(err));
  }
}

async function handleDelete(item: GoldenSampleItem) {
  if (!window.confirm(`确认删除黄金回归用例 ${item.goldenId}？`)) return;
  try {
    await adminApi.deleteGoldenSample(item.goldenId);
    store.pushToast("已删除黄金用例", "info");
    await load();
  } catch (err: any) {
    store.pushToast("删除失败", "error", err?.message || String(err));
  }
}

async function submitCreate() {
  try {
    await adminApi.createGoldenSample(createForm.value);
    createModal.value = false;
    createForm.value.sanitizedContent = "";
    store.pushToast("黄金回归用例已入库", "success");
    await load();
  } catch (err: any) {
    store.pushToast("创建失败", "error", err?.message || String(err));
  }
}

watch(() => store.refreshTick.value, () => void load());
onMounted(() => void load());
</script>

<template>
  <div class="space-y-5">
    <!-- 覆盖率矩阵 -->
    <section class="surface-card rounded-2xl p-5 space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div class="flex items-center gap-2.5">
            <h3 class="section-title">线上脚本黄金基线覆盖率</h3>
            <span class="badge badge-accent tabular-nums">{{ coverageRate }}% 已覆盖</span>
          </div>
          <p class="section-subtitle mt-0.5">标红脚本当前为 0 黄金用例，建议优先从工单脱敏样本中升格入库</p>
        </div>
        <button type="button" class="btn-primary text-xs" @click="createModal = true">
          <Plus class="w-4 h-4" /> 新增黄金用例
        </button>
      </div>

      <div class="h-1.5 rounded-full bg-[var(--bg-elevated)] overflow-hidden">
        <div class="h-full rounded-full bg-[var(--success)] transition-all duration-300" :style="{ width: `${coverageRate}%` }" />
      </div>

      <div class="flex flex-wrap gap-2">
        <button
          type="button"
          class="badge cursor-pointer transition"
          :class="!filterScript ? 'badge-accent' : 'badge-neutral hover:border-[var(--border-strong)]'"
          @click="filterScript = ''; load()"
        >
          全部脚本 ({{ list.length }})
        </button>
        <button
          v-for="cov in coverage"
          :key="cov.scriptId"
          type="button"
          class="badge cursor-pointer transition"
          :class="filterScript === cov.scriptId ? 'badge-accent' : cov.goldenCount === 0 ? 'badge-danger' : 'badge-success'"
          @click="filterScript = cov.scriptId; load()"
        >
          <Sparkles class="w-3 h-3" /> {{ cov.name }} ({{ cov.goldenCount }})
        </button>
      </div>
    </section>

    <!-- 黄金用例卡片网格 -->
    <section class="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div v-for="item in list" :key="item.goldenId" class="surface-card rounded-2xl overflow-hidden flex flex-col text-xs">
        <div class="p-4 flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="font-mono font-bold text-[13px] text-[var(--text-primary)]">{{ item.name }}</span>
              <span class="badge" :class="item.enabled ? 'badge-success' : 'badge-neutral'">{{ item.enabled ? "启用中" : "已停用" }}</span>
              <span class="badge badge-info tabular-nums">至少 {{ item.minResultCount }} 门课</span>
            </div>
            <div class="mt-1.5 text-[11px] text-[var(--text-muted)] truncate">
              {{ item.goldenId }} · {{ item.schoolId || "通用" }} · {{ SYSTEM_TYPE_LABELS[item.schoolSystemType] || item.schoolSystemType || "任意系统" }} · {{ formatTime(item.createdAt) }}
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              class="btn-secondary text-xs py-1 px-2"
              title="在沙箱中试跑"
              @click="
                store.openInSandbox({
                  goldenId: item.goldenId,
                  scriptName: item.name,
                  category: item.category,
                  targetType: item.targetType,
                  sampleLabel: `黄金用例 ${item.goldenId}`
                })
              "
            >
              <FlaskConical class="w-3.5 h-3.5 text-[var(--accent)]" />
            </button>
            <button type="button" class="btn-secondary text-xs py-1 px-2" :title="item.enabled ? '停用' : '启用'" @click="handleToggle(item)">
              <Power class="w-3.5 h-3.5" />
            </button>
            <button type="button" class="btn-danger text-xs py-1 px-2" title="删除用例" @click="handleDelete(item)">
              <Trash2 class="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
        <pre class="code-font text-[11px] bg-[var(--bg-code)] text-slate-300 border-t border-[var(--border-code)] p-3.5 max-h-32 overflow-auto whitespace-pre-wrap break-all m-0">{{ item.preview }}</pre>
      </div>
      <div v-if="!list.length" class="surface-card rounded-2xl p-12 text-center text-xs text-[var(--text-muted)] lg:col-span-2">
        {{ loading ? "加载黄金用例中…" : "暂无黄金回归用例，可在修复工单或沙箱调试台一键沉淀" }}
      </div>
    </section>

    <!-- 新增弹窗 -->
    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="createModal"
          class="fixed inset-0 z-50 bg-black/50 backdrop-blur-[3px] flex items-center justify-center p-4"
          @click.self="createModal = false"
        >
          <div class="bg-[var(--bg-surface)] border border-[var(--border-strong)] rounded-2xl p-6 w-full max-w-xl space-y-4 text-xs" style="box-shadow: var(--shadow-float)">
            <h3 class="text-base font-bold">新增黄金回归用例</h3>
            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="block font-semibold text-[var(--text-secondary)] mb-1">脚本名</label>
                <input v-model="createForm.scriptName" type="text" class="input-base w-full font-mono" />
              </div>
              <div>
                <label class="block font-semibold text-[var(--text-secondary)] mb-1">教务系统</label>
                <select v-model="createForm.schoolSystemType" class="input-base w-full">
                  <option v-for="(label, key) in SYSTEM_TYPE_LABELS" :key="key" :value="key">{{ label }}</option>
                </select>
              </div>
              <div>
                <label class="block font-semibold text-[var(--text-secondary)] mb-1">学校 ID（可选）</label>
                <input v-model="createForm.schoolId" type="text" class="input-base w-full" placeholder="留空表示系统通用基线" />
              </div>
              <div>
                <label class="block font-semibold text-[var(--text-secondary)] mb-1">最低产出课程数</label>
                <input v-model.number="createForm.minResultCount" type="number" min="1" class="input-base w-full" />
              </div>
            </div>
            <div>
              <label class="block font-semibold text-[var(--text-secondary)] mb-1">脱敏样本正文</label>
              <textarea v-model="createForm.sanitizedContent" rows="8" class="input-base w-full code-font text-xs" placeholder="粘贴脱敏后的课表 HTML / JSON…" />
            </div>
            <div class="flex justify-end gap-2">
              <button type="button" class="btn-secondary" @click="createModal = false">取消</button>
              <button type="button" class="btn-primary" @click="submitCreate">入库</button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>
