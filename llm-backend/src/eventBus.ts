/**
 * 文件说明：运维后台实时事件总线。
 *
 * 供修复引擎、上报采集、脚本发布、自动回滚与后台日志缓冲向 SSE 通道（/api/v1/admin/events）
 * 广播结构化事件，彻底替代旧版只发心跳 ping 的空 SSE 实现。
 */

import { EventEmitter } from "node:events";

export type AdminEventType =
  | "issue.reported"
  | "repair.stage_changed"
  | "repair.job_updated"
  | "release.changed"
  | "app_release.updated"
  | "rollback.triggered"
  | "config.updated"
  | "runtime.log";

export interface AdminBroadcastEvent {
  type: AdminEventType;
  ts: number;
  payload: Record<string, unknown>;
}

const emitter = new EventEmitter();
// 允许多个运维标签页同时保持 SSE 连接
emitter.setMaxListeners(100);

/** 广播一条实时运维事件，绝不向上游调用方抛异常。 */
export function publishAdminEvent(type: AdminEventType, payload: Record<string, unknown>): void {
  try {
    const event: AdminBroadcastEvent = { type, ts: Date.now(), payload };
    emitter.emit("admin-event", event);
  } catch {
    // 事件分发失败不影响主业务
  }
}

/** 订阅运维实时事件，返回取消订阅函数。 */
export function subscribeAdminEvents(listener: (event: AdminBroadcastEvent) => void): () => void {
  emitter.on("admin-event", listener);
  return () => {
    emitter.off("admin-event", listener);
  };
}
