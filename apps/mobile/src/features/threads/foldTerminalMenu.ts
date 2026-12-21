import type { AppBarMenu } from "../../components/ui/AppBar.types";

/** The side chat button has the terminal's place in the bar, so Terminal moves into the thread menu. */
export function foldTerminalMenu(
  threadMenu: AppBarMenu | null | undefined,
  terminalMenu: AppBarMenu | null,
): ReadonlyArray<AppBarMenu> {
  if (!threadMenu) return terminalMenu ? [terminalMenu] : [];
  if (!terminalMenu) return [threadMenu];
  const terminal = {
    id: "thread-terminal",
    title: terminalMenu.title,
    icon: "terminal",
    items: terminalMenu.items,
  };
  return [{ ...threadMenu, items: [...threadMenu.items, terminal] }];
}
