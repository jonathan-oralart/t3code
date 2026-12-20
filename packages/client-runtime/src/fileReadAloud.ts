import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";

const FILE_ID_PREFIX = "file:";

/** Not prefixed with a thread key, so reading a file is never taken for reading a reply. */
export const fileReadAloudId = (environmentId: string, cwd: string, relativePath: string) =>
  `${FILE_ID_PREFIX}${environmentId}:${cwd}:${relativePath}`;

export const isFileReadAloudId = (id: string) => id.startsWith(FILE_ID_PREFIX);

export const isReadAloudTextFile = (path: string) => /\.(?:txt|text)$/i.test(path);

/**
 * What a file is read from. Speech treats it as Markdown, so plain text drops the indents that
 * would make it a code block; Markdown keeps its offsets for the highlights on the rendered file.
 */
export const spokenFileText = (contents: string, plainText: boolean) =>
  plainText ? contents.replace(/^[ \t]+/gm, "") : maskMarkdownFrontmatter(contents);
