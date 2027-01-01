import { readFile, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { URL } from "node:url";
import ts from "typescript";

function containsImportExpression(node) {
  return (
    node.kind === ts.SyntaxKind.ImportKeyword ||
    ts.forEachChild(node, containsImportExpression)
  );
}

// Only the exported function crosses the browser's serialization boundary.
function serializePassageModule(js) {
  if (ts.preProcessFile(js).importedFiles.length)
    throw new Error("Imports cannot cross the isolated passage boundary");
  const source = ts.createSourceFile(
    "extension-passage.js",
    js,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  if (source.parseDiagnostics.length)
    throw new Error("Invalid JavaScript in isolated passage module");
  if (containsImportExpression(source))
    throw new Error(
      "Dynamic imports cannot cross the isolated passage boundary",
    );
  const helpers = [];
  let adapter;
  for (const item of source.statements) {
    if (
      !ts.isFunctionDeclaration(item) ||
      !item.name ||
      !item.body ||
      item.asteriskToken
    )
      throw new Error("Unexpected statement in isolated passage module");
    const modifiers = (item.modifiers ?? []).map((modifier) => modifier.kind);
    if (modifiers.every((kind) => kind === ts.SyntaxKind.AsyncKeyword))
      helpers.push(item.getFullText(source));
    else if (
      !adapter &&
      item.name.text === "selectSavedPassage" &&
      modifiers.join() ===
        [ts.SyntaxKind.ExportKeyword, ts.SyntaxKind.AsyncKeyword].join()
    )
      adapter = item;
    else throw new Error("Unexpected export in isolated passage module");
  }
  if (!adapter) throw new Error("Missing isolated passage adapter");
  const body = adapter.body.getStart(source) + 1;
  return (
    js.slice(adapter.getFullStart(), body) +
    helpers.join("\n") +
    js.slice(body, adapter.end) +
    "\n"
  );
}

const bindings = "../../../target/browser-store/openpaper_browser";

// Traverse runtime imports after stripping types. Both packages use flat, local
// modules and ship the same generated Wasm bindings alongside their entry points.
export async function packageModules(output, entries) {
  const modules = new Set(entries);
  for (const name of modules) {
    const source = new URL("src/" + name + ".ts", import.meta.url);
    let js = stripTypeScriptTypes(await readFile(source, "utf8"));
    if (name === "extension-passage") js = serializePassageModule(js);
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
