import { useEffect, useState } from "react";

interface NyClockProps {
  label: string;
  headerDark: boolean;
}

/**
 * Isolated 1-second New York clock component.
 * Keeping the 1s tick inside this leaf component eliminates full App-tree React re-renders every second.
 */
export function NyClock({ label, headerDark }: NyClockProps) {
  const [nyTime, setNyTime] = useState<string>(() =>
    new Date().toLocaleTimeString("en-US", {
      timeZone: "America/New_York",
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }) + " ET"
  );

  useEffect(() => {
    const update = () => {
      setNyTime(
        new Date().toLocaleTimeString("en-US", {
          timeZone: "America/New_York",
          hour12: false,
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        }) + " ET"
      );
    };
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="flex items-center gap-1 whitespace-nowrap px-1" title={`${label} ${nyTime}`}>
      <span className={`hidden 2xl:inline ${headerDark ? "text-[#8295A8]" : "text-slate-500"}`}>
        {label}
      </span>
      <span className={`font-semibold tabular-nums ${headerDark ? "text-[#00D9FF]" : "text-sky-700"}`}>
        {nyTime}
      </span>
    </div>
  );
}
