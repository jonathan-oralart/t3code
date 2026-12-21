import { requireOptionalNativeModule } from "expo";

/**
 * Whether tables draw read aloud's highlights by the word. False in a client built before this
 * module shipped, or when the Markdown library changed too much for it to hook into.
 */
export const readAloudTableWords =
  requireOptionalNativeModule<{ install: () => boolean }>("T3ReadAloudTables")?.install() ?? false;
