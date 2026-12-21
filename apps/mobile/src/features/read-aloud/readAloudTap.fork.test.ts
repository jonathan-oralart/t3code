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

it("reads from a tap in a table, which iOS reports as its rows with tabs between cells", () => {
  const source =
    "About it.\n\n| State | Lines |\n| --- | --- |\n| Built | about 5 |\n| Left | about 9 |";
  const table = "State\tLines\nBuilt\tabout 5\nLeft\tabout 9\n";
  const text = `About it.\n${table}`;
  const view = {
    text,
    blocks: [
      { start: 0, end: 9, kind: "text" as const },
      { start: 10, end: text.length, kind: "table" as const },
    ],
  };
  expect(
    readAloudTapSource(source, view, { text: table, index: table.lastIndexOf("about") + 2 }),
  ).toEqual({ from: source.lastIndexOf("about"), word: true });
});
