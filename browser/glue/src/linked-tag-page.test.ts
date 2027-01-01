import { expect, it } from "vitest";
import { checkedChoicePage } from "./linked-folder-protocol";

const id = "tag:550e8400-e29b-41d4-a716-446655440000";
const choice = { id, title: "🌿 研究 · Tag 17" };
const page = { choices: [choice], more: false };

it("accepts the exact literal confirmed tag label and ordinal", () => {
  expect(checkedChoicePage(page, 16, "Tag")).toEqual(page);
  for (const name of ["é".repeat(64), "\uFEFFé\uFEFF"]) {
    const named = { choices: [{ id, title: name + " · Tag 1" }], more: false };
    expect(checkedChoicePage(named, 0, "Tag")).toEqual(named);
  }
});

it("rejects mixed entity types, reserved IDs, wrong ordinals and invalid names", () => {
  for (const entry of [
    { ...choice, id: id.replace("tag:", "folder:") },
    { ...choice, id: id.toUpperCase() },
    { ...choice, id: id + "\n" },
    { ...choice, id: "tag:00000000-0000-0000-0000-000000000000" },
    { ...choice, id: "tag:ffffffff-ffff-ffff-ffff-ffffffffffff" },
    { ...choice, item: id },
    ...[
      "Tag 1",
      "Folder 17",
      " · Tag 17",
      "🌿".repeat(33) + " · Tag 17",
      " A · Tag 17",
      "A  · Tag 17",
      "A\nB · Tag 17",
      "\uD800 · Tag 17",
    ].map((title) => ({ id, title })),
  ]) {
    expect(() =>
      checkedChoicePage({ choices: [entry], more: false }, 16, "Tag"),
    ).toThrow();
  }
  expect(() => checkedChoicePage({ ...page, items: [] }, 16, "Tag")).toThrow();
  expect(() => checkedChoicePage({ ...page, more: true }, 16, "Tag")).toThrow();
  expect(() =>
    checkedChoicePage(
      { ...page, choices: [choice, { id, title: "Tag 18" }] },
      16,
      "Tag",
    ),
  ).toThrow();
  expect(() => checkedChoicePage(page, 16, "Folder")).toThrow();
});
