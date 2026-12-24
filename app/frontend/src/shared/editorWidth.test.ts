import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_EDITOR_WIDTH,
  MAX_EDITOR_WIDTH,
  MIN_EDITOR_WIDTH,
  clampEditorWidth,
  editorWidthFromDrag,
  isValidEditorWidth,
} from "./editorWidth.ts";

test("isValidEditorWidth 只认范围内的整数", () => {
  assert.equal(isValidEditorWidth(DEFAULT_EDITOR_WIDTH), true);
  assert.equal(isValidEditorWidth(MIN_EDITOR_WIDTH), true);
  assert.equal(isValidEditorWidth(MAX_EDITOR_WIDTH), true);
  assert.equal(isValidEditorWidth(MIN_EDITOR_WIDTH - 1), false);
  assert.equal(isValidEditorWidth(MAX_EDITOR_WIDTH + 1), false);
  assert.equal(isValidEditorWidth(900.5), false);
  assert.equal(isValidEditorWidth("900"), false);
});

test("clampEditorWidth 受范围和当前可用宽度约束", () => {
  assert.equal(clampEditorWidth(400), MIN_EDITOR_WIDTH);
  assert.equal(clampEditorWidth(99999), MAX_EDITOR_WIDTH);
  assert.equal(clampEditorWidth(1200, 1000), 1000);
  assert.equal(clampEditorWidth(1200, 496), 496);
  assert.equal(clampEditorWidth(1200.4), 1200);
});

test("editorWidthFromDrag 居中对称伸缩并跟手", () => {
  assert.equal(editorWidthFromDrag(856, 50, 1500), 956);
  assert.equal(editorWidthFromDrag(856, -50, 1500), 756);
  assert.equal(editorWidthFromDrag(856, -300, 1500), MIN_EDITOR_WIDTH);
  assert.equal(editorWidthFromDrag(1400, 300, 1500), 1500);
});
