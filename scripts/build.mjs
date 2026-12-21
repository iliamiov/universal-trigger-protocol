#!/usr/bin/env node
/**
 * Zero-dependency ESM builder for Universal Trigger Protocol monorepo packages.
 * Uses Node's built-in stripTypeScriptTypes() to emit standard JavaScript
 * in packages/<pkg>/dist/ compatible with Node 20/22/24/26, Bun, Deno, and Edge Workers.
 */
import fs from "node:fs";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";

const root = path.resolve(import.meta.dirname, "..");
const packagesDir = path.join(root, "packages");

function rewriteRelativeTsImports(jsCode) {
  return jsCode
    .replace(/(from\s+["']\.[^"']+)\.ts(["'])/g, "$1.js$2")
    .replace(/(import\s*\(\s*["']\.[^"']+)\.ts(["']\s*\))/g, "$1.js$2")
    .replace(/(import\s+["']\.[^"']+)\.ts(["'])/g, "$1.js$2");
}

function buildDir(srcDir, distDir) {
  fs.mkdirSync(distDir, { recursive: true });
  let count = 0;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    if (entry.isDirectory()) {
      count += buildDir(srcPath, path.join(distDir, entry.name));
    } else if (entry.name.endsWith(".ts")) {
      const tsSource = fs.readFileSync(srcPath, "utf8");
      const stripped = stripTypeScriptTypes(tsSource, { mode: "strip" });
      const jsOut = rewriteRelativeTsImports(stripped);
      const outPath = path.join(distDir, entry.name.replace(/\.ts$/, ".js"));
      fs.writeFileSync(outPath, jsOut, "utf8");
      count += 1;
    } else if (entry.name.endsWith(".js") || entry.name.endsWith(".json")) {
      fs.copyFileSync(srcPath, path.join(distDir, entry.name));
      count += 1;
    }
  }
  return count;
}

let totalFiles = 0;
let totalPkgs = 0;
for (const pkg of fs.readdirSync(packagesDir).sort()) {
  const pkgDir = path.join(packagesDir, pkg);
  if (!fs.statSync(pkgDir).isDirectory()) continue;
  const srcDir = path.join(pkgDir, "src");
  const distDir = path.join(pkgDir, "dist");
  if (fs.existsSync(distDir)) fs.rmSync(distDir, { recursive: true, force: true });

  if (fs.existsSync(srcDir)) {
    const n = buildDir(srcDir, distDir);
    totalFiles += n;
    totalPkgs += 1;
    console.log(`Built @universaltrigger/${pkg} -> dist/ (${n} files)`);
  } else if (fs.existsSync(path.join(pkgDir, "universaltrigger-shim.js"))) {
    fs.mkdirSync(distDir, { recursive: true });
    fs.copyFileSync(path.join(pkgDir, "universaltrigger-shim.js"), path.join(distDir, "universaltrigger-shim.js"));
    totalFiles += 1;
    totalPkgs += 1;
    console.log(`Built @universaltrigger/${pkg} -> dist/ (1 file)`);
  }
}
console.log(`\nBuild complete: ${totalPkgs} packages, ${totalFiles} emitted files.`);
