import assert from "node:assert/strict";
import { test } from "node:test";
import { noteOf } from "./note.ts";

test("noteOf accepts notes without legacy created/updated fields", () => {
  const value = {
    title: "一",
    path: "一.md",
    tags: ["日记"],
    body: "正文",
    mtime: 1234,
    cover: "covers/a.png",
  };
  assert.deepEqual(noteOf(value), value);
  const plain = { title: "二", path: "二.md", tags: [], body: "", mtime: 0 };
  assert.deepEqual(noteOf(plain), plain);
});

test("noteOf rejects missing or invalid fields", () => {
  const base = { title: "一", path: "一.md", tags: [], body: "", mtime: 1 };
  for (const bad of [
    null,
    "x",
    { ...base, mtime: "1" },
    { ...base, mtime: Number.NaN },
    { ...base, tags: [1] },
    { ...base, cover: 1 },
    { ...base, body: undefined },
  ]) {
    assert.equal(noteOf(bad), null);
  }
});
