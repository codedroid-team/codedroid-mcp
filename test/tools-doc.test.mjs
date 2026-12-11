/**
 * The tool docs and the live suite keep up with the tools: docs/tools.md is what
 * scripts/tools-doc.mjs writes from the daemon's tools/list, docs/reference.md's Tools table names
 * every tool, and test/live/live.mjs checks or explains every tool, as test/live/README.md's table says.
 *
 * Run: node test/tools-doc.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { listTools, renderToolsDoc, TOOLS_DOC } from "../scripts/tools-doc.mjs";
import { COVERED, SKIPPED } from "./live/live.mjs";

const tools = await listTools();
const names = tools.map((t) => t.name).sort();

assert.equal(fs.readFileSync(TOOLS_DOC, "utf8"), renderToolsDoc(tools), "docs/tools.md is stale: run npm run docs:tools");

const reference = fs.readFileSync(new URL("../docs/reference.md", import.meta.url), "utf8");
const table = reference.slice(reference.indexOf("## Tools"), reference.indexOf("## Skills"));
const listed = new Set([...table.matchAll(/^\| (.+?) \|/gm)].flatMap((m) => [...m[1].matchAll(/`([a-z0-9_]+)`/g)].map((n) => n[1])));
assert.deepEqual(names.filter((n) => !listed.has(n)), [], "docs/reference.md's Tools table lacks these tools");

const accounted = [...COVERED, ...Object.keys(SKIPPED)].sort();
assert.deepEqual(names.filter((n) => !accounted.includes(n)), [], "test/live/live.mjs neither checks nor skips these tools");
assert.deepEqual(accounted.filter((n) => !names.includes(n)), [], "test/live/live.mjs names tools that no longer exist");

const readme = fs.readFileSync(new URL("./live/README.md", import.meta.url), "utf8");
const checks = readme.slice(readme.indexOf("## What it checks"), readme.indexOf("## When something fails"));
const rows = new Set([...checks.matchAll(/^\| `([a-z0-9_]+)`/gm)].map((m) => m[1]));
const named = new Set([...checks.matchAll(/`([a-z0-9_]+)`/g)].map((m) => m[1]));
assert.deepEqual(COVERED.filter((n) => !rows.has(n)), [], "test/live/README.md's table lacks these checked tools");
assert.deepEqual(Object.keys(SKIPPED).filter((n) => !named.has(n)), [], "test/live/README.md does not name these skipped tools");
assert.deepEqual([...rows].filter((n) => !COVERED.includes(n)), [], "test/live/README.md's table names tools live.mjs does not check");

console.log(`tools-doc: ${names.length} tools documented and covered`);
