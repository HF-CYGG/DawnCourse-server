<script setup lang="ts">
/**
 * 视图说明：学校档案与教务指纹路由管理。
 * 展示所有上报学校健康度（含 183 天 stale 标识）、通用/校级覆盖情况、
 * 脚本绑定配置与一键冷启动生成校级脚本。
 */
import { computed, onMounted, ref, watch } from "vue";
import { Building2, Link2, Sparkles, Unlink, Zap } from "lucide-vue-next";
import { useAdminStore } from "@/composables/useAdminStore";
import { adminApi } from "@/services/api";
import type { SchoolGovernanceItem } from "@/types/admin";
import { formatTime, HEALTH_BADGE_LABELS, SYSTEM_TYPE_LABELS } from "@/utils/format";

const store = useAdminStore();
const loading = ref(true);
const schools = ref<SchoolGovernanceItem[]>([]);
const releases = ref<any[]>([]);
const keyword = ref("");
const healthFilter = ref("");

const bindingTarget = ref<SchoolGovernanceItem | null>(null);
const bindingReleaseId = ref("");
const bindingPriority = ref(100);

const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  return schools.value.filter((item) => {
    if (healthFilter.value && item.healthBadge !== healthFilter.value) return false;
    if (kw && !`${item.schoolId} ${item.schoolName} ${item.sourceHosts.join(" ")}`.toLowerCase().includes(kw)) return false;
    return true;
  });
});

async function load() {
  loading.value = true;
  try {
    const [schoolRes, relRes] = await Promise.all([adminApi.listSchools(), adminApi.listReleases()]);
    schools.value = schoolRes.list || [];
    releases.value = (relRes.list || []).filter((r: any) => ["active", "canary"].includes(r.releaseStage));
  } catch (err: any) {
    store.pushToast("加载学校档案失败", "error", err?.message || String(err));
  } finally {
    loading.value = false;
  }
}

async function triggerColdStart(school: SchoolGovernanceItem) {
  try {
    const res = await adminApi.coldStartSchoolRepair(school.schoolId);
    store.pushToast("已发起校级冷启动生成", "success", `工单 ${res.issueId} / 作业 ${res.jobId}`);
    if (res.issueId) store.openIssue(res.issueId);
  } catch (err: any) {
    store.pushToast("发起冷启动失败", "error", err?.message || String(err));
  }
}

function openBindModal(school: SchoolGovernanceItem) {
  bindingTarget.value = school;
  bindingReleaseId.value = school.binding?.releaseId || school.schoolRelease?.releaseId || releases.value[0]?.releaseId || "";
  bindingPriority.value = school.binding?.priority || 100;
}

async function submitBinding() {
  const target = bindingTarget.value;
  if (!target || !bindingReleaseId.value) return;
  const rel = releases.value.find((r) => r.releaseId === bindingReleaseId.value);
  try {
    await adminApi.createSchoolBinding(target.schoolId, {
      schoolName: target.schoolName,
      schoolSystemType: target.schoolSystemType,
      scriptId: rel?.scriptId || "parsers.zhengfang",
      releaseId: bindingReleaseId.value,
      priority: bindingPriority.value
    });
    bindingTarget.value = null;
    store.pushToast("学校脚本绑定已生效", "success", target.schoolName);
    await load();
  } catch (err: any) {
    store.pushToast("绑定失败", "error", err?.message || String(err));
  }
}

async function removeBinding(school: SchoolGovernanceItem) {
  if (!school.binding) return;
  try {
    await adminApi.deleteSchoolBinding(school.schoolId, school.binding.bindingId);
    store.pushToast("已移除学校脚本绑定", "info", school.schoolName);
    await load();
  } catch (err: any) {
    store.pushToast("移除失败", "error", err?.message || String(err));
  }
}

watch(() => store.refreshTick.value, () => void load());
onMounted(() => void load());
</script>

<template>
  <div class="space-y-5">
    <section class="surface-card rounded-xl px-4 py-3 flex flex-wrap items-center gap-2.5">
      <Building2 class="w-4 h-4 text-[var(--accent)]" />
      <input v-model="keyword" type="text" class="input-base text-xs w-60" placeholder="搜索学校名称 / ID / 教务域名" />
      <select v-model="healthFilter" class="input-base text-xs">
        <option value="">全部健康状态</option>
        <option v-for="(meta, key) in HEALTH_BADGE_LABELS" :key="key" :value="key">{{ meta.label }}</option>
      </select>
      <span class="text-xs text-[var(--text-muted)] ml-auto tabular-nums">共 {{ filtered.length }} 所学校</span>
    </section>

    <section class="surface-card rounded-2xl overflow-hidden">
      <div class="overflow-x-auto">
        <table class="ops-table">
          <thead>
            <tr>
              <th>学校与教务域名</th>
              <th>教务系统</th>
              <th>健康度</th>
              <th>样本 / 开放工单</th>
              <th>脚本覆盖与绑定</th>
              <th class="text-right">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in filtered" :key="s.schoolId">
              <td>
                <div class="font-semibold text-[13px] text-[var(--text-primary)]">{{ s.schoolName }}</div>
                <div class="text-[11px] text-[var(--text-muted)] font-mono">{{ s.schoolId }}</div>
                <div v-if="s.sourceHosts.length" class="text-[11px] text-[var(--text-muted)] truncate max-w-xs">
                  {{ s.sourceHosts.join(", ") }}
                </div>
              </td>
              <td>
                <span class="badge badge-neutral">{{ SYSTEM_TYPE_LABELS[s.schoolSystemType] || s.schoolSystemType }}</span>
              </td>
              <td>
                <span class="badge" :class="HEALTH_BADGE_LABELS[s.healthBadge]?.cls || 'badge-neutral'">
                  {{ HEALTH_BADGE_LABELS[s.healthBadge]?.label || s.healthBadge }}
                </span>
                <div class="text-[11px] text-[var(--text-muted)] mt-1 tabular-nums">
                  {{ s.lastVerifiedAt ? `验证于 ${formatTime(s.lastVerifiedAt)}` : "尚未验证" }}
                </div>
              </td>
              <td class="tabular-nums">
                <div>样本 <b>{{ s.sampleCount }}</b> 条</div>
                <div class="text-[11px]" :class="s.openIssueCount > 0 ? 'text-[var(--warning)] font-semibold' : 'text-[var(--text-muted)]'">
                  开放工单 {{ s.openIssueCount }}
                </div>
              </td>
              <td class="space-y-1">
                <div v-if="s.schoolRelease">
                  <span class="badge badge-accent">校级 {{ s.schoolRelease.name }} v{{ s.schoolRelease.version }} ({{ s.schoolRelease.stage }})</span>
                </div>
                <div v-else-if="s.genericRelease" class="text-[var(--text-secondary)] font-mono text-[11px]">
                  通用 {{ s.genericRelease.name }} v{{ s.genericRelease.version }}
                </div>
                <div v-else class="text-[var(--danger)] font-medium">无可用解析脚本</div>
                <div v-if="s.binding" class="text-[11px] text-[var(--success)] font-mono">
                  固定绑定：{{ s.binding.releaseId || s.binding.scriptId }} (P{{ s.binding.priority }})
                </div>
              </td>
              <td class="text-right">
                <div class="inline-flex flex-wrap justify-end gap-1.5">
                  <button
                    v-if="s.sampleCount > 0"
                    type="button"
                    class="btn-primary text-xs py-1 px-2.5"
                    @click="triggerColdStart(s)"
                  >
                    <Zap class="w-3.5 h-3.5" /> 冷启动生成
                  </button>
                  <button type="button" class="btn-secondary text-xs py-1 px-2.5" @click="openBindModal(s)">
                    <Link2 class="w-3.5 h-3.5" /> 绑定脚本
                  </button>
                  <button v-if="s.binding" type="button" class="btn-danger text-xs py-1 px-2" title="移除绑定" @click="removeBinding(s)">
                    <Unlink class="w-3.5 h-3.5" />
                  </button>
                  <button
                    v-if="s.createdFromIssueId"
                    type="button"
                    class="btn-secondary text-xs py-1 px-2"
                    @click="store.openIssue(s.createdFromIssueId)"
                  >
                    <Sparkles class="w-3.5 h-3.5" /> 工单
                  </button>
                </div>
              </td>
            </tr>
            <tr v-if="!filtered.length">
              <td colspan="6" class="py-12 text-center text-[var(--text-muted)]">
                {{ loading ? "加载学校档案…" : "暂无上报学校档案" }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 绑定脚本弹窗 -->
    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="bindingTarget"
          class="fixed inset-0 z-50 bg-black/50 backdrop-blur-[3px] flex items-center justify-center p-4"
          @click.self="bindingTarget = null"
        >
          <div class="bg-[var(--bg-surface)] border border-[var(--border-strong)] rounded-2xl p-6 w-full max-w-md space-y-4 text-xs" style="box-shadow: var(--shadow-float)">
            <div>
              <h3 class="text-base font-bold">绑定学校专属脚本</h3>
              <p class="text-[var(--text-muted)] mt-1">学校：<b class="text-[var(--text-primary)]">{{ bindingTarget.schoolName }}</b>（{{ bindingTarget.schoolId }}）</p>
            </div>
            <div>
              <label class="block font-semibold text-[var(--text-secondary)] mb-1">选择优先下发的线上 Release</label>
              <select v-model="bindingReleaseId" class="input-base w-full">
                <option v-for="r in releases" :key="r.releaseId" :value="r.releaseId">
                  {{ r.name }} v{{ r.version }} [{{ r.scopeKind }}:{{ r.scopeId || "-" }}] ({{ r.releaseStage }})
                </option>
              </select>
            </div>
            <div>
              <label class="block font-semibold text-[var(--text-secondary)] mb-1">优先级（数值越大越优先）</label>
              <input v-model.number="bindingPriority" type="number" min="1" max="1000" class="input-base w-full" />
            </div>
            <div class="flex justify-end gap-2 pt-2">
              <button type="button" class="btn-secondary" @click="bindingTarget = null">取消</button>
              <button type="button" class="btn-primary" @click="submitBinding">保存绑定</button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>
