<script setup lang="ts">
/**
 * 根组件说明：Dawn Course 运维工作台主框架。
 * 采用分组式紧凑侧栏、精密顶部上下文栏、实时 SSE 脉搏指示、
 * 快捷命令面板（Ctrl+K）、深浅色材质主题切换与平滑视图过渡。
 */
import { computed, onMounted, ref } from "vue";
import {
  Activity,
  Building2,
  FlaskConical,
  GitBranch,
  LogOut,
  Menu,
  Moon,
  RefreshCw,
  ScrollText,
  Search,
  Settings2,
  Smartphone,
  Sparkles,
  Sun,
  Wrench,
  X
} from "lucide-vue-next";
import CommandPalette from "@/components/CommandPalette.vue";
import { useAdminStore } from "@/composables/useAdminStore";
import type { AdminViewKey } from "@/types/admin";
import AppReleasesView from "@/views/AppReleasesView.vue";
import ConfigPolicyView from "@/views/ConfigPolicyView.vue";
import DashboardView from "@/views/DashboardView.vue";
import GoldenSamplesView from "@/views/GoldenSamplesView.vue";
import LoginView from "@/views/LoginView.vue";
import LogsAuditUsersView from "@/views/LogsAuditUsersView.vue";
import RepairIssuesView from "@/views/RepairIssuesView.vue";
import SandboxPlaygroundView from "@/views/SandboxPlaygroundView.vue";
import SchoolsView from "@/views/SchoolsView.vue";
import ScriptReleasesView from "@/views/ScriptReleasesView.vue";

const store = useAdminStore();
const mobileNavOpen = ref(false);

interface NavItem {
  key: AdminViewKey;
  label: string;
  desc: string;
  icon: any;
}

interface NavGroup {
  title: string;
  items: NavItem[];
}

const navGroups: NavGroup[] = [
  {
    title: "监控与闭环",
    items: [
      { key: "dashboard", label: "全景总览", desc: "系统健康度、闭环拓扑与 7 日解析趋势", icon: Activity },
      { key: "repair", label: "修复工单", desc: "单条上报即修、14 阶段进度与脱敏样本", icon: Wrench }
    ]
  },
  {
    title: "脚本与验证",
    items: [
      { key: "releases", label: "脚本发布", desc: "发布轨道、Diff 评审、校内灰度与熔断", icon: GitBranch },
      { key: "app_releases", label: "App 分发", desc: "APK 多源热切（CNB/GitCode/GitHub）、灰度与落地页", icon: Smartphone },
      { key: "sandbox", label: "沙箱调试台", desc: "隔离 Runner 实时试跑与质量分诊断", icon: FlaskConical },
      { key: "golden", label: "黄金用例库", desc: "回归基线覆盖率与核心样本管理", icon: Sparkles }
    ]
  },
  {
    title: "治理与安全",
    items: [
      { key: "schools", label: "学校与绑定", desc: "教务指纹路由、健康度与一键冷启动", icon: Building2 },
      { key: "config", label: "模型与策略", desc: "单条阈值、自动回滚护栏与成本预算", icon: Settings2 },
      { key: "logs", label: "日志与审计", desc: "SSE 实时运行日志、审计追踪与 RBAC", icon: ScrollText }
    ]
  }
];

const allNavItems = navGroups.flatMap((group) => group.items);
const currentNav = computed(() => allNavItems.find((item) => item.key === store.activeView.value) || allNavItems[0]);

function selectNav(key: AdminViewKey) {
  store.navigateTo(key);
  mobileNavOpen.value = false;
}

onMounted(() => {
  store.initTheme();
  void store.bootstrapSession();
});
</script>

<template>
  <div v-if="store.checkingAuth.value" class="min-h-screen flex items-center justify-center bg-[var(--bg-canvas)] text-xs text-[var(--text-muted)]">
    <div class="flex items-center gap-2.5">
      <span class="w-2 h-2 rounded-full bg-[var(--accent)] animate-pulse" />
      正在校验运维登录态…
    </div>
  </div>

  <LoginView v-else-if="!store.authenticated.value" />

  <div v-else class="min-h-screen flex bg-[var(--bg-canvas)] text-[var(--text-primary)]">
    <!-- 移动端抽屉遮罩 -->
    <Transition name="modal-fade">
      <div
        v-if="mobileNavOpen"
        class="fixed inset-0 z-30 bg-black/45 backdrop-blur-[2px] lg:hidden"
        @click="mobileNavOpen = false"
      />
    </Transition>

    <!-- 左侧分组工作台导航栏 -->
    <aside
      class="fixed lg:sticky top-0 left-0 z-40 h-screen w-60 shrink-0 bg-[var(--bg-surface)] border-r border-[var(--border-subtle)] flex flex-col transition-transform duration-200"
      :class="mobileNavOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'"
    >
      <!-- 品牌标识区 -->
      <div class="h-14 px-4 flex items-center justify-between border-b border-[var(--border-subtle)]">
        <div class="flex items-center gap-2.5 min-w-0">
          <!-- Dawn Course 定制极简几何破晓徽标 -->
          <div class="w-7 h-7 rounded-lg bg-[var(--text-primary)] text-[var(--bg-surface)] flex items-center justify-center shrink-0">
            <svg viewBox="0 0 24 24" class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M4 16h16" />
              <path d="M7 16a5 5 0 0 1 10 0" />
              <path d="M12 5v3" />
              <path d="M6.5 8.5l1.8 1.8" />
              <path d="M17.5 8.5l-1.8 1.8" />
            </svg>
          </div>
          <div class="min-w-0">
            <div class="text-[13px] font-bold tracking-tight leading-none truncate">Dawn Course</div>
            <div class="text-[10px] text-[var(--text-muted)] mt-1 leading-none">云端脚本运维台</div>
          </div>
        </div>
        <button
          type="button"
          class="lg:hidden p-1.5 rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] cursor-pointer"
          aria-label="关闭导航菜单"
          @click="mobileNavOpen = false"
        >
          <X class="w-4 h-4" />
        </button>
      </div>

      <!-- 分组导航列表 -->
      <nav class="flex-1 px-2.5 py-3.5 space-y-5 overflow-y-auto" aria-label="主导航">
        <div v-for="group in navGroups" :key="group.title" class="space-y-1">
          <div class="px-2.5 pb-1 text-[11px] font-semibold text-[var(--text-muted)]">
            {{ group.title }}
          </div>
          <button
            v-for="item in group.items"
            :key="item.key"
            type="button"
            class="group relative w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left text-[13px] transition-colors cursor-pointer"
            :class="
              store.activeView.value === item.key
                ? 'bg-[var(--accent-soft)] text-[var(--accent)] font-semibold'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] font-medium'
            "
            @click="selectNav(item.key)"
          >
            <!-- 左侧精准激活竖线 -->
            <span
              v-if="store.activeView.value === item.key"
              class="absolute left-0 top-1.5 bottom-1.5 w-[2.5px] rounded-r-full bg-[var(--accent)]"
            />
            <component
              :is="item.icon"
              class="w-4 h-4 shrink-0 transition-colors"
              :class="store.activeView.value === item.key ? 'text-[var(--accent)]' : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'"
            />
            <span class="truncate">{{ item.label }}</span>
          </button>
        </div>
      </nav>

      <!-- 底部操作员信息与退出 -->
      <div class="p-3 border-t border-[var(--border-subtle)]">
        <div class="px-2.5 py-2 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <div class="w-7 h-7 rounded-md bg-[var(--accent-soft)] text-[var(--accent)] font-bold text-xs flex items-center justify-center shrink-0 uppercase">
              {{ (store.username.value || "A").slice(0, 1) }}
            </div>
            <div class="min-w-0">
              <div class="text-xs font-semibold truncate leading-tight">{{ store.username.value }}</div>
              <div class="text-[10px] text-[var(--text-muted)] leading-tight mt-0.5 uppercase">{{ store.role.value }}</div>
            </div>
          </div>
          <button
            type="button"
            class="p-1.5 rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] transition cursor-pointer"
            title="退出登录"
            aria-label="退出登录"
            @click="store.logout()"
          >
            <LogOut class="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </aside>

    <!-- 右侧主工作区 -->
    <div class="flex-1 min-w-0 flex flex-col">
      <!-- 顶部上下文工具栏 -->
      <header class="sticky top-0 z-20 h-14 px-4 lg:px-6 bg-[var(--bg-surface)]/92 backdrop-blur-md border-b border-[var(--border-subtle)] flex items-center justify-between gap-3">
        <div class="flex items-center gap-3 min-w-0">
          <button
            type="button"
            class="lg:hidden btn-secondary p-1.5"
            aria-label="打开导航菜单"
            @click="mobileNavOpen = true"
          >
            <Menu class="w-4 h-4" />
          </button>
          <div class="flex items-baseline gap-2.5 min-w-0">
            <h1 class="text-[15px] font-bold tracking-tight truncate">{{ currentNav.label }}</h1>
            <span class="hidden md:inline text-xs text-[var(--text-muted)] truncate">
              {{ currentNav.desc }}
            </span>
          </div>
        </div>

        <div class="flex items-center gap-2 shrink-0">
          <!-- SSE 实时状态脉搏 -->
          <span
            class="hidden md:inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-1 rounded-md border"
            :class="
              store.sseConnected.value
                ? 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]'
                : 'border-[var(--warning)]/30 bg-[var(--warning-soft)] text-[var(--warning)]'
            "
            :title="store.sseConnected.value ? 'Server-Sent Events 实时事件流已连通' : '实时事件流正在重连'"
          >
            <span
              class="w-1.5 h-1.5 rounded-full"
              :class="store.sseConnected.value ? 'bg-[var(--success)] animate-pulse' : 'bg-[var(--warning)]'"
            />
            {{ store.sseConnected.value ? "实时推送在线" : "通道重连中" }}
          </span>

          <!-- 快捷命令触发栏 -->
          <button
            type="button"
            class="hidden sm:inline-flex items-center gap-2 h-8 px-2.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] hover:bg-[var(--bg-elevated)] text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] transition cursor-pointer"
            @click="store.commandPaletteOpen.value = true"
          >
            <Search class="w-3.5 h-3.5" />
            <span>搜索命令…</span>
            <kbd class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-muted)]">
              Ctrl K
            </kbd>
          </button>

          <!-- 主题切换 -->
          <button
            type="button"
            class="btn-secondary p-1.5 h-8 w-8"
            :title="store.darkMode.value ? '切换浅色瓷面主题' : '切换深色石墨主题'"
            :aria-label="store.darkMode.value ? '切换浅色主题' : '切换深色主题'"
            @click="store.toggleTheme()"
          >
            <Sun v-if="store.darkMode.value" class="w-3.5 h-3.5" />
            <Moon v-else class="w-3.5 h-3.5" />
          </button>

          <!-- 手动刷新 -->
          <button type="button" class="btn-secondary h-8 px-2.5 text-xs" @click="store.triggerGlobalRefresh()">
            <RefreshCw class="w-3.5 h-3.5" />
            <span class="hidden sm:inline">刷新</span>
          </button>
        </div>
      </header>

      <!-- 主内容容器 -->
      <main class="flex-1 px-4 py-5 lg:px-7 lg:py-6 max-w-[1540px] w-full mx-auto">
        <Transition name="view-fade" mode="out-in">
          <DashboardView v-if="store.activeView.value === 'dashboard'" key="dashboard" />
          <RepairIssuesView v-else-if="store.activeView.value === 'repair'" key="repair" />
          <ScriptReleasesView v-else-if="store.activeView.value === 'releases'" key="releases" />
          <AppReleasesView v-else-if="store.activeView.value === 'app_releases'" key="app_releases" />
          <SandboxPlaygroundView v-else-if="store.activeView.value === 'sandbox'" key="sandbox" />
          <SchoolsView v-else-if="store.activeView.value === 'schools'" key="schools" />
          <GoldenSamplesView v-else-if="store.activeView.value === 'golden'" key="golden" />
          <ConfigPolicyView v-else-if="store.activeView.value === 'config'" key="config" />
          <LogsAuditUsersView v-else-if="store.activeView.value === 'logs'" key="logs" />
        </Transition>
      </main>
    </div>

    <!-- 全局命令面板 -->
    <CommandPalette />

    <!-- 全局 Toast 提示栈 -->
    <Teleport to="body">
      <div class="fixed bottom-5 right-5 z-50 flex flex-col gap-2 w-80 max-w-[calc(100vw-2rem)]" aria-live="polite">
        <div
          v-for="t in store.toasts"
          :key="t.id"
          class="bg-[var(--bg-surface)] border border-[var(--border-strong)] rounded-xl p-3.5 flex items-start justify-between gap-2.5 text-xs"
          style="box-shadow: var(--shadow-float)"
        >
          <div class="flex items-start gap-2.5 min-w-0">
            <span
              class="w-2 h-2 rounded-full mt-1 shrink-0"
              :class="{
                'bg-[var(--success)]': t.level === 'success',
                'bg-[var(--danger)]': t.level === 'error',
                'bg-[var(--warning)]': t.level === 'warning',
                'bg-[var(--accent)]': t.level === 'info'
              }"
            />
            <div class="min-w-0">
              <div class="font-semibold text-[var(--text-primary)] leading-snug">{{ t.title }}</div>
              <div v-if="t.detail" class="text-[11px] text-[var(--text-muted)] mt-0.5 break-all leading-relaxed">{{ t.detail }}</div>
            </div>
          </div>
          <button
            type="button"
            class="text-[var(--text-muted)] hover:text-[var(--text-primary)] p-0.5 rounded cursor-pointer shrink-0"
            aria-label="关闭提示"
            @click="store.dismissToast(t.id)"
          >
            <X class="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </Teleport>
  </div>
</template>
