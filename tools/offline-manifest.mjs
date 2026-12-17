// Build-time offline shell manifest for public/sw.js.
//
// After the client build is written, list every file the browser app needs
// (HTML, emitted JS/CSS, module workers, imported assets, v86 WASM, graphics
// adapter and BIOS), hash paths and contents into a cache version, and inject
// both into the emitted sw.js. Runs as a Vite writeBundle hook so it is part of
// every production build, including delegated deploy builds.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SHELL_PLACEHOLDER = "/*__REPROBOX_SHELL__*/ null";
const EXCLUDED_NAMES = new Set(["sw.js", "_headers", "_redirects"]);

/** Root-relative URLs of every shell file under `outDir`, sorted. */
export function collectShellFiles(outDir) {
  const files = [];
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const url = `${prefix}/${name}`;
      if (statSync(full).isDirectory()) {
        if (name === "artifacts" || name.startsWith(".")) continue; // VM images live in OPFS
        walk(full, url);
      } else if (!EXCLUDED_NAMES.has(name) && !name.endsWith(".map")) {
        files.push(url);
      }
    }
  };
  walk(outDir, "");
  return files.sort();
}

/** Content version over sorted paths and bytes. */
export function shellVersion(outDir, files) {
  const hash = createHash("sha256");
  for (const url of files) {
    hash.update(url);
    hash.update("\0");
    hash.update(readFileSync(join(outDir, url)));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * Navigation root first, then every file. The HTML is cached only as "/":
 * Cloudflare's default html_handling answers /index.html with a 307 to "/",
 * and a redirected response cannot satisfy a navigation.
 */
export function shellUrls(files) {
  return ["/", ...files.filter((url) => url !== "/index.html")];
}

export function injectShell(template, shell) {
  if (!template.includes(SHELL_PLACEHOLDER)) {
    throw new Error("sw.js template is missing the shell placeholder");
  }
  return template.replace(SHELL_PLACEHOLDER, JSON.stringify(shell));
}

/** Rewrites outDir/sw.js with the shell list. Returns the injected shell. */
export function writeOfflineShell(outDir) {
  const swPath = join(outDir, "sw.js");
  if (!existsSync(swPath)) throw new Error(`No sw.js in ${outDir}`);
  if (!existsSync(join(outDir, "index.html"))) throw new Error(`No index.html in ${outDir}`);
  const files = collectShellFiles(outDir);
  const shell = { version: shellVersion(outDir, files), urls: shellUrls(files) };
  writeFileSync(swPath, injectShell(readFileSync(swPath, "utf8"), shell));
  return shell;
}

/** Vite plugin: inject the shell into the client build's sw.js. */
export function offlineShellPlugin() {
  return {
    name: "reprobox-offline-shell",
    apply: "build",
    applyToEnvironment(environment) {
      return environment.name === "client";
    },
    writeBundle: {
      sequential: true,
      order: "post",
      handler(options) {
        const shell = writeOfflineShell(options.dir);
        this.info?.(`offline shell ${shell.version}: ${shell.urls.length} URLs`);
      },
    },
  };
}
