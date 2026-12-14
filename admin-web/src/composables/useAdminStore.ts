/**
 * 文件说明：全局运维状态、主题、Toast、跨页跳转上下文与 SSE 实时事件流管理。
 */

import { reactive, ref } from "vue";
import { adminApi, getStoredToken, setStoredToken, setUnauthorizedHandler } from "@/services/api";
import type { AdminRole, AdminViewKey, SandboxPrefillContext } from "@/types/admin";

export interface ToastItem {
  id: number;
  level: "info" | "success" | "warning" | "error";
  title: string;
  detail?: string;
}

export interface LiveFeedEvent {
  id: number;
  type: string;
  ts: number;
  payload: Record<string, unknown>;
}

const THEME_KEY = "dawn_admin_theme";

const authenticated = ref(false);
const checkingAuth = ref(true);
const username = ref("");
const role = ref<AdminRole>("admin");
const activeView = ref<AdminViewKey>("dashboard");
const darkMode = ref(false);
const sseConnected = ref(false);
const commandPaletteOpen = ref(false);
const selectedIssueId = ref("");
const sandboxPrefill = ref<SandboxPrefillContext | null>(null);
const refreshTick = ref(0);

const toasts = reactive<ToastItem[]>([]);
const liveEvents = reactive<LiveFeedEvent[]>([]);

let toastSeq = 0;
let eventSeq = 0;
let eventSource: EventSource | null = null;
let reconnectTimer: number | null = null;

type EventListener = (event: LiveFeedEvent) => void;
const listeners = new Set<EventListener>();

function initTheme(): void {
  const saved = localStorage.getItem(THEME_KEY);
  const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  darkMode.value = saved ? saved === "dark" : prefersDark;
  applyThemeClass();
}

function applyThemeClass(): void {
  document.documentElement.classList.toggle("dark", darkMode.value);
}

function toggleTheme(): void {
  darkMode.value = !darkMode.value;
  localStorage.setItem(THEME_KEY, darkMode.value ? "dark" : "light");
  applyThemeClass();
}

function pushToast(title: string, level: ToastItem["level"] = "info", detail = ""): void {
  const id = ++toastSeq;
  toasts.push({ id, level, title, detail });
  window.setTimeout(() => {
    const idx = toasts.findIndex((t) => t.id === id);
    if (idx >= 0) toasts.splice(idx, 1);
  }, 4500);
}

function dismissToast(id: number): void {
  const idx = toasts.findIndex((t) => t.id === id);
  if (idx >= 0) toasts.splice(idx, 1);
}

function disconnectSse(): void {
  sseConnected.value = false;
  if (reconnectTimer) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
}

async function connectSse(): Promise<void> {
  disconnectSse();
  if (!authenticated.value) return;
  try {
    const { token } = await adminApi.eventsToken();
    const es = new EventSource(`/api/v1/admin/events?streamToken=${encodeURIComponent(token)}`);
    eventSource = es;

    const handleEvent = (type: string) => (ev: MessageEvent) => {
      let parsed: any = {};
      try {
        parsed = JSON.parse(ev.data || "{}");
      } catch {
        parsed = { raw: ev.data };
      }
      const item: LiveFeedEvent = {
        id: ++eventSeq,
        type,
        ts: Number(parsed.ts || Date.now()),
        payload: parsed.payload || parsed
      };
      liveEvents.unshift(item);
      if (liveEvents.length > 80) liveEvents.pop();
      for (const fn of listeners) fn(item);

      if (type === "rollback.triggered") {
        pushToast("自动熔断回滚触发", "error", `${item.payload.name || ""}：${item.payload.reason || ""}`);
      } else if (type === "release.changed" && item.payload.autoPublished) {
        pushToast("质量分达标，已自动推校内灰度", "success", `${item.payload.scriptKey || ""} (${item.payload.rolloutPercent || 100}%)`);
      }
    };

    es.addEventListener("hello", () => {
      sseConnected.value = true;
    });
    for (const type of [
      "issue.reported",
      "repair.stage_changed",
      "repair.job_updated",
      "release.changed",
      "app_release.updated",
      "rollback.triggered",
      "config.updated",
      "runtime.log"
    ]) {
      es.addEventListener(type, handleEvent(type));
    }
    es.onerror = () => {
      sseConnected.value = false;
      es.close();
      eventSource = null;
      if (authenticated.value && !reconnectTimer) {
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          void connectSse();
        }, 6000);
      }
    };
  } catch {
    sseConnected.value = false;
  }
}

async function bootstrapSession(): Promise<void> {
  checkingAuth.value = true;
  setUnauthorizedHandler(() => {
    authenticated.value = false;
    username.value = "";
    disconnectSse();
  });
  const token = getStoredToken();
  if (!token) {
    authenticated.value = false;
    checkingAuth.value = false;
    return;
  }
  try {
    const info = await adminApi.session();
    authenticated.value = Boolean(info.authenticated);
    username.value = info.username || "";
    role.value = (info.role as AdminRole) || "admin";
    if (authenticated.value) void connectSse();
  } catch {
    authenticated.value = false;
  } finally {
    checkingAuth.value = false;
  }
}

async function login(user: string, pass: string): Promise<void> {
  const res = await adminApi.login(user, pass);
  setStoredToken(res.token);
  const info = await adminApi.session().catch(() => ({ authenticated: true, username: res.username, role: "admin" }));
  authenticated.value = true;
  username.value = info.username || res.username;
  role.value = (info.role as AdminRole) || "admin";
  pushToast("欢迎回来", "success", `已以 ${username.value} 登录控制台`);
  void connectSse();
}

async function logout(): Promise<void> {
  await adminApi.logout().catch(() => undefined);
  setStoredToken("");
  authenticated.value = false;
  username.value = "";
  disconnectSse();
}

function navigateTo(view: AdminViewKey): void {
  activeView.value = view;
}

function openIssue(issueId: string): void {
  selectedIssueId.value = issueId;
  activeView.value = "repair";
}

function openInSandbox(ctx: SandboxPrefillContext): void {
  sandboxPrefill.value = ctx;
  activeView.value = "sandbox";
}

function triggerGlobalRefresh(): void {
  refreshTick.value += 1;
}

function onLiveEvent(fn: EventListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useAdminStore() {
  return {
    authenticated,
    checkingAuth,
    username,
    role,
    activeView,
    darkMode,
    sseConnected,
    commandPaletteOpen,
    selectedIssueId,
    sandboxPrefill,
    refreshTick,
    toasts,
    liveEvents,
    initTheme,
    toggleTheme,
    pushToast,
    dismissToast,
    bootstrapSession,
    login,
    logout,
    navigateTo,
    openIssue,
    openInSandbox,
    triggerGlobalRefresh,
    onLiveEvent
  };
}
