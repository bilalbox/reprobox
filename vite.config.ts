import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { offlineShellPlugin } from "./tools/offline-manifest.mjs";

export default defineConfig({
  plugins: [cloudflare(), offlineShellPlugin()],
  worker: { format: "es" },
});
