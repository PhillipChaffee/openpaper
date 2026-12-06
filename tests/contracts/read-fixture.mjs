import { readFileSync } from "node:fs";

export function readFixture(name) {
  return new Uint8Array(readFileSync(new URL(name, import.meta.url)));
}
