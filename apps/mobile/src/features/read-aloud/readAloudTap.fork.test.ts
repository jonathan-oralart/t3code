import { expect, it } from "vite-plus/test";
import { readAloudSelectionSource, readAloudTapSource } from "./readAloudTap";

const markdown =
  "![Chart](chart.png)\n\n# Rules\n\nThe rules [the plan](plan.md) puts in place of [docs/effect.md](../effect.md). Two pilots.\n\n" +
  "Every API was found.\n\n| Here |\n| --- |\n| Every API |\n\n> See [the plan](plan.md) first.";
const raw = [
  "\uFFFC",
  "Rules\nThe rules \uFFFC puts in place of \uFFFC. Two pilots.\nEvery API was found.",
  "Here\nEvery API",
  "See \uFFFC first.",
];
const reported = raw[1]!.replace("\uFFFC", "plan.md").replace("\uFFFC", "effect.md");
let start = 0;
const shown = {
  text: raw.join("\n"),
  blocks: raw.map((text, index) => {
    const block = {
      start,
      end: start + text.length,
      kind: index === 2 ? ("table" as const) : ("text" as const),
    };
    start = block.end + 1;
    return block;
  }),
};

it("reads from a tap in text with link pills, which iOS reports with their labels", () => {
  for (const word of ["Two", "Every", "found"])
    expect(readAloudTapSource(markdown, shown, { text: reported, index: reported.indexOf(word) }))
      // The words also differ from their place in the raw text by the length of the labels.
      .toEqual({ from: markdown.indexOf(word), word: true });
  expect(readAloudTapSource(markdown, shown, { text: "See plan.md first.", index: 13 })).toEqual({
    from: markdown.indexOf("first"),
    word: true,
  });
});

it("reads from a selection that spans a link pill", () => {
  const from = raw[1]!.indexOf("place");
  expect(
    readAloudSelectionSource(markdown, shown, { text: "place of effect.md. Two", start: from }),
  ).toBe(markdown.indexOf("place"));
});

it("reads from a tap in the second of two equal tables, which reports the whole reply", () => {
  const table = "| State | Lines |\n| --- | --- |\n| Built | about 5 |";
  const source = `${table}\n\nThen again.\n\n${table}\n\n[plan](plan.md) done.`;
  const rows = "State\tLines\nBuilt\tabout 5\n";
  const parts = [rows, "Then again.", rows, "\uFFFC done."];
  const text = parts.join("\n");
  let at = 0;
  const blocks = parts.map((part, index) => {
    const block = {
      start: at,
      end: at + part.length,
      kind: index % 2 ? ("text" as const) : ("table" as const),
    };
    at = block.end + 1;
    return block;
  });
  expect(
    readAloudTapSource(source, { text, blocks }, { text, index: text.lastIndexOf("about") + 2 }),
  ).toEqual({ from: source.lastIndexOf("about"), word: true });
});
