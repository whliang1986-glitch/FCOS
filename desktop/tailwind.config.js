/** @type {import('tailwindcss').Config} */
export default {
  darkMode: "class",
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        sans: ["Inter", "PingFang SC", "Microsoft YaHei", "sans-serif"],
        mono: ["JetBrains Mono", "Consolas", "monospace"],
      },
      colors: {
        obsidian: "#040711",
        panel: "#0b1120",
        cyanHud: "#06b6d4",
        emeraldHud: "#10b981",
        amberHud: "#f59e0b",
        crimsonHud: "#f43f5e",
      },
    },
  },
  plugins: [],
};
