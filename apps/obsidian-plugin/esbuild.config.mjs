import esbuild from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";
import process from "node:process";

const prod = process.argv[2] === "production";
const outDir = "dist";
mkdirSync(outDir, { recursive: true });

function copyStaticAssets() {
  copyFileSync("manifest.json", `${outDir}/manifest.json`);
  copyFileSync("styles.css", `${outDir}/styles.css`);
  copyFileSync("manifest.json", "../../manifest.json");
}

const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: [
    "obsidian",
    "electron",
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr"
  ],
  format: "cjs",
  target: "es2022",
  platform: "browser",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  outfile: `${outDir}/main.js`
});

copyStaticAssets();

if (prod) {
  await context.rebuild();
  await context.dispose();
} else {
  await context.watch();
}
