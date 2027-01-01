import { expect, it } from "vitest";
import {
  isCaptureFolderId,
  isCaptureFolderTitle,
} from "./connected-capture-filing";

it("accepts only the canonical spelling of a non-reserved FolderId", () => {
  const id = "folder:abcdef12-1212-4212-8212-121212121212";
  expect(isCaptureFolderId(id)).toBe(true);
  for (const candidate of [
    id.replace("folder:", "item:"),
    id.replace("abcdef", "ABCDEF"),
    id.replaceAll("-", ""),
    id + "\n",
    "folder:00000000-0000-0000-0000-000000000000",
    "folder:ffffffff-ffff-ffff-ffff-ffffffffffff",
    "folder:",
    null,
    [id],
  ])
    expect(isCaptureFolderId(candidate)).toBe(false);
});

it("allows literal Unicode folder titles within 512 bytes and excludes invalid text", () => {
  expect(isCaptureFolderTitle("  Books 📚  ")).toBe(true);
  expect(isCaptureFolderTitle("🧪".repeat(128))).toBe(true);
  for (const candidate of [
    "",
    "  ",
    "a\rb",
    "a\u0000b",
    "a\u0085b",
    "a\ud800b",
    "🧪".repeat(128) + "x",
    null,
    ["Books"],
  ])
    expect(isCaptureFolderTitle(candidate)).toBe(false);
});
