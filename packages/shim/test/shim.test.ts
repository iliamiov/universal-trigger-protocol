import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { openInApp } from "../universaltrigger-shim.js";

const source = readFileSync(new URL("../universaltrigger-shim.js", import.meta.url), "utf8");

test("names no AI company and calls no outside address", () => {
  assert.doesNotMatch(source, /chatgpt|openai|claude|anthropic|gemini|perplexity|siri|copilot|grok/i);
  assert.doesNotMatch(source, /https?:\/\/[a-z]/i);
});

test("refuses links that aren't https", async () => {
  await assert.rejects(openInApp({ url: "http://shop.example/a" }), /https/);
  await assert.rejects(openInApp({ url: "javascript:alert(1)" }), /https/);
  await assert.rejects(openInApp({ url: "http://evil.example/a", allowLocalhost: true }), /https/);
});
