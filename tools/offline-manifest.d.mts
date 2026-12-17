import type { Plugin } from "vite";

export const SHELL_PLACEHOLDER: string;
export function collectShellFiles(outDir: string): string[];
export function shellVersion(outDir: string, files: string[]): string;
export function shellUrls(files: string[]): string[];
export function injectShell(template: string, shell: { version: string; urls: string[] }): string;
export function writeOfflineShell(outDir: string): { version: string; urls: string[] };
export function offlineShellPlugin(): Plugin;
