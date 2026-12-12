import type { Element, Root, RootContent } from "hast";

// Not `table`: each row is read as its own block.
const SPEECH_BLOCK_TAGS = new Set(["p", "li", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "pre"]);

/** Tags block elements with their markdown range so read aloud can find the block it reads. */
export function rehypeSpeechOffsets(node: Root | RootContent, offset: number) {
  if (offset && node.type === "element") {
    const { dataMathStart, dataMathEnd } = node.properties;
    if (typeof dataMathStart === "number" && typeof dataMathEnd === "number") {
      node.properties.dataMathStart = dataMathStart + offset;
      node.properties.dataMathEnd = dataMathEnd + offset;
    }
  }
  if (node.type === "element" && SPEECH_BLOCK_TAGS.has(node.tagName)) tag(node, offset);
  if ("children" in node) for (const child of node.children) rehypeSpeechOffsets(child, offset);
}

function tag(node: Element, offset: number) {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start !== undefined && end !== undefined)
    node.properties = {
      ...node.properties,
      dataSpeechStart: start + offset,
      dataSpeechEnd: end + offset,
    };
}
