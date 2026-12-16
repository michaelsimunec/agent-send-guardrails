import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_LISTS, loadLists, parseLists } from "../src/lists.ts";
import { Engine } from "../src/engine.ts";
import { seeded } from "../src/random.ts";
import { HOLD_REASONS, SUPERSEDED_REASONS, WAIT_REASONS } from "../src/types.ts";
import { T0 } from "./helpers.ts";

test("your own lists replace the starter ones, and left-out lists keep the starter values", () => {
  const dir = mkdtempSync(join(tmpdir(), "guardrails-lists-"));
  try {
    const path = join(dir, "lists.json");
    writeFileSync(path, JSON.stringify({ allowedLinks: ["https://mine.example.org/page"], injection: ["open sesame"] }));
    const lists = loadLists(path);
    assert.deepEqual(lists.allowedLinks, ["https://mine.example.org/page"]);
    assert.deepEqual(lists.stopWhole, DEFAULT_LISTS.stopWhole);

    const engine = new Engine({ clock: () => T0, random: seeded(1), masterOn: true, lists });
    engine.addChat({ id: "c", displayName: "G", windowClosesAt: T0 + 3_600_000 });
    engine.receive("c", { id: "m", kind: "text", text: "open sesame" });
    assert.deepEqual(engine.submitDraft({ id: "d", chatId: "c", text: "Hello", answersMessageId: "m" }), { kind: "held", reason: "prompt_injection" });
    engine.receive("c", { id: "m2", kind: "text", text: "what is on the menu?" });
    engine.getChat("c")!.messages.splice(0, 1);
    const ok = engine.submitDraft({ id: "d2", chatId: "c", text: "See https://mine.example.org/page", answersMessageId: "m2" });
    assert.equal(ok.kind, "queued");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bad list file is refused at load time, not at send time", () => {
  assert.throws(() => parseLists({ nonsense: [] }), /unknown list/);
  assert.throws(() => parseLists({ injection: "nope" }), /array of strings/);
  assert.throws(() => parseLists({ injection: ["("] }));
  assert.throws(() => parseLists([]), /object/);
});

test("the README names every reason", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  for (const r of [...HOLD_REASONS, ...SUPERSEDED_REASONS, ...WAIT_REASONS]) {
    assert.ok(readme.includes(`\`${r}\``), `README does not list ${r}`);
  }
});
