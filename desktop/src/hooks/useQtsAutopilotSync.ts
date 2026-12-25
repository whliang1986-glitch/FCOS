import { useCallback, useEffect, useState } from "react";
import {
  fetchQtsAutonomousLoopState,
  fetchQtsPendingInbox,
  QtsAutonomousLoopState,
  QtsPendingInboxSnapshot,
  resolveQtsInboxItem,
  setAutonomousIntelEnabled,
  toggleQtsAutonomousLoop,
} from "../utils/qtsBridge";

/**
 * 统一封装 FCOS × QTS 全自动控制面、后台态势同步与「待拍板收件箱」状态，
 * 从 App.tsx 拆出以降低主容器复杂度与不必要重渲染。
 */
export function useQtsAutopilotSync(params: {
  autopilotAiEnabled: boolean;
  qtsOnline: boolean;
  onToast: (msg: string) => void;
}) {
  const { autopilotAiEnabled, qtsOnline, onToast } = params;
  const [qtsLoopState, setQtsLoopState] = useState<QtsAutonomousLoopState | null>(null);
  const [pendingInbox, setPendingInbox] = useState<QtsPendingInboxSnapshot | null>(null);
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  // 同步全自动总开关至 Rust 24×7 后台市场扫描守护
  useEffect(() => {
    void setAutonomousIntelEnabled(autopilotAiEnabled);
  }, [autopilotAiEnabled]);

  const refreshNow = useCallback(
    async (alignToggle = false) => {
      if (!qtsOnline) return;
      const [st, inbox] = await Promise.all([
        fetchQtsAutonomousLoopState(),
        fetchQtsPendingInbox(),
      ]);
      if (st) {
        if (alignToggle && st.autonomous_enabled !== autopilotAiEnabled) {
          const updated = await toggleQtsAutonomousLoop(autopilotAiEnabled);
          setQtsLoopState(updated ?? st);
        } else {
          setQtsLoopState(st);
        }
      }
      if (inbox) {
        setPendingInbox(inbox);
      }
    },
    [autopilotAiEnabled, qtsOnline]
  );

  // QTS 联机时立即对齐并每 30 秒静默刷新态势与待拍板收件箱（窗口隐藏时跳过）
  useEffect(() => {
    if (!qtsOnline) {
      setQtsLoopState(null);
      setPendingInbox(null);
      return;
    }
    let alive = true;
    const run = async (align: boolean) => {
      if (!alive) return;
      if (!align && typeof document !== "undefined" && document.hidden) return;
      await refreshNow(align);
    };
    void run(true);
    const timer = window.setInterval(() => {
      void run(false);
    }, 30_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [qtsOnline, refreshNow]);

  const handleResolveInboxItem = useCallback(
    async (itemType: "approval" | "shadow", itemId: string, approve: boolean) => {
      setResolvingId(itemId);
      try {
        const res = await resolveQtsInboxItem({ itemType, itemId, approve });
        if (res.ok) {
          onToast(
            approve
              ? `已批准并落盘审计（仅晋升 PAPER 模拟盘 · LIVE 实盘硬锁）`
              : `已忽略/驳回该待拍板事项并留痕`
          );
          await refreshNow(false);
        } else {
          onToast(`处理失败：${res.error || "请检查 QTS 连接"}`);
        }
      } finally {
        setResolvingId(null);
      }
    },
    [onToast, refreshNow]
  );

  return {
    qtsLoopState,
    setQtsLoopState,
    pendingInbox,
    resolvingId,
    refreshQtsAutopilot: refreshNow,
    handleResolveInboxItem,
  };
}
