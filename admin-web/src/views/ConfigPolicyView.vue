<script setup lang="ts">
/**
 * 视图说明：模型、修复策略、自动回滚护栏与 LLM 成本治理中心。
 * 采用结构化编号分区与精密拨动开关，支持实时连通测试与近 14 日 LLM 用量观测。
 */
import { onMounted, ref, watch } from "vue";
import { CheckCircle2, Cpu, Gauge, Save, ShieldAlert, Zap } from "lucide-vue-next";
import { useAdminStore } from "@/composables/useAdminStore";
import { adminApi } from "@/services/api";
import type { AdminConfigPayload } from "@/types/admin";
import { formatDuration, formatNumber, formatTime } from "@/utils/format";

const store = useAdminStore();
const loading = ref(true);
const saving = ref(false);
const testingTarget = ref("");
const testResults = ref<Record<string, string>>({});
const cfg = ref<AdminConfigPayload | null>(null);
const usage = ref<any>(null);

async function load() {
  loading.value = true;
  try {
    const [c, u] = await Promise.all([adminApi.getConfig(), adminApi.llmUsage(14).catch(() => null)]);
    cfg.value = c;
    usage.value = u;
  } catch (err: any) {
    store.pushToast("加载配置失败", "error", err?.message || String(err));
  } finally {
    loading.value = false;
  }
}

async function save() {
  if (!cfg.value) return;
  saving.value = true;
  try {
    await adminApi.saveConfig(cfg.value as unknown as Record<string, unknown>);
    store.pushToast("系统配置已保存并立即热生效", "success");
    await load();
  } catch (err: any) {
    store.pushToast("保存配置失败", "error", err?.message || String(err));
  } finally {
    saving.value = false;
  }
}

async function testModel(target: "summary" | "script") {
  if (!cfg.value) return;
  testingTarget.value = target;
  try {
    const res = await adminApi.testModelConfig(
      target === "summary"
        ? {
            provider: cfg.value.summaryProviderRaw,
            model: cfg.value.summaryModelRaw,
            apiKey: cfg.value.summaryApiKey,
            baseUrl: cfg.value.summaryBaseUrl,
            extraBody: cfg.value.summaryRequestExtraJson,
            timeoutMs: cfg.value.summaryTimeoutMs
          }
        : {
            provider: cfg.value.scriptProviderRaw,
            model: cfg.value.scriptModelRaw,
            apiKey: cfg.value.scriptApiKey,
            baseUrl: cfg.value.scriptBaseUrl,
            extraBody: cfg.value.scriptRequestExtraJson,
            timeoutMs: cfg.value.scriptTimeoutMs
          }
    );
    testResults.value[target] = res.ok
      ? `连通成功 (${res.statusCode} · ${res.latencyMs}ms)`
      : `失败 (${res.errorCode} · ${res.errorSummary})`;
    store.pushToast(res.ok ? `模型 ${target === "summary" ? "1" : "2"} 连通正常` : "模型连通测试失败", res.ok ? "success" : "error", testResults.value[target]);
  } catch (err: any) {
    testResults.value[target] = err?.message || String(err);
  } finally {
    testingTarget.value = "";
  }
}

watch(() => store.refreshTick.value, () => void load());
onMounted(() => void load());
</script>

<template>
  <div v-if="cfg" class="space-y-5">
    <!-- 顶部保存栏 -->
    <div class="surface-card rounded-xl px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
      <div>
        <h3 class="section-title">云端修复策略、模型参数与成本预算</h3>
        <p class="section-subtitle mt-0.5">保存后立即失效服务端内存缓存并热生效，无需重启容器</p>
      </div>
      <button type="button" class="btn-primary" :disabled="saving" @click="save">
        <Save class="w-4 h-4" /> {{ saving ? "正在保存…" : "保存全部配置" }}
      </button>
    </div>

    <!-- 分区 01：单条即修与自动校内灰度策略 -->
    <section class="surface-card rounded-2xl p-5 space-y-5">
      <div class="flex items-center gap-2.5 pb-3 border-b border-[var(--border-subtle)]">
        <span class="font-mono text-[11px] font-bold text-[var(--accent)]">01</span>
        <Zap class="w-4 h-4 text-[var(--accent)]" />
        <h4 class="section-title">单条上报即修与校内自动灰度策略</h4>
      </div>

      <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 text-xs">
        <div>
          <label class="block font-semibold text-[var(--text-secondary)] mb-1">最小触发样本数（MIN_QUEUE_SIZE）</label>
          <input v-model.number="cfg.minQueueSize" type="number" min="1" max="50" class="input-base w-full tabular-nums" />
          <p class="text-[11px] text-[var(--text-muted)] mt-1">默认 1：即使某校仅有 1 条有效脱敏上报也触发修复</p>
        </div>
        <div>
          <label class="block font-semibold text-[var(--text-secondary)] mb-1">短防抖合并窗口（毫秒）</label>
          <input v-model.number="cfg.repairDebounceMs" type="number" min="0" step="1000" class="input-base w-full tabular-nums" />
          <p class="text-[11px] text-[var(--text-muted)] mt-1">默认 15000ms（设 0 立即触发），到期必修并合并瞬时样本</p>
        </div>
        <div>
          <label class="block font-semibold text-[var(--text-secondary)] mb-1">单校每日自动修复上限（0=不限）</label>
          <input v-model.number="cfg.maxDailyAutoRepairsPerSchool" type="number" min="0" class="input-base w-full tabular-nums" />
          <p class="text-[11px] text-[var(--text-muted)] mt-1">防止单校异常上报无限消耗模型额度</p>
        </div>
        <div>
          <label class="block font-semibold text-[var(--text-secondary)] mb-1">自动校推最低质量分（0-100）</label>
          <input v-model.number="cfg.autoCanaryMinScore" type="number" min="1" max="100" class="input-base w-full tabular-nums" />
          <p class="text-[11px] text-[var(--text-muted)] mt-1">综合课名/节次/周次/地点/教师/重复率评分，默认 70</p>
        </div>
        <div>
          <label class="block font-semibold text-[var(--text-secondary)] mb-1">自动校内灰度放量比例（1-100%）</label>
          <input v-model.number="cfg.autoCanaryRolloutPercent" type="number" min="1" max="100" class="input-base w-full tabular-nums" />
          <p class="text-[11px] text-[var(--text-muted)] mt-1">起步期用户较少默认 100% 直推本校测试，后续可按需下调</p>
        </div>
      </div>

      <!-- 精密开关行 -->
      <div class="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
        <button
          type="button"
          class="surface-subtle rounded-xl px-4 py-3 flex items-center justify-between gap-3 text-left cursor-pointer"
          role="switch"
          :aria-checked="cfg.autoCanaryEnabled"
          @click="cfg.autoCanaryEnabled = !cfg.autoCanaryEnabled"
        >
          <div class="text-xs">
            <div class="font-semibold text-[var(--text-primary)]">质量分达标自动推校内灰度</div>
            <div class="text-[11px] text-[var(--text-muted)] mt-0.5">无需人工点击即可向报障学校自动下发灰度脚本</div>
          </div>
          <span class="switch-track" :data-checked="cfg.autoCanaryEnabled"><span class="switch-thumb" /></span>
        </button>

        <button
          type="button"
          class="surface-subtle rounded-xl px-4 py-3 flex items-center justify-between gap-3 text-left cursor-pointer"
          role="switch"
          :aria-checked="cfg.singleSampleForceSchoolScope"
          @click="cfg.singleSampleForceSchoolScope = !cfg.singleSampleForceSchoolScope"
        >
          <div class="text-xs">
            <div class="font-semibold text-[var(--text-primary)]">单样本强制锁定校级作用域</div>
            <div class="text-[11px] text-[var(--text-muted)] mt-0.5">强制 scope_kind=school，确保 1 条样本绝不误改全网通用脚本</div>
          </div>
          <span class="switch-track" :data-checked="cfg.singleSampleForceSchoolScope"><span class="switch-thumb" /></span>
        </button>
      </div>
    </section>

    <!-- 分区 02：自动回滚守护与并发预算护栏 -->
    <section class="surface-card rounded-2xl p-5 space-y-5">
      <div class="flex items-center justify-between gap-2 pb-3 border-b border-[var(--border-subtle)]">
        <div class="flex items-center gap-2.5">
          <span class="font-mono text-[11px] font-bold text-[var(--danger)]">02</span>
          <ShieldAlert class="w-4 h-4 text-[var(--danger)]" />
          <h4 class="section-title">自动熔断回滚守护与并发/预算闸门</h4>
        </div>
        <button
          type="button"
          class="inline-flex items-center gap-2 text-xs cursor-pointer"
          role="switch"
          :aria-checked="cfg.autoRollbackEnabled"
          @click="cfg.autoRollbackEnabled = !cfg.autoRollbackEnabled"
        >
          <span class="font-semibold text-[var(--text-secondary)]">自动回滚守护</span>
          <span class="switch-track" :data-checked="cfg.autoRollbackEnabled"><span class="switch-thumb" /></span>
        </button>
      </div>

      <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4 text-xs">
        <div>
          <label class="block font-semibold text-[var(--text-secondary)] mb-1">熔断最小事件数</label>
          <input v-model.number="cfg.autoRollbackMinEvents" type="number" min="1" class="input-base w-full tabular-nums" />
          <p class="text-[11px] text-[var(--text-muted)] mt-1">起步小基数默认 3 次即可触发止损</p>
        </div>
        <div>
          <label class="block font-semibold text-[var(--text-secondary)] mb-1">熔断异常率阈值（0.1-1.0）</label>
          <input v-model.number="cfg.autoRollbackFailureRate" type="number" min="0.1" max="1" step="0.05" class="input-base w-full tabular-nums" />
        </div>
        <div>
          <label class="block font-semibold text-[var(--text-secondary)] mb-1">每日 LLM 预算上限（0=不限）</label>
          <input v-model.number="cfg.dailyLlmBudget" type="number" min="0" step="0.5" class="input-base w-full tabular-nums" />
        </div>
        <div>
          <label class="block font-semibold text-[var(--text-secondary)] mb-1">全局并发修复作业上限</label>
          <input v-model.number="cfg.maxConcurrentRepairJobs" type="number" min="1" max="16" class="input-base w-full tabular-nums" />
        </div>
        <div>
          <label class="block font-semibold text-[var(--text-secondary)] mb-1">单次作业最大迭代轮数</label>
          <input v-model.number="cfg.maxRepairRounds" type="number" min="1" max="10" class="input-base w-full tabular-nums" />
        </div>
        <div>
          <label class="block font-semibold text-[var(--text-secondary)] mb-1">同工单最大自动尝试次数</label>
          <input v-model.number="cfg.maxRepairAttempts" type="number" min="1" max="20" class="input-base w-full tabular-nums" />
        </div>
        <div class="md:col-span-2">
          <label class="block font-semibold text-[var(--text-secondary)] mb-1">单作业总超时 / 沙箱单次超时 (ms)</label>
          <div class="grid grid-cols-2 gap-2">
            <input v-model.number="cfg.repairTimeoutMs" type="number" min="30000" step="10000" class="input-base w-full tabular-nums" title="修复总超时" />
            <input v-model.number="cfg.runnerTimeoutMs" type="number" min="1000" step="1000" class="input-base w-full tabular-nums" title="沙箱单次超时" />
          </div>
        </div>
      </div>
    </section>

    <!-- 分区 03：模型 1 & 模型 2 路由 -->
    <section class="grid grid-cols-1 xl:grid-cols-2 gap-5">
      <div class="surface-card rounded-2xl p-5 space-y-3.5 text-xs">
        <div class="flex items-center justify-between pb-3 border-b border-[var(--border-subtle)]">
          <div class="flex items-center gap-2">
            <span class="font-mono text-[11px] font-bold text-[var(--info)]">03A</span>
            <Cpu class="w-4 h-4 text-[var(--info)]" />
            <h4 class="section-title">模型 1：诊断与云端解析（低成本）</h4>
          </div>
          <button type="button" class="btn-secondary text-xs py-1 px-2.5" :disabled="testingTarget === 'summary'" @click="testModel('summary')">
            <CheckCircle2 class="w-3.5 h-3.5" /> {{ testingTarget === "summary" ? "测试中…" : "连通测试" }}
          </button>
        </div>
        <div v-if="testResults.summary" class="text-[11px] text-[var(--accent)] font-medium">{{ testResults.summary }}</div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">Provider</label>
            <select v-model="cfg.summaryProviderRaw" class="input-base w-full">
              <option value="auto">auto</option>
              <option value="gpt">OpenAI (gpt)</option>
              <option value="gemini">Gemini</option>
              <option value="deepseek">DeepSeek</option>
              <option value="qwen">通义千问</option>
              <option value="glm">智谱 GLM</option>
            </select>
          </div>
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">模型名</label>
            <input v-model="cfg.summaryModelRaw" type="text" class="input-base w-full font-mono" />
          </div>
          <div class="col-span-2">
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">API Key</label>
            <input v-model="cfg.summaryApiKey" type="password" autocomplete="new-password" class="input-base w-full font-mono" />
          </div>
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">Base URL（留空用默认）</label>
            <input v-model="cfg.summaryBaseUrl" type="text" class="input-base w-full" />
          </div>
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">请求超时 (ms)</label>
            <input v-model.number="cfg.summaryTimeoutMs" type="number" min="3000" step="1000" class="input-base w-full tabular-nums" />
          </div>
        </div>
      </div>

      <div class="surface-card rounded-2xl p-5 space-y-3.5 text-xs">
        <div class="flex items-center justify-between pb-3 border-b border-[var(--border-subtle)]">
          <div class="flex items-center gap-2">
            <span class="font-mono text-[11px] font-bold text-[var(--accent)]">03B</span>
            <Cpu class="w-4 h-4 text-[var(--accent)]" />
            <h4 class="section-title">模型 2：脚本修复生成（主力强模型）</h4>
          </div>
          <button type="button" class="btn-secondary text-xs py-1 px-2.5" :disabled="testingTarget === 'script'" @click="testModel('script')">
            <CheckCircle2 class="w-3.5 h-3.5" /> {{ testingTarget === "script" ? "测试中…" : "连通测试" }}
          </button>
        </div>
        <div v-if="testResults.script" class="text-[11px] text-[var(--accent)] font-medium">{{ testResults.script }}</div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">Provider</label>
            <select v-model="cfg.scriptProviderRaw" class="input-base w-full">
              <option value="auto">auto</option>
              <option value="gpt">OpenAI (gpt)</option>
              <option value="gemini">Gemini</option>
              <option value="deepseek">DeepSeek</option>
              <option value="qwen">通义千问</option>
              <option value="glm">智谱 GLM</option>
            </select>
          </div>
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">模型名</label>
            <input v-model="cfg.scriptModelRaw" type="text" class="input-base w-full font-mono" />
          </div>
          <div class="col-span-2">
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">API Key</label>
            <input v-model="cfg.scriptApiKey" type="password" autocomplete="new-password" class="input-base w-full font-mono" />
          </div>
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">Base URL（留空用默认）</label>
            <input v-model="cfg.scriptBaseUrl" type="text" class="input-base w-full" />
          </div>
          <div>
            <label class="block font-semibold text-[var(--text-secondary)] mb-1">请求超时 (ms)</label>
            <input v-model.number="cfg.scriptTimeoutMs" type="number" min="5000" step="1000" class="input-base w-full tabular-nums" />
          </div>
        </div>
      </div>
    </section>

    <!-- 分区 04：LLM 14 日用量与成本看板 -->
    <section v-if="usage" class="surface-card rounded-2xl overflow-hidden">
      <div class="px-5 py-4 border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <span class="font-mono text-[11px] font-bold text-[var(--success)]">04</span>
          <Gauge class="w-4 h-4 text-[var(--success)]" />
          <h4 class="section-title">LLM 用量与成本观测（近 14 天）</h4>
        </div>
        <div class="text-xs text-[var(--text-muted)] tabular-nums">
          今日调用 <strong class="text-[var(--text-primary)]">{{ formatNumber(usage.today?.calls) }}</strong> 次 · {{ formatNumber(usage.today?.totalTokens) }} Tokens · 估算 ¥{{ Number(usage.today?.estimatedCost || 0).toFixed(4) }}
        </div>
      </div>
      <div class="overflow-x-auto">
        <table class="ops-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>目标 / 模型</th>
              <th>工单</th>
              <th>Tokens</th>
              <th>耗时</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="log in (usage.recent || []).slice(0, 20)" :key="log.id">
              <td class="text-[var(--text-muted)] tabular-nums text-[11px]">{{ formatTime(log.createdAt) }}</td>
              <td class="font-mono">{{ log.target }} · {{ log.model }}</td>
              <td class="font-mono text-[11px]">{{ log.issueId || "-" }}</td>
              <td class="tabular-nums">{{ formatNumber(log.totalTokens) }}</td>
              <td class="tabular-nums">{{ formatDuration(log.latencyMs) }}</td>
              <td>
                <span class="badge" :class="log.ok ? 'badge-success' : 'badge-danger'">{{ log.ok ? "成功" : log.errorCode || "失败" }}</span>
              </td>
            </tr>
            <tr v-if="!(usage.recent || []).length">
              <td colspan="6" class="py-10 text-center text-[var(--text-muted)]">暂无 LLM 调用记录</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
  <div v-else class="surface-card rounded-2xl p-16 text-center text-xs text-[var(--text-muted)]">
    {{ loading ? "加载配置中…" : "无法加载配置" }}
  </div>
</template>
