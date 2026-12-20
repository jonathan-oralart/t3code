import { useNavigation } from "@react-navigation/native";

import { useWorkspacePaneState } from "../layout/AdaptiveWorkspaceLayout";

/**
 * Fork: without an inspector column, Files opens as a pushed screen instead of the inspector
 * sheet, so swiping back out of a file lands on the tree. Returns false where a column exists.
 */
export function useOpenFilesAsStackScreen() {
  const navigation = useNavigation();
  const { fileInspector } = useWorkspacePaneState();
  return (thread: { readonly environmentId: string; readonly id: string }) => {
    if (fileInspector.supported) return false;
    navigation.navigate("ThreadFiles", {
      environmentId: String(thread.environmentId),
      threadId: String(thread.id),
    });
    return true;
  };
}
