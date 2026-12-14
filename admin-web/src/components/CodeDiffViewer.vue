<script setup lang="ts">
/**
 * 组件说明：内置代码差异评审器。
 * 支持统一 Diff、并排 Split Diff、当前源码、父版本源码四种模式切换，
 * 附带增删行比例指示条与一键复制。
 */
import { computed, ref } from "vue";
import { Check, Copy } from "lucide-vue-next";
import { computeLineDiff } from "@/utils/format";

const props = defineProps<{
  oldCode: string;
  newCode: string;
  oldLabel?: string;
  newLabel?: string;
}>();

const mode = ref<"diff" | "split" | "new" | "old">(props.oldCode ? "diff" : "new");
const copied = ref(false);

const diffLines = computed(() => computeLineDiff(props.oldCode || "", props.newCode || ""));

const stats = computed(() => {
  let added = 0;
  let removed = 0;
  for (const line of diffLines.value) {
    if (line.type === "add") added += 1;
    if (line.type === "del") removed += 1;
  }
  const total = Math.max(1, added + removed);
  return {
    added,
    removed,
    addRatio: Math.round((added / total) * 100),
    delRatio: Math.round((removed / total) * 100)
  };
});

/** 将统一行级 Diff 对齐为左右并排行，便于代码评审 */
const splitRows = computed(() => {
  const rows: Array<{
    left?: { line: number | null; text: string; type: "del" | "same" };
    right?: { line: number | null; text: string; type: "add" | "same" };
  }> = [];
  const list = diffLines.value;
  let i = 0;
  while (i < list.length) {
    const cur = list[i];
    if (cur.type === "same") {
      rows.push({
        left: { line: cur.oldLine ?? null, text: cur.text, type: "same" },
        right: { line: cur.newLine ?? null, text: cur.text, type: "same" }
      });
      i += 1;
    } else {
      const dels: typeof list = [];
      const adds: typeof list = [];
      while (i < list.length && list[i].type === "del") {
        dels.push(list[i]);
        i += 1;
      }
      while (i < list.length && list[i].type === "add") {
        adds.push(list[i]);
        i += 1;
      }
      const maxLen = Math.max(dels.length, adds.length);
      for (let k = 0; k < maxLen; k += 1) {
        rows.push({
          left: dels[k] ? { line: dels[k].oldLine ?? null, text: dels[k].text, type: "del" } : undefined,
          right: adds[k] ? { line: adds[k].newLine ?? null, text: adds[k].text, type: "add" } : undefined
        });
      }
    }
  }
  return rows;
});

const rawLines = computed(() => (mode.value === "old" ? props.oldCode : props.newCode || "").split("\n"));

async function copyCode() {
  const content = mode.value === "old" ? props.oldCode : props.newCode;
  await navigator.clipboard.writeText(content || "");
  copied.value = true;
  window.setTimeout(() => {
    copied.value = false;
  }, 1800);
}
</script>

<template>
  <div class="rounded-xl overflow-hidden border border-[var(--border-code)] bg-[var(--bg-code)] text-slate-100">
    <!-- 顶部评审工具条 -->
    <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-[var(--bg-code-header)] border-b border-[var(--border-code)] text-xs">
      <div class="flex flex-wrap items-center gap-1">
        <button
          type="button"
          class="px-2.5 py-1 rounded-md transition cursor-pointer"
          :class="mode === 'diff' ? 'bg-white/12 text-white font-semibold' : 'text-slate-400 hover:text-slate-200'"
          @click="mode = 'diff'"
        >
          统一 Diff
        </button>
        <button
          v-if="oldCode"
          type="button"
          class="px-2.5 py-1 rounded-md transition cursor-pointer hidden md:inline-flex"
          :class="mode === 'split' ? 'bg-white/12 text-white font-semibold' : 'text-slate-400 hover:text-slate-200'"
          @click="mode = 'split'"
        >
          并排对比
        </button>
        <button
          type="button"
          class="px-2.5 py-1 rounded-md transition cursor-pointer"
          :class="mode === 'new' ? 'bg-white/12 text-white font-semibold' : 'text-slate-400 hover:text-slate-200'"
          @click="mode = 'new'"
        >
          {{ newLabel || "当前版本" }}
        </button>
        <button
          v-if="oldCode"
          type="button"
          class="px-2.5 py-1 rounded-md transition cursor-pointer"
          :class="mode === 'old' ? 'bg-white/12 text-white font-semibold' : 'text-slate-400 hover:text-slate-200'"
          @click="mode = 'old'"
        >
          {{ oldLabel || "父版本" }}
        </button>
      </div>

      <div class="flex items-center gap-3">
        <div v-if="mode === 'diff' || mode === 'split'" class="flex items-center gap-2 tabular-nums">
          <span class="text-emerald-400 font-medium">+{{ stats.added }}</span>
          <span class="text-rose-400 font-medium">-{{ stats.removed }}</span>
          <span class="hidden sm:inline-flex w-12 h-1.5 rounded-full overflow-hidden bg-slate-800">
            <span class="bg-emerald-400 h-full" :style="{ width: `${stats.addRatio}%` }" />
            <span class="bg-rose-400 h-full" :style="{ width: `${stats.delRatio}%` }" />
          </span>
        </div>
        <button
          type="button"
          class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white/8 hover:bg-white/14 text-slate-200 transition cursor-pointer"
          @click="copyCode"
        >
          <Check v-if="copied" class="w-3.5 h-3.5 text-emerald-400" />
          <Copy v-else class="w-3.5 h-3.5" />
          {{ copied ? "已复制" : "复制" }}
        </button>
      </div>
    </div>

    <!-- 代码视窗 -->
    <div class="max-h-[480px] overflow-auto code-font text-[12px] leading-[1.55]">
      <!-- 统一 Diff 模式 -->
      <template v-if="mode === 'diff'">
        <div
          v-for="(line, idx) in diffLines"
          :key="idx"
          class="flex px-2 whitespace-pre"
          :class="{
            'bg-emerald-500/12 text-emerald-200': line.type === 'add',
            'bg-rose-500/12 text-rose-200': line.type === 'del',
            'text-slate-300': line.type === 'same'
          }"
        >
          <span class="w-10 shrink-0 select-none text-right pr-2 text-slate-600 tabular-nums">{{ line.oldLine ?? "" }}</span>
          <span class="w-10 shrink-0 select-none text-right pr-2.5 border-r border-white/8 text-slate-600 tabular-nums">{{ line.newLine ?? "" }}</span>
          <span class="w-5 shrink-0 select-none text-center font-bold opacity-80">
            {{ line.type === "add" ? "+" : line.type === "del" ? "-" : " " }}
          </span>
          <span class="flex-1 pr-3">{{ line.text }}</span>
        </div>
      </template>

      <!-- 并排 Split Diff 模式 -->
      <template v-else-if="mode === 'split'">
        <div class="grid grid-cols-2 border-b border-white/8 bg-white/3 text-[11px] text-slate-400">
          <div class="px-3 py-1 border-r border-white/8">{{ oldLabel || "父版本" }}</div>
          <div class="px-3 py-1">{{ newLabel || "当前版本" }}</div>
        </div>
        <div v-for="(row, idx) in splitRows" :key="idx" class="grid grid-cols-2">
          <div
            class="flex px-2 border-r border-white/8 whitespace-pre overflow-x-auto"
            :class="row.left?.type === 'del' ? 'bg-rose-500/12 text-rose-200' : 'text-slate-300'"
          >
            <span class="w-9 shrink-0 select-none text-right pr-2 text-slate-600 tabular-nums">{{ row.left?.line ?? "" }}</span>
            <span class="flex-1 pr-2">{{ row.left?.text ?? "" }}</span>
          </div>
          <div
            class="flex px-2 whitespace-pre overflow-x-auto"
            :class="row.right?.type === 'add' ? 'bg-emerald-500/12 text-emerald-200' : 'text-slate-300'"
          >
            <span class="w-9 shrink-0 select-none text-right pr-2 text-slate-600 tabular-nums">{{ row.right?.line ?? "" }}</span>
            <span class="flex-1 pr-2">{{ row.right?.text ?? "" }}</span>
          </div>
        </div>
      </template>

      <!-- 纯源码模式（带行号槽） -->
      <template v-else>
        <div v-for="(lineText, idx) in rawLines" :key="idx" class="flex px-2 whitespace-pre text-slate-200">
          <span class="w-11 shrink-0 select-none text-right pr-3 border-r border-white/8 text-slate-600 tabular-nums">{{ idx + 1 }}</span>
          <span class="flex-1 pl-3 pr-3">{{ lineText }}</span>
        </div>
      </template>
    </div>
  </div>
</template>
