import { useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";

export interface ContextMenuItem {
  id: string;
  label: string;
  shortcut?: string;
  tone?: "default" | "accent" | "success" | "warning" | "danger";
  dividerBefore?: boolean;
  onClick: () => void;
}

interface ContextMenuProps {
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
}

const TONE_CLASS: Record<NonNullable<ContextMenuItem["tone"]>, string> = {
  default: "text-slate-200 hover:bg-cyan-500/15 hover:text-cyan-200",
  accent: "text-cyan-300 hover:bg-cyan-500/20 hover:text-cyan-100",
  success: "text-emerald-300 hover:bg-emerald-500/20 hover:text-emerald-100",
  warning: "text-amber-300 hover:bg-amber-500/20 hover:text-amber-100",
  danger: "text-rose-300 hover:bg-rose-500/20 hover:text-rose-100",
};

export function ContextMenu({ x, y, items, onClose }: ContextMenuProps) {
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const handleClick = () => onClose();
    window.addEventListener("keydown", handleKey);
    window.addEventListener("click", handleClick);
    return () => {
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener("click", handleClick);
    };
  }, [onClose]);

  // Keep menu strictly within viewport bounds on all 4 sides
  const safeX = Math.max(8, Math.min(x, window.innerWidth - 240));
  const safeY = Math.max(8, Math.min(y, window.innerHeight - items.length * 36 - 24));

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0, scale: 0.95, y: -4 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95 }}
        transition={{ duration: 0.12 }}
        style={{ left: safeX, top: safeY }}
        onClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.preventDefault()}
        className="fcos-keep-color fixed z-50 w-56 rounded-xl bg-[#090f1d]/95 backdrop-blur-xl border border-cyan-500/35 shadow-[0_12px_40px_rgba(0,0,0,0.8),0_0_20px_rgba(6,182,212,0.18)] py-1.5"
      >
        {items.map((item) => (
          <div key={item.id}>
            {item.dividerBefore && <div className="my-1 border-t border-slate-800" />}
            <button
              onClick={() => {
                item.onClick();
                onClose();
              }}
              className={`w-full px-3 py-1.5 text-left text-xs flex items-center justify-between transition-colors ${
                TONE_CLASS[item.tone ?? "default"]
              }`}
            >
              <span>{item.label}</span>
              {item.shortcut && (
                <span className="text-[10px] font-mono text-slate-500">{item.shortcut}</span>
              )}
            </button>
          </div>
        ))}
      </motion.div>
    </AnimatePresence>
  );
}
