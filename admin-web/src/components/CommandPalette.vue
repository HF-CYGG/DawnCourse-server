<script setup lang="ts">
/**
 * 组件说明：全局快捷命令面板（Ctrl+K / Cmd+K）。
 * 支持分组检索、键盘 ↑/↓ 高亮导航、IME 安全的回车执行与 ESC 关闭。
 */
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import {
  Activity,
  Building2,
  CornerDownLeft,
  FlaskConical,
  GitBranch,
  Moon,
  RefreshCw,
  ScrollText,
  Search,
  Settings2,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Sun,
  Wrench
} from "lucide-vue-next";
import { useAdminStore } from "@/composables/useAdminStore";
import { adminApi } from "@/services/api";

const store = useAdminStore();
const query = ref("");
const activeIndex = ref(0);
const inputRef = ref<HTMLInputElement | null>(null);

interface PaletteAction {
  id: string;
  group: "工作台跳转" | "高频运维动作";
  label: string;
  hint: string;
  icon: any;
  run: () => void | Promise<void>;
}

const actions = computed<PaletteAction[]>(() => [
  { id: "nav-dashboard", group: "工作台跳转", label: "全景总览监控", hint: "健康度与闭环拓扑", icon: Activity, run: () => store.navigateTo("dashboard") },
  { id: "nav-repair", group: "工作台跳转", label: "修复工单中心", hint: "单条即修与 14 阶段进度", icon: Wrench, run: () => store.navigateTo("repair") },
  { id: "nav-releases", group: "工作台跳转", label: "脚本发布与 Diff 评审", hint: "灰度、回滚与质量分", icon: GitBranch, run: () => store.navigateTo("releases") },
  { id: "nav-app-releases", group: "工作台跳转", label: "App APK 分发与线路热切", hint: "CNB/GitCode/GitHub 多源与灰度", icon: Smartphone, run: () => store.navigateTo("app_releases") },
  { id: "nav-sandbox", group: "工作台跳转", label: "在线沙箱调试台", hint: "Runner 实时试跑", icon: FlaskConical, run: () => store.navigateTo("sandbox") },
  { id: "nav-golden", group: "工作台跳转", label: "黄金回归用例库", hint: "回归基线覆盖率", icon: Sparkles, run: () => store.navigateTo("golden") },
  { id: "nav-schools", group: "工作台跳转", label: "学校与教务指纹绑定", hint: "冷启动与脚本绑定", icon: Building2, run: () => store.navigateTo("schools") },
  { id: "nav-config", group: "工作台跳转", label: "模型、策略与成本治理", hint: "阈值、预算与自动回滚", icon: Settings2, run: () => store.navigateTo("config") },
  { id: "nav-logs", group: "工作台跳转", label: "实时日志、审计与 RBAC", hint: "运行日志与操作追踪", icon: ScrollText, run: () => store.navigateTo("logs") },
  {
    id: "act-refresh",
    group: "高频运维动作",
    label: "刷新当前页面数据",
    hint: "全局重新拉取",
    icon: RefreshCw,
    run: () => store.triggerGlobalRefresh()
  },
  {
    id: "act-rollback-sweep",
    group: "高频运维动作",
    label: "立即执行自动熔断回滚巡检",
    hint: "扫描灰度异常率并止损",
    icon: ShieldAlert,
    run: async () => {
      const res = await adminApi.runAutoRollbackSweep();
      store.pushToast("自动熔断巡检完成", "info", `共检查 ${res.checked} 个版本，触发回滚 ${res.rolledBack} 个`);
    }
  },
  {
    id: "act-theme",
    group: "高频运维动作",
    label: store.darkMode.value ? "切换为浅色瓷面主题" : "切换为深色石墨主题",
    hint: "界面外观",
    icon: store.darkMode.value ? Sun : Moon,
    run: () => store.toggleTheme()
  }
]);

const filtered = computed(() => {
  const kw = query.value.trim().toLowerCase();
  if (!kw) return actions.value;
  return actions.value.filter(
    (item) => item.label.toLowerCase().includes(kw) || item.hint.toLowerCase().includes(kw) || item.group.includes(kw)
  );
});

watch(filtered, () => {
  activeIndex.value = 0;
});

function handleKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    store.commandPaletteOpen.value = !store.commandPaletteOpen.value;
    return;
  }
  if (!store.commandPaletteOpen.value) return;
  if (e.key === "Escape") {
    store.commandPaletteOpen.value = false;
  } else if (e.key === "ArrowDown") {
    e.preventDefault();
    if (filtered.value.length) activeIndex.value = (activeIndex.value + 1) % filtered.value.length;
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    if (filtered.value.length) activeIndex.value = (activeIndex.value - 1 + filtered.value.length) % filtered.value.length;
  } else if (e.key === "Enter" && !e.isComposing) {
    // 遵循 IME 组合输入安全规范，避免中文选词回车误执行命令
    const target = filtered.value[activeIndex.value];
    if (target) {
      e.preventDefault();
      void execute(target);
    }
  }
}

watch(
  () => store.commandPaletteOpen.value,
  (open) => {
    if (open) {
      query.value = "";
      activeIndex.value = 0;
      window.setTimeout(() => inputRef.value?.focus(), 20);
    }
  }
);

async function execute(action: PaletteAction) {
  store.commandPaletteOpen.value = false;
  try {
    await action.run();
  } catch (err: any) {
    store.pushToast("操作失败", "error", err?.message || String(err));
  }
}

onMounted(() => window.addEventListener("keydown", handleKeydown));
onUnmounted(() => window.removeEventListener("keydown", handleKeydown));
</script>

<template>
  <Teleport to="body">
    <Transition name="modal-fade">
      <div
        v-if="store.commandPaletteOpen.value"
        class="fixed inset-0 z-50 flex items-start justify-center pt-[12vh] bg-black/50 backdrop-blur-[3px] px-4"
        @click.self="store.commandPaletteOpen.value = false"
      >
        <div
          class="bg-[var(--bg-surface)] border border-[var(--border-strong)] w-full max-w-lg rounded-2xl overflow-hidden"
          style="box-shadow: var(--shadow-float)"
          role="dialog"
          aria-modal="true"
          aria-label="快捷命令面板"
        >
          <div class="flex items-center gap-2.5 px-4 py-3 border-b border-[var(--border-subtle)]">
            <Search class="w-4 h-4 text-[var(--text-muted)] shrink-0" />
            <input
              ref="inputRef"
              v-model="query"
              type="text"
              class="flex-1 bg-transparent outline-none text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
              placeholder="输入页面名称或运维操作（如：沙箱、黄金、熔断、主题）…"
            />
            <kbd class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-muted)]">
              ESC
            </kbd>
          </div>

          <div class="max-h-80 overflow-y-auto p-1.5 space-y-0.5">
            <template v-for="(item, idx) in filtered" :key="item.id">
              <div
                v-if="idx === 0 || filtered[idx - 1].group !== item.group"
                class="px-2.5 pt-2 pb-1 text-[10px] font-semibold text-[var(--text-muted)]"
              >
                {{ item.group }}
              </div>
              <button
                type="button"
                class="w-full flex items-center justify-between gap-3 px-2.5 py-2 rounded-lg text-left text-[13px] transition-colors cursor-pointer"
                :class="
                  idx === activeIndex
                    ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                    : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                "
                @mouseenter="activeIndex = idx"
                @click="execute(item)"
              >
                <span class="flex items-center gap-2.5 min-w-0">
                  <component
                    :is="item.icon"
                    class="w-4 h-4 shrink-0"
                    :class="idx === activeIndex ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]'"
                  />
                  <span class="font-medium truncate">{{ item.label }}</span>
                </span>
                <span class="text-[11px] text-[var(--text-muted)] shrink-0">{{ item.hint }}</span>
              </button>
            </template>
            <div v-if="!filtered.length" class="py-10 text-center text-xs text-[var(--text-muted)]">
              没有匹配的快捷命令
            </div>
          </div>

          <div class="px-4 py-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] flex items-center justify-between text-[11px] text-[var(--text-muted)]">
            <span class="inline-flex items-center gap-1.5">
              <kbd class="px-1 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] font-mono">↑↓</kbd> 选择
            </span>
            <span class="inline-flex items-center gap-1.5">
              <CornerDownLeft class="w-3 h-3" /> 回车执行
            </span>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
