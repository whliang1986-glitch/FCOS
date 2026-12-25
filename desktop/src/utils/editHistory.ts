export interface EditLogEntry {
  id: string;
  time: string;
  module: string;
  detail: string;
}

const STORAGE_KEY = "fcos_edit_audit_log_v1";

export function getEditLogs(): EditLogEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return parsed as EditLogEntry[];
    }
  } catch {
    // ignore
  }
  return [
    {
      id: "init-1",
      time: "05:30:00",
      module: "系统初始化",
      detail: "已加载 9 个个性化智能体与本地配置",
    },
  ];
}

export function recordEditLog(module: string, detail: string) {
  const now = new Date();
  const time = now.toTimeString().slice(0, 8);
  const entry: EditLogEntry = {
    id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    time,
    module,
    detail,
  };
  const next = [entry, ...getEditLogs()].slice(0, 50);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore quota error
  }
  window.dispatchEvent(new Event("fcos-edit-log-updated"));
}

export function clearEditLogs() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([]));
  } catch {
    // ignore quota error
  }
  window.dispatchEvent(new Event("fcos-edit-log-updated"));
}
