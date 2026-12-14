<script setup lang="ts">
/**
 * 视图说明：运维后台登录页。
 * 采用左右建筑分栏式编辑布局：左侧展示 Dawn Course 自愈闭环架构与核心机制，
 * 右侧提供极简高对比度登录表单，支持回车提交、密码显隐与主题切换。
 */
import { ref } from "vue";
import { ArrowRight, Eye, EyeOff, Lock, Moon, Sun } from "lucide-vue-next";
import { useAdminStore } from "@/composables/useAdminStore";

const store = useAdminStore();
const username = ref("admin");
const password = ref("");
const showPassword = ref(false);
const submitting = ref(false);
const errorText = ref("");

async function handleSubmit() {
  if (!username.value.trim() || !password.value) {
    errorText.value = "请输入管理员账号与密码";
    return;
  }
  submitting.value = true;
  errorText.value = "";
  try {
    await store.login(username.value.trim(), password.value);
  } catch (error: any) {
    errorText.value = error?.message || "登录失败，请检查账号密码";
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="min-h-screen grid grid-cols-1 lg:grid-cols-12 bg-[var(--bg-canvas)] text-[var(--text-primary)]">
    <!-- 左侧深墨架构展示区（仅桌面端展示） -->
    <section class="hidden lg:flex lg:col-span-7 bg-[#0d1016] text-slate-100 p-12 xl:p-16 flex-col justify-between relative overflow-hidden border-r border-white/8">
      <!-- 极淡网格纹理 -->
      <div
        class="absolute inset-0 opacity-25 pointer-events-none"
        style="background-image: radial-gradient(rgba(255,255,255,0.22) 1px, transparent 1px); background-size: 24px 24px;"
        aria-hidden="true"
      />

      <div class="relative z-10 flex items-center gap-3">
        <div class="w-8 h-8 rounded-lg bg-white text-[#0d1016] flex items-center justify-center">
          <svg viewBox="0 0 24 24" class="w-4.5 h-4.5" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 16h16" />
            <path d="M7 16a5 5 0 0 1 10 0" />
            <path d="M12 5v3" />
            <path d="M6.5 8.5l1.8 1.8" />
            <path d="M17.5 8.5l-1.8 1.8" />
          </svg>
        </div>
        <div>
          <div class="text-sm font-bold tracking-tight">Dawn Course</div>
          <div class="text-[11px] text-slate-400">云端脚本治理与自动修复控制台</div>
        </div>
      </div>

      <div class="relative z-10 max-w-xl space-y-8">
        <div class="space-y-3">
          <h1 class="text-3xl xl:text-4xl font-bold tracking-tight leading-[1.18] text-white">
            面向高校教务解析的<br />单条即修自愈工作台
          </h1>
          <p class="text-sm text-slate-400 leading-relaxed">
            围绕真实教务上报闭环构建：哪怕某校仅出现 1 条有效脱敏失败样本，也能在隔离沙箱验算、质量分达标后自动推校内灰度，并由异常回滚守护兜底。
          </p>
        </div>

        <!-- 编辑级极简 SVG 架构流示意 -->
        <div class="rounded-xl border border-white/10 bg-white/[0.03] p-5">
          <svg viewBox="0 0 560 96" class="w-full h-auto" fill="none" aria-label="云端脚本自愈闭环架构示意">
            <!-- 节点框 -->
            <rect x="4" y="20" width="112" height="52" rx="8" stroke="rgba(255,255,255,0.18)" fill="rgba(255,255,255,0.03)" />
            <text x="16" y="42" fill="#94a3b8" font-size="10" font-family="monospace">01 INGEST</text>
            <text x="16" y="59" fill="#f8fafc" font-size="12" font-weight="600">单条脱敏上报</text>

            <rect x="150" y="20" width="118" height="52" rx="8" stroke="rgba(59,130,246,0.55)" fill="rgba(59,130,246,0.1)" />
            <text x="162" y="42" fill="#93c5fd" font-size="10" font-family="monospace">02 SANDBOX</text>
            <text x="162" y="59" fill="#ffffff" font-size="12" font-weight="600">短防抖 + 质量分</text>

            <rect x="302" y="20" width="112" height="52" rx="8" stroke="rgba(52,211,153,0.45)" fill="rgba(52,211,153,0.08)" />
            <text x="314" y="42" fill="#6ee7b7" font-size="10" font-family="monospace">03 CANARY</text>
            <text x="314" y="59" fill="#ffffff" font-size="12" font-weight="600">校级自动灰度</text>

            <rect x="448" y="20" width="108" height="52" rx="8" stroke="rgba(255,255,255,0.18)" fill="rgba(255,255,255,0.03)" />
            <text x="460" y="42" fill="#fda4af" font-size="10" font-family="monospace">04 GUARD</text>
            <text x="460" y="59" fill="#f8fafc" font-size="12" font-weight="600">自动熔断回滚</text>

            <!-- 连接线 -->
            <path d="M116 46 H148" stroke="#64748b" stroke-width="1.4" stroke-dasharray="4 3" class="animate-flow-dash" />
            <path d="M268 46 H300" stroke="#60a5fa" stroke-width="1.4" stroke-dasharray="4 3" class="animate-flow-dash" />
            <path d="M414 46 H446" stroke="#34d399" stroke-width="1.4" stroke-dasharray="4 3" class="animate-flow-dash" />

            <!-- 底部反馈回路 -->
            <path d="M502 72 V86 H60 V74" stroke="rgba(148,163,184,0.35)" stroke-width="1.2" stroke-dasharray="3 4" />
          </svg>
        </div>

        <div class="grid grid-cols-3 gap-4 pt-2 border-t border-white/10 text-xs">
          <div>
            <div class="text-white font-semibold">校级作用域隔离</div>
            <p class="text-slate-400 mt-1 leading-relaxed">单校补丁绝不误改全网系统通用脚本</p>
          </div>
          <div>
            <div class="text-white font-semibold">隔离沙箱与黄金基线</div>
            <p class="text-slate-400 mt-1 leading-relaxed">内置在线 Runner 试跑与 6 维字段质量评分</p>
          </div>
          <div>
            <div class="text-white font-semibold">全链路可审计</div>
            <p class="text-slate-400 mt-1 leading-relaxed">SSE 实时事件流、版本 Diff 与 RBAC 管控</p>
          </div>
        </div>
      </div>

      <div class="relative z-10 text-[11px] text-slate-500 font-mono">
        Dawn Course Script Ops · RSA-Signed Cloud Distribution
      </div>
    </section>

    <!-- 右侧极简登录表单区 -->
    <section class="lg:col-span-5 flex flex-col justify-between p-6 sm:p-10">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2 lg:hidden">
          <div class="w-7 h-7 rounded-lg bg-[var(--text-primary)] text-[var(--bg-surface)] flex items-center justify-center">
            <svg viewBox="0 0 24 24" class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M4 16h16" />
              <path d="M7 16a5 5 0 0 1 10 0" />
              <path d="M12 5v3" />
            </svg>
          </div>
          <span class="text-sm font-bold">Dawn Course</span>
        </div>
        <div class="ml-auto">
          <button
            type="button"
            class="btn-secondary h-8 w-8 p-0"
            :title="store.darkMode.value ? '切换浅色主题' : '切换深色主题'"
            @click="store.toggleTheme()"
          >
            <Sun v-if="store.darkMode.value" class="w-3.5 h-3.5" />
            <Moon v-else class="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div class="w-full max-w-sm mx-auto my-auto py-8">
        <div class="mb-7">
          <h2 class="text-xl font-bold tracking-tight">登录运维控制台</h2>
          <p class="text-xs text-[var(--text-muted)] mt-1.5">使用已授权的管理员或运维员账号进入工作台</p>
        </div>

        <form class="space-y-4" @submit.prevent="handleSubmit">
          <div>
            <label for="login-username" class="block text-xs font-semibold text-[var(--text-secondary)] mb-1.5">运维账号</label>
            <input
              id="login-username"
              v-model="username"
              type="text"
              autocomplete="username"
              class="input-base w-full h-10"
              placeholder="请输入运维账号"
            />
          </div>

          <div>
            <label for="login-password" class="block text-xs font-semibold text-[var(--text-secondary)] mb-1.5">登录密码</label>
            <div class="relative">
              <input
                id="login-password"
                v-model="password"
                :type="showPassword ? 'text' : 'password'"
                autocomplete="current-password"
                class="input-base w-full h-10 pr-10"
                placeholder="请输入密码"
              />
              <button
                type="button"
                class="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                :aria-label="showPassword ? '隐藏密码' : '显示密码'"
                @click="showPassword = !showPassword"
              >
                <EyeOff v-if="showPassword" class="w-4 h-4" />
                <Eye v-else class="w-4 h-4" />
              </button>
            </div>
          </div>

          <div
            v-if="errorText"
            class="text-xs text-[var(--danger)] bg-[var(--danger-soft)] border border-[var(--danger)]/25 rounded-lg px-3 py-2.5"
            role="alert"
          >
            {{ errorText }}
          </div>

          <button type="submit" class="btn-primary w-full h-10 mt-2" :disabled="submitting">
            <Lock class="w-3.5 h-3.5" />
            <span>{{ submitting ? "正在验证身份…" : "进入运维工作台" }}</span>
            <ArrowRight v-if="!submitting" class="w-3.5 h-3.5 ml-0.5" />
          </button>
        </form>
      </div>

      <div class="text-center lg:text-left text-[11px] text-[var(--text-muted)]">
        会话采用服务端签名校验与自动过期保护
      </div>
    </section>
  </div>
</template>
