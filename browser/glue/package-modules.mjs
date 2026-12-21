import { readFile, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { URL } from "node:url";
import ts from "typescript";

const bindings = "../../../target/browser-store/openpaper_browser";

// Traverse runtime imports after stripping types. Both packages use flat, local
// modules and ship the same generated Wasm bindings alongside their entry points.
export async function packageModules(output, entries) {
  const modules = new Set(entries);
  for (const name of modules) {
    const source = new URL("src/" + name + ".ts", import.meta.url);
    let js = stripTypeScriptTypes(await readFile(source, "utf8"));
    // Replace from right to left so the parser's original offsets stay valid.
    for (const { fileName, pos, end } of ts
      .preProcessFile(js)
      .importedFiles.reverse()) {
      let path = "./openpaper_browser.js";
      if (fileName !== bindings) {
        const local = /^\.\/([a-z0-9_-]+)(?:\.js)?$/u.exec(fileName);
        if (!local) throw new Error("Unsupported browser import: " + fileName);
        modules.add(local[1]);
        path = "./" + local[1] + ".js";
      }
      if (js.slice(pos + 1, end + 1) !== fileName)
        throw new Error("Unexpected import syntax in " + name);
      js = js.slice(0, pos + 1) + path + js.slice(end + 1);
    }
    await writeFile(new URL(name + ".js", output), js);
  }
  return [...modules].map((name) => name + ".js");
}
