<script setup lang="ts">
/**
 * 视图说明：实时运行日志（SSE 增量 tail）、操作审计追踪与 RBAC 运维账号管理。
 */
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { Download, KeyRound, Plus, RefreshCw, Shield, Trash2, UserCog } from "lucide-vue-next";
import { useAdminStore } from "@/composables/useAdminStore";
import { adminApi } from "@/services/api";
import { formatTime } from "@/utils/format";

const store = useAdminStore();
const subTab = ref<"logs" | "audit" | "users">("logs");

// 运行日志
const logSource = ref("all");
const logLimit = ref(500);
const logKeyword = ref("");
const logPayload = ref<any>(null);
const liveLines = ref<string[]>([]);

// 操作审计
const auditList = ref<any[]>([]);
const auditActionFilter = ref("");

// 账号管理
const users = ref<any[]>([]);
const newUser = ref({ username: "", password: "", role: "operator" });

const displayLines = computed(() => {
  const base = logPayload.value?.lines || [];
  const merged = [...base, ...liveLines.value];
  const kw = logKeyword.value.trim().toLowerCase();
  if (!kw) return merged;
  return merged.filter((line: string) => line.toLowerCase().includes(kw));
});

async function loadLogs() {
  try {
    logPayload.value = await adminApi.runtimeLogs(logSource.value, logLimit.value);
    liveLines.value = [];
  } catch (err: any) {
    store.pushToast("加载运行日志失败", "error", err?.message || String(err));
  }
}

async function loadAudits() {
  try {
    const res = await adminApi.auditLogs(200, auditActionFilter.value);
    auditList.value = res.list || [];
  } catch (err: any) {
    store.pushToast("加载审计日志失败", "error", err?.message || String(err));
  }
}

async function loadUsers() {
  try {
    const res = await adminApi.listUsers();
    users.value = res.list || [];
  } catch (err: any) {
    store.pushToast("加载账号列表失败", "error", err?.message || String(err));
  }
}

function downloadLogs() {
  const blob = new Blob([displayLines.value.join("\n")], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `dawncourse-logs-${logSource.value}-${Date.now()}.log`;
  a.click();
  URL.revokeObjectURL(url);
}

async function createAccount() {
  if (!newUser.value.username.trim() || !newUser.value.password) return;
  try {
    await adminApi.createUser(newUser.value.username.trim(), newUser.value.password, newUser.value.role);
    newUser.value = { username: "", password: "", role: "operator" };
    store.pushToast("新增运维账号成功", "success");
    await loadUsers();
  } catch (err: any) {
    store.pushToast("创建账号失败", "error", err?.message || String(err));
  }
}

async function resetPass(username: string) {
  const pw = window.prompt(`为账号 ${username} 设置新密码（至少 4 位，修改后旧会话自动失效）：`);
  if (!pw?.trim()) return;
  try {
    await adminApi.resetUserPassword(username, pw.trim());
    store.pushToast("密码已更新，旧登录态已失效", "success", username);
  } catch (err: any) {
    store.pushToast("修改密码失败", "error", err?.message || String(err));
  }
}

async function changeRole(username: string, role: string) {
  try {
    await adminApi.updateUserRole(username, role);
    store.pushToast("账号角色已更新", "success", `${username} -> ${role}`);
    await loadUsers();
  } catch (err: any) {
    store.pushToast("调整角色失败", "error", err?.message || String(err));
  }
}

async function removeUser(username: string) {
  if (!window.confirm(`确认删除运维账号 ${username}？`)) return;
  try {
    await adminApi.deleteUser(username);
    store.pushToast("账号已删除", "info", username);
    await loadUsers();
  } catch (err: any) {
    store.pushToast("删除失败", "error", err?.message || String(err));
  }
}

const unsub = store.onLiveEvent((evt) => {
  if (evt.type === "runtime.log" && evt.payload.line) {
    liveLines.value.push(`[live] ${evt.payload.line}`);
    if (liveLines.value.length > 200) liveLines.value.shift();
  }
});

watch(() => store.refreshTick.value, () => {
  if (subTab.value === "logs") void loadLogs();
  else if (subTab.value === "audit") void loadAudits();
  else void loadUsers();
});

onMounted(() => {
  void loadLogs();
  void loadAudits();
  void loadUsers();
});
onUnmounted(() => unsub());
</script>

<template>
  <div class="space-y-5">
    <div class="segmented-control">
      <button
        v-for="tab in [
          { key: 'logs', label: '服务端实时运行日志' },
          { key: 'audit', label: `操作审计追踪 (${auditList.length})` },
          { key: 'users', label: `运维账号与 RBAC (${users.length})` }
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

    <!-- 运行日志 -->
    <template v-if="subTab === 'logs'">
      <section class="surface-card rounded-xl px-4 py-3 flex flex-wrap items-center gap-2.5">
        <select v-model="logSource" class="input-base text-xs" @change="loadLogs">
          <option value="all">全部来源</option>
          <option value="backend">llm-backend</option>
          <option value="nginx_access">nginx 访问日志</option>
          <option value="nginx_error">nginx 错误日志</option>
          <option value="admin">管理后台缓存</option>
        </select>
        <input v-model.number="logLimit" type="number" min="100" max="10000" step="100" class="input-base text-xs w-28 tabular-nums" />
        <input v-model="logKeyword" type="text" class="input-base text-xs flex-1 min-w-[200px]" placeholder="关键词过滤日志行…" />
        <button type="button" class="btn-secondary text-xs" @click="loadLogs"><RefreshCw class="w-3.5 h-3.5" /> 重新加载</button>
        <button type="button" class="btn-secondary text-xs" @click="downloadLogs"><Download class="w-3.5 h-3.5" /> 导出</button>
      </section>

      <section v-if="logPayload?.sourceDetails" class="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div v-for="s in logPayload.sourceDetails" :key="s.key" class="surface-card rounded-xl p-3.5 text-xs">
          <div class="flex items-center justify-between gap-2">
            <span class="font-semibold text-[var(--text-primary)]">{{ s.label }}</span>
            <span class="badge tabular-nums" :class="s.missing ? 'badge-warning' : 'badge-success'">
              {{ s.missing ? "文件缺失" : `${s.lineCount} 行` }}
            </span>
          </div>
          <div class="text-[11px] text-[var(--text-muted)] font-mono truncate mt-1.5">{{ s.path }}</div>
        </div>
      </section>

      <section class="rounded-2xl overflow-hidden border border-[var(--border-code)] bg-[var(--bg-code)]">
        <div class="px-4 py-2 bg-[var(--bg-code-header)] border-b border-[var(--border-code)] flex items-center justify-between text-[11px] font-mono text-slate-400">
          <span>runtime-stream · {{ logSource }}</span>
          <span class="tabular-nums">{{ displayLines.length }} 行输出</span>
        </div>
        <pre class="code-font text-[11px] leading-[1.6] text-slate-200 p-4 max-h-[60vh] overflow-auto whitespace-pre-wrap break-all m-0">{{ displayLines.join("\n") || "暂无日志输出" }}</pre>
      </section>
    </template>

    <!-- 操作审计 -->
    <template v-else-if="subTab === 'audit'">
      <section class="surface-card rounded-xl px-4 py-3 flex flex-wrap items-center gap-2.5">
        <Shield class="w-4 h-4 text-[var(--accent)]" />
        <select v-model="auditActionFilter" class="input-base text-xs" @change="loadAudits">
          <option value="">全部操作类型</option>
          <option value="publish_release">publish_release（发布）</option>
          <option value="rollback_release">rollback_release（回滚）</option>
          <option value="disable_release">disable_release（停用熔断）</option>
          <option value="update_config">update_config（策略配置变更）</option>
          <option value="create_golden_sample">create_golden_sample（黄金用例）</option>
          <option value="promote_to_system">promote_to_system（校级升系统）</option>
        </select>
        <button type="button" class="btn-secondary text-xs ml-auto" @click="loadAudits"><RefreshCw class="w-3.5 h-3.5" /> 刷新</button>
      </section>
      <section class="surface-card rounded-2xl overflow-hidden">
        <div class="overflow-x-auto">
          <table class="ops-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>操作者</th>
                <th>动作</th>
                <th>目标</th>
                <th>详情</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="a in auditList" :key="a.id">
                <td class="text-[var(--text-muted)] tabular-nums text-[11px]">{{ formatTime(a.createdAt) }}</td>
                <td class="font-semibold text-[var(--text-primary)]">{{ a.actor }}</td>
                <td><span class="badge badge-info font-mono">{{ a.action }}</span></td>
                <td class="font-mono text-[11px]">{{ a.targetType }} / {{ a.targetId }}</td>
                <td class="font-mono text-[11px] text-[var(--text-muted)] max-w-md truncate">{{ JSON.stringify(a.detail) }}</td>
              </tr>
              <tr v-if="!auditList.length">
                <td colspan="5" class="py-10 text-center text-[var(--text-muted)]">暂无审计记录</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>

    <!-- 账号与 RBAC -->
    <template v-else>
      <section class="surface-card rounded-2xl p-5 space-y-3.5">
        <div class="flex items-center gap-2"><UserCog class="w-4 h-4 text-[var(--accent)]" /><h4 class="section-title">新增运维账号</h4></div>
        <div class="flex flex-wrap gap-2.5 text-xs">
          <input v-model="newUser.username" type="text" class="input-base w-44" placeholder="账号（3-32位）" />
          <input v-model="newUser.password" type="password" autocomplete="new-password" class="input-base w-48" placeholder="密码（至少4位）" />
          <select v-model="newUser.role" class="input-base">
            <option value="admin">admin（超管）</option>
            <option value="operator">operator（运维发布）</option>
            <option value="viewer">viewer（只读巡检）</option>
          </select>
          <button type="button" class="btn-primary text-xs" @click="createAccount"><Plus class="w-3.5 h-3.5" /> 创建账号</button>
        </div>
      </section>

      <section class="surface-card rounded-2xl overflow-hidden">
        <div class="overflow-x-auto">
          <table class="ops-table">
            <thead>
              <tr>
                <th>账号</th>
                <th>RBAC 角色</th>
                <th>最近登录</th>
                <th class="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="u in users" :key="u.username">
                <td class="font-semibold text-[var(--text-primary)]">
                  {{ u.username }}
                  <span v-if="u.isBuiltin" class="badge badge-accent ml-1.5">内置</span>
                </td>
                <td>
                  <select
                    :value="u.role || 'admin'"
                    :disabled="u.isBuiltin"
                    class="input-base text-xs py-1"
                    @change="changeRole(u.username, ($event.target as HTMLSelectElement).value)"
                  >
                    <option value="admin">admin</option>
                    <option value="operator">operator</option>
                    <option value="viewer">viewer</option>
                  </select>
                </td>
                <td class="text-[var(--text-muted)] tabular-nums text-[11px]">{{ formatTime(u.lastLoginAt) }}</td>
                <td class="text-right space-x-1.5">
                  <button type="button" class="btn-secondary text-xs py-1 px-2.5" @click="resetPass(u.username)">
                    <KeyRound class="w-3.5 h-3.5" /> 重置密码
                  </button>
                  <button v-if="!u.isBuiltin" type="button" class="btn-danger text-xs py-1 px-2" title="删除账号" @click="removeUser(u.username)">
                    <Trash2 class="w-3.5 h-3.5" />
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </div>
</template>
