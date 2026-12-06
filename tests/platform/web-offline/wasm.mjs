import { readFileSync } from "node:fs";

export const browserStoreBinary = () =>
  new Uint8Array(
    readFileSync(
      new URL(
        "../../../target/browser-store/openpaper_browser_bg.wasm",
        import.meta.url,
      ),
    ),
  );
