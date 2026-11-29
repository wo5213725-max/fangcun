import assert from "node:assert/strict";
import test from "node:test";
import { desktopBootstrapCompleteSchema, startThreadSchema, startTurnSchema, steerTurnSchema } from "./schemas.js";

const commandId = "00000000-0000-4000-8000-000000000000";

test("remote DTO does not allow clients to override permissions", () => {
  assert.equal(startThreadSchema.safeParse({ commandId, approvalPolicy: "never" }).success, false);
  assert.equal(startThreadSchema.safeParse({ commandId, permissions: "danger-full-access" }).success, false);
  assert.equal(startThreadSchema.safeParse({ commandId }).success, true);
  assert.equal(startThreadSchema.safeParse({ commandId, projectId: "project-1" }).success, true);
  assert.equal(startThreadSchema.safeParse({ commandId, initialPrompt: "Open a desktop-visible task" }).success, true);
  assert.equal(startThreadSchema.safeParse({ commandId, initialPrompt: "   " }).success, false);
  assert.equal(startThreadSchema.safeParse({ commandId, initialPrompt: "hello", model: "gpt-current", effort: "max" }).success, true);
  assert.equal(startThreadSchema.safeParse({ commandId, effort: "" }).success, false);
  assert.equal(startThreadSchema.safeParse({ commandId, projectId: "" }).success, false);
  assert.equal(startThreadSchema.safeParse({ commandId, cwd: "C:\\from-phone" }).success, false);
  assert.equal(startTurnSchema.safeParse({ commandId, text: "hello", approvalPolicy: "never" }).success, false);
  assert.equal(startTurnSchema.safeParse({ commandId, text: "hello", permissions: "anything" }).success, false);
  assert.equal(startTurnSchema.safeParse({ commandId, text: "hello" }).success, true);
});

test("turn attachments accept only UUID artifacts and known kinds", () => {
  assert.equal(startTurnSchema.safeParse({
    commandId,
    text: "inspect this",
    attachments: [{ artifactId: commandId, kind: "image" }],
  }).success, true);
  assert.equal(startTurnSchema.safeParse({
    commandId,
    text: "inspect this",
    attachments: [{ artifactId: "../outside", kind: "file" }],
  }).success, false);
  assert.equal(startTurnSchema.safeParse({
    commandId,
    text: "inspect this",
    attachments: [{ artifactId: commandId, kind: "executable" }],
  }).success, false);
  assert.equal(steerTurnSchema.safeParse({
    commandId,
    expectedTurnId: "turn-active",
    text: "continue",
    attachments: [{ artifactId: commandId, kind: "file" }],
  }).success, true);
});

test("desktop bootstrap completion accepts only a generated-code shape", () => {
  assert.equal(desktopBootstrapCompleteSchema.safeParse({ code: "A".repeat(43) }).success, true);
  assert.equal(desktopBootstrapCompleteSchema.safeParse({ code: "short" }).success, false);
  assert.equal(desktopBootstrapCompleteSchema.safeParse({ code: `${"A".repeat(42)}+` }).success, false);
  assert.equal(desktopBootstrapCompleteSchema.safeParse({ code: "A".repeat(43), extra: true }).success, false);
});
