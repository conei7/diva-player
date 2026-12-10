import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  // 環境変数 VITE_API_TARGET があればそれを使い、無ければ localhost を使う
  const apiTarget = env.VITE_API_TARGET || "http://localhost:5000";

  return {
    plugins: [react(), tailwindcss()],
    base: env.VITE_BASE_PATH || "/diva-player/",
    build: {
      rolldownOptions: {
        output: {
          // vite 8.4 merges the small startup chunks into the entry, which pushed the
          // entry past the 400 KiB budget. React gets its own chunk so the entry
          // stays small; the whole startup graph is still checked against 436 KiB.
          codeSplitting: {
            groups: [
              { name: "react-vendor", test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            ],
          },
        },
      },
    },
    server: {
      allowedHosts: true,
      proxy: {
        "/invidious-api": {
          target: "https://inv.nadeko.net",
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/invidious-api/, ""),
        },
        "/backend-api": {
          target: apiTarget,
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/backend-api/, ""),
        },
      },
    },
  };
});
