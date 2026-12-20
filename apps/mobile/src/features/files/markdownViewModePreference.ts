import Storage from "expo-sqlite/kv-store";

import { isMarkdownPreviewFile } from "./filePath";

type MarkdownViewMode = "preview" | "source";

const storageKey = "t3code.fork.markdown-view-mode";
let cachedMode: MarkdownViewMode | null = null;

function storedMarkdownViewMode(): MarkdownViewMode {
  if (cachedMode === null) {
    try {
      cachedMode = Storage.getItemSync(storageKey) === "preview" ? "preview" : "source";
    } catch {
      cachedMode = "source";
    }
  }
  return cachedMode;
}

/** Markdown opens in whichever mode was last picked; a line target still opens Source. */
export function rememberedMarkdownViewMode(
  path: string | null,
  targetLine: number | null,
): MarkdownViewMode | null {
  if (path === null || targetLine !== null || !isMarkdownPreviewFile(path)) return null;
  return storedMarkdownViewMode();
}

export function rememberMarkdownViewMode(path: string, mode: MarkdownViewMode): void {
  if (!isMarkdownPreviewFile(path)) return;
  cachedMode = mode;
  Storage.setItem(storageKey, mode).catch(() => undefined);
}
