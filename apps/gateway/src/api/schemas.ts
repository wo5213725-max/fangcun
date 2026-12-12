import { z } from "zod";

export const threadIdSchema = z.string().min(1).max(200);
export const cursorSchema = z.string().min(1).max(4_096);
export const commandIdSchema = z.string().uuid();
export const artifactIdSchema = z.string().uuid();
export const threadMediaIdSchema = z.string().regex(/^[0-9a-f]{40}$/u);

const baseCommandSchema = z.object({ commandId: commandIdSchema }).strict();

export const startThreadSchema = baseCommandSchema.extend({
  projectId: z.string().trim().min(1).max(200).optional(),
  initialPrompt: z.string().trim().min(1).max(100_000).optional(),
  model: z.string().min(1).max(200).optional(),
  effort: z.string().min(1).max(50).optional(),
  personality: z.enum(["none", "friendly", "pragmatic"]).optional(),
  serviceTier: z.string().min(1).max(100).optional(),
}).strict();

export const threadCommandSchema = baseCommandSchema;

export const forkThreadSchema = baseCommandSchema.extend({
  lastTurnId: z.string().min(1).max(200).optional(),
}).strict();

export const renameThreadSchema = baseCommandSchema.extend({
  name: z.string().trim().min(1).max(200),
}).strict();

const turnAttachmentsSchema = z.array(z.object({
  artifactId: artifactIdSchema,
  kind: z.enum(["image", "file"]),
}).strict()).max(10).optional();

export const startTurnSchema = baseCommandSchema.extend({
  text: z.string().min(1).max(100_000),
  attachments: turnAttachmentsSchema,
  model: z.string().min(1).max(200).optional(),
  effort: z.string().min(1).max(50).optional(),
  personality: z.enum(["none", "friendly", "pragmatic"]).optional(),
  serviceTierForTurn: z.string().min(1).max(100).optional(),
  priority: z.enum(["normal", "front"]).optional(),
}).strict();

export const steerTurnSchema = baseCommandSchema.extend({
  expectedTurnId: z.string().min(1).max(200),
  text: z.string().min(1).max(100_000),
  attachments: turnAttachmentsSchema,
}).strict();

export const interruptTurnSchema = baseCommandSchema.extend({
  turnId: z.string().min(1).max(200),
}).strict();

export const pendingResolutionSchema = z.discriminatedUnion("kind", [
  baseCommandSchema.extend({
    kind: z.literal("command"),
    decision: z.enum(["accept", "decline", "cancel"]),
  }).strict(),
  baseCommandSchema.extend({
    kind: z.literal("file"),
    decision: z.enum(["accept", "decline", "cancel"]),
  }).strict(),
  baseCommandSchema.extend({
    kind: z.literal("permissions"),
    decision: z.literal("decline"),
  }).strict(),
  baseCommandSchema.extend({
    kind: z.literal("userInput"),
    answers: z.record(z.string().min(1).max(200), z.object({
      answers: z.array(z.string().max(10_000)).max(20),
    }).strict()),
  }).strict(),
  baseCommandSchema.extend({
    kind: z.literal("mcpElicitation"),
    action: z.enum(["decline", "cancel"]),
  }).strict(),
]);

export const pairingCompleteSchema = z.object({
  code: z.string().min(8).max(100),
  deviceName: z.string().trim().min(1).max(100),
}).strict();

export const desktopBootstrapCompleteSchema = z.object({
  code: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/u),
}).strict();

export const emptyJsonSchema = z.object({}).strict();

export function parseLimit(raw: unknown, fallback: number, maximum: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    const error = new Error(`limit must be an integer from 1 to ${maximum}`);
    Object.assign(error, { statusCode: 400, code: "INVALID_LIMIT" });
    throw error;
  }
  return parsed;
}
