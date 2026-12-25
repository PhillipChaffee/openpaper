// Read the deployed Wasm artifact for the browser worker initialization test.
import { readFileSync } from "node:fs";

export function loadWireBinary() {
  const binary = new URL(
    "../../target/wire-browser/openpaper_core_bg.wasm",
    import.meta.url,
  );
  return new Uint8Array(readFileSync(binary)).buffer;
}
