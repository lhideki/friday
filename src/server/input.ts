import {z} from 'zod';
import type {Control, MissionInput, Question, ResumeReview} from '../contracts/index.ts';

// Decode only client-writable fields. The runtime supplies paid receipts,
// approved officers, catalog and credentials independently of HTTP input.
export const missionInput = z
  .object({
    mission: z.string(),
    strategy: z.string(),
    mode: z.string(),
    model: z.string(),
    live: z.boolean(),
    confirm: z.boolean(),
    compare: z.boolean(),
    allowJoins: z.boolean(),
    finalReview: z.enum(['independent', 'self']),
    reviewConsent: z.string().max(1024),
    budget: z.number(),
    budgetMode: z.string(),
    seconds: z.number(),
    iterations: z.number().nullable(),
    autoIterations: z.boolean(),
    autoSeconds: z.boolean(),
    fault: z.boolean(),
    adaptive: z.boolean(),
    dynamicTools: z.boolean(),
    assessFleet: z.boolean(),
    decisions: z.boolean(),
    draftId: z.string(),
    estimateId: z.string(),
    requestId: z.string(),
    attachments: z.array(z.object({name: z.string(), data: z.string()}))
  })
  .partial()
  .transform((value): MissionInput => ({...value, languageRoles: true}));

export const questionInput = z.object({
  question: z.string(),
  target: z.string().optional(),
  at: z.number().optional(),
  latest: z.boolean().optional(),
  requestId: z.string().optional()
}) satisfies z.ZodType<Question>;

const approval = z
  .object({
    seq: z.number(),
    additional: z.number(),
    fees: z.number(),
    estimate: z.number(),
    reserve: z.number(),
    remaining: z.number(),
    targets: z.array(z.string()),
    manager: z.object({event_id: z.string(), reason: z.string(), topic: z.string()})
  })
  .partial() satisfies z.ZodType<Partial<ResumeReview>>;

export const controlInput = z.object({
  action: z.string(),
  message: z.string().optional(),
  target: z.string().optional(),
  live: z.boolean().optional(),
  approval: approval.optional()
}) satisfies z.ZodType<Control>;

export const deletionInput = z.object({confirm: z.literal(true), ids: z.array(z.string())});
