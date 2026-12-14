<script setup lang="ts">
/**
 * 视图说明：App APK 分发、灰度放量与多镜像线路热切工作台。
 * 统一管理 Stable / Beta 双通道、CNB / GitCode / GitHub 多源优先级热切、
 * 在线直链健康探测（含 ZIP 文件头防登录页拦截检测）以及静态 version.json 兜底同步。
 */
import { computed, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ExternalLink,
  PauseCircle,
  Plus,
  Radio,
  Rocket,
  Save,
  ShieldCheck,
  Smartphone,
  Trash2,
  XCircle
} from "lucide-vue-next";
import { useAdminStore } from "@/composables/useAdminStore";
import { adminApi } from "@/services/api";
import type { AppMirrorItem, AppMirrorProbeResult, AppReleaseItem } from "@/types/admin";
import { formatTime } from "@/utils/format";

const store = useAdminStore();
const loading = ref(false);
const saving = ref(false);
const probing = ref(false);
const channelFilter = ref<"all" | "stable" | "beta">("all");
const releases = ref<AppReleaseItem[]>([]);
const selectedId = ref("");
const summary = ref({
  total: 0,
  activeStableVersion: "",
  canaryStableVersion: "",
  activeBetaVersion: "",
  staticVersionJsonPath: "",
  ciSyncConfigured: false,
  downloadPageUrl: "https://yyh163.xyz/download"
});

const editableMirrors = ref<AppMirrorItem[]>([]);
const mirrorDirty = ref(false);
const probeResults = ref<Record<string, AppMirrorProbeResult>>({});
const rolloutPercentInput = ref(20);

const editorOpen = ref(false);
const editorForm = reactive({
  releaseId: "",
  versionCode: 141,
  versionName: "v2.0.0.00",
  channel: "stable" as "stable" | "beta",
  updateType: "standard" as "standard" | "bugfix" | "security" | "feature" | "major",
  title: "",
  updateContent: "",
  releaseDate: new Date().toISOString().slice(0, 10),
  forceUpdate: false,
  minSupportedVersionCode: 0,
  status: "draft" as "draft" | "canary" | "active" | "paused" | "archived",
  rolloutPercent: 100,
  downloadPageUrl: "https://yyh163.xyz/download",
  universalSha256: "",
  universalFileSize: 0,
  cnbUrl: "",
  gitcodeUrl: "",
  githubUrl: "",
  abiPackagesJson: "{}"
});

const canWrite = computed(() => store.role.value !== "viewer");

const filteredReleases = computed(() => {
  if (channelFilter.value === "all") return releases.value;
  return releases.value.filter((item) => item.channel === channelFilter.value);
});

const selectedRelease = computed(
  () => releases.value.find((item) => item.releaseId === selectedId.value) || filteredReleases.value[0] || null
);

watch(
  selectedRelease,
  (item) => {
    if (!item) {
      editableMirrors.value = [];
      mirrorDirty.value = false;
      return;
    }
    selectedId.value = item.releaseId;
    editableMirrors.value = item.mirrors.map((mirror) => ({ ...mirror }));
    mirrorDirty.value = false;
    rolloutPercentInput.value = item.status === "canary" ? item.rolloutPercent : 20;
    probeResults.value = {};
  },
  { immediate: true }
);

function formatSizeMB(bytes: number): string {
  if (!bytes || bytes <= 0) return "未知";
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function statusMeta(status: AppReleaseItem["status"]): { label: string; cls: string } {
  switch (status) {
    case "active":
      return { label: "正式全量", cls: "badge-success" };
    case "canary":
      return { label: "灰度放量", cls: "badge-info" };
    case "paused":
      return { label: "已撤回/暂停", cls: "badge-danger" };
    case "archived":
      return { label: "历史归档", cls: "badge-neutral" };
    default:
      return { label: "草稿待发", cls: "badge-warning" };
  }
}

function providerBadge(provider: string): string {
  switch (provider) {
    case "cnb":
      return "CNB 腾讯云";
    case "gitcode":
      return "GitCode";
    case "github":
      return "GitHub";
    case "gitee":
      return "Gitee";
    case "r2":
      return "Cloudflare R2";
    default:
      return provider || "自定义";
  }
}

async function loadData(): Promise<void> {
  loading.value = true;
  try {
    const res = await adminApi.listAppReleases();
    releases.value = res.list || [];
    if (res.summary) summary.value = res.summary;
    if (!selectedId.value && releases.value.length) {
      selectedId.value = releases.value[0].releaseId;
    }
  } catch (err: any) {
    store.pushToast("加载 App 版本列表失败", "error", err?.message || "");
  } finally {
    loading.value = false;
  }
}

function moveMirror(index: number, delta: number): void {
  const next = index + delta;
  if (next < 0 || next >= editableMirrors.value.length) return;
  const copy = [...editableMirrors.value];
  const [moved] = copy.splice(index, 1);
  copy.splice(next, 0, moved);
  editableMirrors.value = copy.map((item, idx) => ({ ...item, priority: (idx + 1) * 10 }));
  mirrorDirty.value = true;
}

function toggleMirror(index: number): void {
  const target = editableMirrors.value[index];
  if (!target) return;
  target.enabled = !target.enabled;
  mirrorDirty.value = true;
}

function removeMirror(index: number): void {
  editableMirrors.value.splice(index, 1);
  mirrorDirty.value = true;
}

function appendEmptyMirror(): void {
  editableMirrors.value.push({
    label: "自定义国内源",
    url: "https://",
    provider: "custom",
    priority: (editableMirrors.value.length + 1) * 10,
    enabled: true
  });
  mirrorDirty.value = true;
}

async function saveMirrorHotSwitch(): Promise<void> {
  if (!selectedRelease.value || !canWrite.value) return;
  saving.value = true;
  try {
    const res = await adminApi.updateAppReleaseMirrors(selectedRelease.value.releaseId, editableMirrors.value);
    const updated: AppReleaseItem = res.release;
    const idx = releases.value.findIndex((item) => item.releaseId === updated.releaseId);
    if (idx >= 0) releases.value[idx] = updated;
    editableMirrors.value = updated.mirrors.map((item) => ({ ...item }));
    mirrorDirty.value = false;
    store.pushToast("镜像线路已热切生效", "success", `当前主线路：${updated.mirrors.find((m) => m.enabled)?.label || ""}`);
  } catch (err: any) {
    store.pushToast("保存镜像线路失败", "error", err?.message || "");
  } finally {
    saving.value = false;
  }
}

async function runProbeMirrors(): Promise<void> {
  if (!selectedRelease.value) return;
  probing.value = true;
  try {
    const res = await adminApi.probeAppReleaseMirrors(selectedRelease.value.releaseId);
    const map: Record<string, AppMirrorProbeResult> = {};
    for (const item of (res.results || []) as AppMirrorProbeResult[]) {
      map[item.url] = item;
    }
    probeResults.value = map;
    const okCount = Object.values(map).filter((item) => item.ok).length;
    store.pushToast("直链探测完成", okCount > 0 ? "success" : "warning", `${okCount} / ${Object.keys(map).length} 条线路可正常直下 APK`);
  } catch (err: any) {
    store.pushToast("直链探测失败", "error", err?.message || "");
  } finally {
    probing.value = false;
  }
}

async function handlePublish(stage: "canary" | "active"): Promise<void> {
  if (!selectedRelease.value || !canWrite.value) return;
  saving.value = true;
  try {
    const res = await adminApi.publishAppRelease(selectedRelease.value.releaseId, {
      stage,
      rolloutPercent: stage === "active" ? 100 : rolloutPercentInput.value
    });
    store.pushToast(
      stage === "active" ? "已正式全量发布" : `已开启 ${rolloutPercentInput.value}% 灰度放量`,
      "success",
      `${res.release?.versionName || ""} 已同步静态兜底 version.json`
    );
    await loadData();
  } catch (err: any) {
    store.pushToast("发布失败", "error", err?.message || "");
  } finally {
    saving.value = false;
  }
}

async function handlePause(): Promise<void> {
  if (!selectedRelease.value || !canWrite.value) return;
  saving.value = true;
  try {
    const res = await adminApi.pauseAppRelease(selectedRelease.value.releaseId, true);
    const restoredName = res.restored?.versionName ? `，已自动回退到 ${res.restored.versionName}` : "";
    store.pushToast("已紧急撤回/暂停该版本", "warning", `${res.paused?.versionName || ""}${restoredName}`);
    await loadData();
  } catch (err: any) {
    store.pushToast("撤回失败", "error", err?.message || "");
  } finally {
    saving.value = false;
  }
}

function openCreateDialog(): void {
  const maxCode = releases.value.reduce((acc, item) => Math.max(acc, item.versionCode), 140);
  editorForm.releaseId = "";
  editorForm.versionCode = maxCode + 1;
  editorForm.versionName = "v2.0.0.00";
  editorForm.channel = "stable";
  editorForm.updateType = "standard";
  editorForm.title = "";
  editorForm.updateContent = "";
  editorForm.releaseDate = new Date().toISOString().slice(0, 10);
  editorForm.forceUpdate = false;
  editorForm.minSupportedVersionCode = 0;
  editorForm.status = "draft";
  editorForm.rolloutPercent = 100;
  editorForm.downloadPageUrl = summary.value.downloadPageUrl || "https://yyh163.xyz/download";
  editorForm.universalSha256 = "";
  editorForm.universalFileSize = 0;
  editorForm.cnbUrl = "";
  editorForm.gitcodeUrl = "";
  editorForm.githubUrl = "";
  editorForm.abiPackagesJson = "{}";
  editorOpen.value = true;
}

function openEditDialog(item: AppReleaseItem): void {
  editorForm.releaseId = item.releaseId;
  editorForm.versionCode = item.versionCode;
  editorForm.versionName = item.versionName;
  editorForm.channel = item.channel;
  editorForm.updateType = item.updateType;
  editorForm.title = item.title;
  editorForm.updateContent = item.updateContent;
  editorForm.releaseDate = item.releaseDate;
  editorForm.forceUpdate = item.forceUpdate;
  editorForm.minSupportedVersionCode = item.minSupportedVersionCode;
  editorForm.status = item.status;
  editorForm.rolloutPercent = item.rolloutPercent;
  editorForm.downloadPageUrl = item.downloadPageUrl;
  editorForm.universalSha256 = item.universalSha256;
  editorForm.universalFileSize = item.universalFileSize;
  editorForm.cnbUrl = item.mirrors.find((m) => m.provider === "cnb")?.url || "";
  editorForm.gitcodeUrl = item.mirrors.find((m) => m.provider === "gitcode")?.url || "";
  editorForm.githubUrl = item.mirrors.find((m) => m.provider === "github")?.url || "";
  editorForm.abiPackagesJson = JSON.stringify(item.abiPackages || {}, null, 2);
  editorOpen.value = true;
}

async function submitEditor(): Promise<void> {
  if (!canWrite.value) return;
  let parsedAbi: Record<string, unknown> = {};
  try {
    parsedAbi = editorForm.abiPackagesJson.trim() ? JSON.parse(editorForm.abiPackagesJson) : {};
  } catch {
    store.pushToast("ABI 分包配置 JSON 格式无效", "error");
    return;
  }

  const mirrors: Array<Record<string, unknown>> = [];
  if (editorForm.cnbUrl.trim()) {
    mirrors.push({ label: "CNB 国内高速", url: editorForm.cnbUrl.trim(), provider: "cnb", priority: 10, enabled: true });
  }
  if (editorForm.gitcodeUrl.trim()) {
    mirrors.push({ label: "GitCode 国内备用", url: editorForm.gitcodeUrl.trim(), provider: "gitcode", priority: 20, enabled: true });
  }
  if (editorForm.githubUrl.trim()) {
    mirrors.push({ label: "GitHub Releases", url: editorForm.githubUrl.trim(), provider: "github", priority: 30, enabled: true });
  }
  // 编辑已有版本时保留原有其他自定义镜像（如旧 Gitee 链接），避免意外丢失
  if (editorForm.releaseId && selectedRelease.value) {
    for (const existing of selectedRelease.value.mirrors) {
      if (!["cnb", "gitcode", "github"].includes(existing.provider)) {
        mirrors.push(existing);
      }
    }
  }

  saving.value = true;
  try {
    const res = await adminApi.upsertAppRelease({
      releaseId: editorForm.releaseId || undefined,
      versionCode: Number(editorForm.versionCode),
      versionName: editorForm.versionName.trim(),
      channel: editorForm.channel,
      updateType: editorForm.updateType,
      title: editorForm.title.trim(),
      updateContent: editorForm.updateContent,
      releaseDate: editorForm.releaseDate.trim(),
      forceUpdate: editorForm.forceUpdate,
      minSupportedVersionCode: Number(editorForm.minSupportedVersionCode || 0),
      status: editorForm.status,
      rolloutPercent: Number(editorForm.rolloutPercent || 100),
      downloadPageUrl: editorForm.downloadPageUrl.trim(),
      universalSha256: editorForm.universalSha256.trim(),
      universalFileSize: Number(editorForm.universalFileSize || 0),
      mirrors,
      abiPackages: parsedAbi
    });
    editorOpen.value = false;
    selectedId.value = res.release?.releaseId || selectedId.value;
    store.pushToast("App 版本已保存", "success", `${res.release?.versionName || ""}`);
    await loadData();
  } catch (err: any) {
    store.pushToast("保存版本失败", "error", err?.message || "");
  } finally {
    saving.value = false;
  }
}

let unsub: (() => void) | null = null;
watch(() => store.refreshTick.value, () => void loadData());
onMounted(() => {
  void loadData();
  unsub = store.onLiveEvent((ev) => {
    if (ev.type === "app_release.updated") void loadData();
  });
});
onUnmounted(() => unsub?.());
</script>

<template>
  <div class="space-y-5">
    <!-- 顶部 4 格 Hairline 状态带 -->
    <section class="surface-card overflow-hidden">
      <div class="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 divide-x divide-[var(--border-subtle)]">
        <div class="p-4">
          <div class="text-[11px] font-medium text-[var(--text-muted)]">当前正式版（Stable）</div>
          <div class="mt-1.5 text-lg font-bold font-mono tracking-tight">
            {{ summary.activeStableVersion || "未发布" }}
          </div>
          <div class="mt-1 text-[11px] text-[var(--text-muted)]">同步落盘静态 /version.json</div>
        </div>
        <div class="p-4">
          <div class="text-[11px] font-medium text-[var(--text-muted)]">进行中灰度（Canary）</div>
          <div class="mt-1.5 text-lg font-bold font-mono tracking-tight text-[var(--accent)]">
            {{ summary.canaryStableVersion || "无灰度" }}
          </div>
          <div class="mt-1 text-[11px] text-[var(--text-muted)]">设备稳定哈希分桶放量</div>
        </div>
        <div class="p-4">
          <div class="text-[11px] font-medium text-[var(--text-muted)]">测试通道（Beta）</div>
          <div class="mt-1.5 text-lg font-bold font-mono tracking-tight">
            {{ summary.activeBetaVersion || "暂无测试版" }}
          </div>
          <div class="mt-1 text-[11px] text-[var(--text-muted)]">CI 同步：{{ summary.ciSyncConfigured ? "已启用令牌" : "未配置令牌" }}</div>
        </div>
        <div class="p-4 flex flex-col justify-between">
          <div>
            <div class="text-[11px] font-medium text-[var(--text-muted)]">校园扫码落地页</div>
            <a
              :href="summary.downloadPageUrl"
              target="_blank"
              rel="noreferrer"
              class="mt-1.5 inline-flex items-center gap-1.5 text-sm font-semibold text-[var(--accent)] hover:underline break-all"
            >
              <span>/download</span>
              <ExternalLink class="w-3.5 h-3.5 shrink-0" />
            </a>
          </div>
          <div class="mt-1 text-[11px] text-[var(--text-muted)]">自动识别微信/QQ 引导浏览器打开</div>
        </div>
      </div>
    </section>

    <!-- 工具条 -->
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="segmented-control">
        <button type="button" :class="{ active: channelFilter === 'all' }" @click="channelFilter = 'all'">
          全部通道 ({{ releases.length }})
        </button>
        <button type="button" :class="{ active: channelFilter === 'stable' }" @click="channelFilter = 'stable'">
          正式版 Stable
        </button>
        <button type="button" :class="{ active: channelFilter === 'beta' }" @click="channelFilter = 'beta'">
          内测版 Beta
        </button>
      </div>

      <div class="flex items-center gap-2">
        <button v-if="canWrite" type="button" class="btn-primary h-8 px-3 text-xs" @click="openCreateDialog">
          <Plus class="w-3.5 h-3.5" />
          登记新版本
        </button>
      </div>
    </div>

    <!-- 主分栏：左侧版本列表 + 右侧线路热切与灰度治理 -->
    <div class="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
      <!-- 左侧版本列表 -->
      <section class="surface-card xl:col-span-4 overflow-hidden">
        <div class="px-4 py-3 border-b border-[var(--border-subtle)] flex items-center justify-between">
          <div class="text-xs font-semibold">版本轨道记录</div>
          <span class="text-[11px] text-[var(--text-muted)] font-mono">{{ filteredReleases.length }} 条</span>
        </div>

        <div v-if="loading && !releases.length" class="p-8 text-center text-xs text-[var(--text-muted)]">正在加载版本数据…</div>
        <div v-else-if="!filteredReleases.length" class="p-8 text-center text-xs text-[var(--text-muted)]">
          暂无版本记录，可通过 GitHub Actions 推 Tag 自动同步或手动登记。
        </div>

        <div v-else class="divide-y divide-[var(--border-subtle)]">
          <button
            v-for="item in filteredReleases"
            :key="item.releaseId"
            type="button"
            class="w-full text-left px-4 py-3.5 transition cursor-pointer hover:bg-[var(--bg-subtle)]"
            :class="selectedRelease?.releaseId === item.releaseId ? 'bg-[var(--accent-soft)]/50 border-l-2 border-l-[var(--accent)]' : ''"
            @click="selectedId = item.releaseId"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 min-w-0">
                <Smartphone class="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                <span class="text-sm font-bold font-mono truncate">{{ item.versionName }}</span>
                <span class="text-[11px] text-[var(--text-muted)] font-mono">#{{ item.versionCode }}</span>
              </div>
              <span class="badge text-[10px]" :class="statusMeta(item.status).cls">
                {{ statusMeta(item.status).label }}
              </span>
            </div>
            <div class="mt-1.5 text-xs text-[var(--text-secondary)] truncate">{{ item.title || "无标题" }}</div>
            <div class="mt-2 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
              <span>{{ item.channel.toUpperCase() }} · {{ item.mirrors.filter((m) => m.enabled).length }} 条启用线路</span>
              <span class="font-mono">{{ item.releaseDate || formatTime(item.updatedAt) }}</span>
            </div>
          </button>
        </div>
      </section>

      <!-- 右侧详情与治理控制台 -->
      <section v-if="selectedRelease" class="xl:col-span-8 space-y-4">
        <!-- 1. 发布与灰度控制卡片 -->
        <div class="surface-card p-5 space-y-4">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div class="flex items-center gap-2.5 flex-wrap">
                <h2 class="text-base font-bold font-mono">{{ selectedRelease.versionName }}</h2>
                <span class="badge" :class="statusMeta(selectedRelease.status).cls">
                  {{ statusMeta(selectedRelease.status).label }}
                  <template v-if="selectedRelease.status === 'canary'"> · {{ selectedRelease.rolloutPercent }}%</template>
                </span>
                <span class="badge badge-neutral uppercase">{{ selectedRelease.channel }}</span>
                <span class="badge badge-neutral">type={{ selectedRelease.updateType }}</span>
              </div>
              <div class="mt-1.5 text-xs text-[var(--text-secondary)]">{{ selectedRelease.title }}</div>
            </div>

            <div class="flex items-center gap-2">
              <button v-if="canWrite" type="button" class="btn-secondary h-8 px-3 text-xs" @click="openEditDialog(selectedRelease)">
                编辑元数据
              </button>
              <button
                v-if="canWrite && (selectedRelease.status === 'active' || selectedRelease.status === 'canary')"
                type="button"
                class="btn-danger h-8 px-3 text-xs"
                :disabled="saving"
                @click="handlePause"
              >
                <PauseCircle class="w-3.5 h-3.5" />
                紧急撤回
              </button>
            </div>
          </div>

          <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-[var(--border-subtle)] text-xs">
            <div>
              <div class="text-[11px] text-[var(--text-muted)]">VersionCode</div>
              <div class="mt-0.5 font-mono font-semibold">{{ selectedRelease.versionCode }}</div>
            </div>
            <div>
              <div class="text-[11px] text-[var(--text-muted)]">精准强更门槛</div>
              <div class="mt-0.5 font-mono font-semibold">
                {{ selectedRelease.forceUpdate ? "全员强更" : selectedRelease.minSupportedVersionCode > 0 ? `< #${selectedRelease.minSupportedVersionCode}` : "不强制" }}
              </div>
            </div>
            <div>
              <div class="text-[11px] text-[var(--text-muted)]">Universal 大小</div>
              <div class="mt-0.5 font-mono font-semibold">{{ formatSizeMB(selectedRelease.universalFileSize) }}</div>
            </div>
            <div>
              <div class="text-[11px] text-[var(--text-muted)]">ABI 专包</div>
              <div class="mt-0.5 font-mono font-semibold">
                {{ Object.keys(selectedRelease.abiPackages || {}).length ? Object.keys(selectedRelease.abiPackages).join(", ") : "仅通用包" }}
              </div>
            </div>
          </div>

          <!-- 灰度放量 / 正式发布操作条 -->
          <div
            v-if="canWrite"
            class="p-3.5 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-3"
          >
            <div class="flex items-center gap-2.5 flex-wrap text-xs">
              <span class="font-medium text-[var(--text-secondary)]">灰度放量比例</span>
              <div class="flex items-center gap-1">
                <button
                  v-for="pct in [5, 20, 50, 100]"
                  :key="pct"
                  type="button"
                  class="px-2 py-1 rounded-md text-[11px] font-mono border transition cursor-pointer"
                  :class="
                    rolloutPercentInput === pct
                      ? 'bg-[var(--accent)] text-white border-[var(--accent)]'
                      : 'bg-[var(--bg-surface)] border-[var(--border-strong)] text-[var(--text-secondary)]'
                  "
                  @click="rolloutPercentInput = pct"
                >
                  {{ pct }}%
                </button>
              </div>
              <input
                v-model.number="rolloutPercentInput"
                type="number"
                min="1"
                max="100"
                class="input-field w-16 h-7 text-xs font-mono text-center"
              />
            </div>

            <div class="flex items-center gap-2">
              <button
                type="button"
                class="btn-secondary h-8 px-3 text-xs"
                :disabled="saving"
                @click="handlePublish('canary')"
              >
                <Radio class="w-3.5 h-3.5" />
                开启 {{ rolloutPercentInput }}% 灰度
              </button>
              <button
                type="button"
                class="btn-primary h-8 px-3 text-xs"
                :disabled="saving"
                @click="handlePublish('active')"
              >
                <Rocket class="w-3.5 h-3.5" />
                全量正式发布
              </button>
            </div>
          </div>
        </div>

        <!-- 2. 多源下载线路热切与在线探测（CNB / GitCode / GitHub） -->
        <div class="surface-card p-5 space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 class="text-sm font-semibold">多源镜像线路热切（国内下载优先）</h3>
              <p class="text-[11px] text-[var(--text-muted)] mt-0.5">
                排在第 1 位的启用线路会自动成为顶层 <code>downloadUrl</code>（1.0.6.x 老客户端同步受益），支持秒级热切无需重打包。
              </p>
            </div>
            <div class="flex items-center gap-2">
              <button type="button" class="btn-secondary h-8 px-3 text-xs" :disabled="probing" @click="runProbeMirrors">
                <Activity class="w-3.5 h-3.5" :class="probing ? 'animate-spin' : ''" />
                {{ probing ? "探测中…" : "在线探测全部直链" }}
              </button>
              <button v-if="canWrite" type="button" class="btn-secondary h-8 px-2.5 text-xs" @click="appendEmptyMirror">
                <Plus class="w-3.5 h-3.5" />
                添加线路
              </button>
              <button
                v-if="canWrite"
                type="button"
                class="btn-primary h-8 px-3 text-xs"
                :disabled="saving || !mirrorDirty"
                @click="saveMirrorHotSwitch"
              >
                <Save class="w-3.5 h-3.5" />
                保存热切
              </button>
            </div>
          </div>

          <div class="space-y-2.5">
            <div
              v-for="(mirror, idx) in editableMirrors"
              :key="`${mirror.url}-${idx}`"
              class="p-3 rounded-xl border transition"
              :class="
                mirror.enabled
                  ? idx === 0
                    ? 'border-[var(--accent)]/40 bg-[var(--accent-soft)]/35'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] opacity-60'
              "
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2 min-w-0">
                  <span class="text-[11px] font-mono font-bold px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
                    #{{ idx + 1 }}
                  </span>
                  <span class="badge badge-neutral text-[10px]">{{ providerBadge(mirror.provider) }}</span>
                  <span v-if="idx === 0 && mirror.enabled" class="badge badge-info text-[10px]">当前主线路</span>
                  <input
                    v-model="mirror.label"
                    :disabled="!canWrite"
                    class="input-field h-7 text-xs w-36"
                    @input="mirrorDirty = true"
                  />
                </div>

                <div v-if="canWrite" class="flex items-center gap-1.5">
                  <button
                    type="button"
                    class="btn-secondary h-7 w-7 p-0"
                    title="上移优先级"
                    :disabled="idx === 0"
                    @click="moveMirror(idx, -1)"
                  >
                    <ArrowUp class="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    class="btn-secondary h-7 w-7 p-0"
                    title="下移优先级"
                    :disabled="idx === editableMirrors.length - 1"
                    @click="moveMirror(idx, 1)"
                  >
                    <ArrowDown class="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    class="btn-secondary h-7 px-2 text-[11px]"
                    @click="toggleMirror(idx)"
                  >
                    {{ mirror.enabled ? "已启用" : "已停用" }}
                  </button>
                  <button
                    type="button"
                    class="btn-secondary h-7 w-7 p-0 text-[var(--danger)]"
                    title="移除该线路"
                    @click="removeMirror(idx)"
                  >
                    <Trash2 class="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div class="mt-2">
                <input
                  v-model="mirror.url"
                  :disabled="!canWrite"
                  placeholder="https://cnb.cool/..."
                  class="input-field w-full h-8 text-xs font-mono"
                  @input="mirrorDirty = true"
                />
              </div>

              <!-- 探测结果反馈 -->
              <div
                v-if="probeResults[mirror.url]"
                class="mt-2 flex flex-wrap items-center gap-3 text-[11px] font-mono"
                :class="probeResults[mirror.url].ok ? 'text-[var(--success)]' : 'text-[var(--danger)]'"
              >
                <span class="inline-flex items-center gap-1 font-sans font-medium">
                  <CheckCircle2 v-if="probeResults[mirror.url].ok" class="w-3.5 h-3.5" />
                  <XCircle v-else class="w-3.5 h-3.5" />
                  {{ probeResults[mirror.url].ok ? "直链健康" : probeResults[mirror.url].error }}
                </span>
                <span>HTTP {{ probeResults[mirror.url].statusCode || "-" }}</span>
                <span>{{ probeResults[mirror.url].latencyMs }} ms</span>
                <span>ZIP头={{ probeResults[mirror.url].zipHeaderOk ? "OK" : "FAIL" }}</span>
                <span>断点续传={{ probeResults[mirror.url].acceptRanges ? "支持" : "不支持" }}</span>
                <span v-if="probeResults[mirror.url].contentLength > 0">{{ formatSizeMB(probeResults[mirror.url].contentLength) }}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- 3. 校验值与更新日志 -->
        <div class="surface-card p-5 space-y-3">
          <div class="flex items-center gap-2 text-xs font-semibold">
            <ShieldCheck class="w-4 h-4 text-[var(--accent)]" />
            完整性校验与更新说明
          </div>
          <div class="text-[11px] font-mono break-all p-2.5 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[var(--text-secondary)]">
            SHA-256 (universal): {{ selectedRelease.universalSha256.toUpperCase() }}
          </div>
          <pre class="text-xs whitespace-pre-wrap leading-relaxed text-[var(--text-secondary)] bg-[var(--bg-subtle)] p-3 rounded-lg border border-[var(--border-subtle)]">{{ selectedRelease.updateContent || "无更新说明" }}</pre>
        </div>
      </section>
    </div>

    <!-- 新建 / 编辑版本弹窗 -->
    <Teleport to="body">
      <div
        v-if="editorOpen"
        class="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex items-center justify-center p-4"
        @click.self="editorOpen = false"
      >
        <div class="surface-card w-full max-w-2xl max-h-[90vh] overflow-y-auto p-5 space-y-4">
          <div class="flex items-center justify-between border-b border-[var(--border-subtle)] pb-3">
            <h3 class="text-sm font-bold">{{ editorForm.releaseId ? "编辑 App 版本" : "登记新 App 版本" }}</h3>
            <button type="button" class="btn-secondary h-7 px-2 text-xs" @click="editorOpen = false">关闭</button>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label class="text-[11px] text-[var(--text-muted)]">VersionCode *</label>
              <input v-model.number="editorForm.versionCode" type="number" class="input-field w-full mt-1 font-mono" />
            </div>
            <div>
              <label class="text-[11px] text-[var(--text-muted)]">VersionName *</label>
              <input v-model="editorForm.versionName" placeholder="v2.0.0.00" class="input-field w-full mt-1 font-mono" />
            </div>
            <div>
              <label class="text-[11px] text-[var(--text-muted)]">发布通道</label>
              <select v-model="editorForm.channel" class="input-field w-full mt-1">
                <option value="stable">stable（正式版）</option>
                <option value="beta">beta（内测版）</option>
              </select>
            </div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label class="text-[11px] text-[var(--text-muted)]">更新类型（兼容老客户端）</label>
              <select v-model="editorForm.updateType" class="input-field w-full mt-1">
                <option value="standard">standard（标准）</option>
                <option value="bugfix">bugfix（修复）</option>
                <option value="security">security（安全）</option>
                <option value="feature">feature（功能）</option>
                <option value="major">major（重要）</option>
              </select>
            </div>
            <div>
              <label class="text-[11px] text-[var(--text-muted)]">精准强更门槛（低于此 Code 强更）</label>
              <input v-model.number="editorForm.minSupportedVersionCode" type="number" min="0" class="input-field w-full mt-1 font-mono" />
            </div>
            <div>
              <label class="text-[11px] text-[var(--text-muted)]">Universal 字节大小</label>
              <input v-model.number="editorForm.universalFileSize" type="number" min="0" class="input-field w-full mt-1 font-mono" />
            </div>
          </div>

          <div>
            <label class="text-[11px] text-[var(--text-muted)]">更新标题</label>
            <input v-model="editorForm.title" placeholder="例如：Dawn Course 2.0 多源高速更新" class="input-field w-full mt-1" />
          </div>

          <div>
            <label class="text-[11px] text-[var(--text-muted)]">Universal APK SHA-256（64 位十六进制）*</label>
            <input v-model="editorForm.universalSha256" placeholder="64 位 SHA-256" class="input-field w-full mt-1 font-mono text-xs" />
          </div>

          <div class="space-y-2 p-3 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)]">
            <div class="text-xs font-semibold">三源免费高速直链（方案 A：CNB 主 → GitCode 备 → GitHub 兜底）</div>
            <div>
              <label class="text-[11px] text-[var(--text-muted)]">1. CNB 腾讯云国内主链（HTTPS）</label>
              <input v-model="editorForm.cnbUrl" placeholder="https://cnb.cool/<org>/<repo>/-/releases/download/<tag>/DawnCourse-universal.apk" class="input-field w-full mt-1 font-mono text-xs" />
            </div>
            <div>
              <label class="text-[11px] text-[var(--text-muted)]">2. GitCode 国内备链（HTTPS）</label>
              <input v-model="editorForm.gitcodeUrl" placeholder="https://gitcode.com/<owner>/<repo>/releases/download/<tag>/DawnCourse-universal.apk" class="input-field w-full mt-1 font-mono text-xs" />
            </div>
            <div>
              <label class="text-[11px] text-[var(--text-muted)]">3. GitHub Releases 兜底链（HTTPS）</label>
              <input v-model="editorForm.githubUrl" placeholder="https://github.com/<owner>/<repo>/releases/download/<tag>/DawnCourse-universal.apk" class="input-field w-full mt-1 font-mono text-xs" />
            </div>
          </div>

          <div>
            <label class="text-[11px] text-[var(--text-muted)]">更新日志</label>
            <textarea v-model="editorForm.updateContent" rows="4" class="input-field w-full mt-1 text-xs" />
          </div>

          <div>
            <label class="text-[11px] text-[var(--text-muted)]">ABI 分包映射 JSON（可选，由 CI 自动填充）</label>
            <textarea v-model="editorForm.abiPackagesJson" rows="3" class="input-field w-full mt-1 font-mono text-xs" />
          </div>

          <div class="flex items-center justify-between pt-2 border-t border-[var(--border-subtle)]">
            <label class="inline-flex items-center gap-2 text-xs cursor-pointer">
              <input v-model="editorForm.forceUpdate" type="checkbox" />
              全员强制更新（慎用，通常推荐填精准强更门槛）
            </label>
            <button type="button" class="btn-primary h-9 px-4 text-xs" :disabled="saving" @click="submitEditor">
              <Save class="w-3.5 h-3.5" />
              保存版本记录
            </button>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>
