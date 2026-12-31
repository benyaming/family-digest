import { z } from 'zod';

/** An error whose message was written for the reader: it is safe, and useful, to show. */
export class ReplyError extends Error {}
/** The model could not be asked at all, which says nothing about what it was asked. */
export class ModelUnavailable extends Error {}
/** Reading an attachment again would end the same way. */
export class AttachmentRefused extends Error {}

export interface Message {
  id: string; chat_id: string; external_id: string; sender: string;
  timestamp: number; text: string; kind: string; historical: number; analyzed: number; alerted?: number; revision: number;
  /** When the text was last changed by an edit. */
  edited_at?: number | null;
  /** How far the reading of its attachment is, and when it arrived. Empty without one to read. */
  attachment?: AttachmentState | null; attachment_at?: number | null;
}
/** A wordless one is a photo, or a recording nobody speaks in; a failed one could not be fetched or made out; one of people is not read. */
export type AttachmentState = 'waiting' | 'read' | 'wordless' | 'failed' | 'people';
/** When a message came to say what it says now. */
export const saidAt = (m: Pick<Message, 'timestamp' | 'edited_at'>) => m.edited_at ?? m.timestamp;
export interface IncomingMessage {
  chatId: string; externalId: string; sender: string; timestamp: number;
  text: string; kind?: string; historical?: boolean;
  /** What it takes to fetch its attachment, when there is one to read. */
  attachment?: string;
}
const sources = z.array(z.string().min(1)).min(1).max(30);
// The fields that decide whether parents hear about something fail towards telling them: an
// unknown event is a new one, and a change that is missing or unreadable is still a change.
const UNREADABLE = '\0unreadable';
export const findingSchema = z.object({
  title: z.string().min(1).max(250), detail: z.string().min(1).max(1600),
  priority: z.enum(['routine', 'important', 'urgent']),
  actionable: z.boolean(), confidence: z.number().min(0).max(1),
  eventKey: z.string().max(200),
  dueAt: z.string().datetime({ offset: true }).nullable(),
  event: z.string().max(40).nullable().catch(null),
  changed: z.array(z.string().max(60)).max(10).catch(['unreadable']),
  change: z.string().max(1600).nullish().catch(UNREADABLE),
  basis: z.enum(['announcement', 'report', 'question']).catch('announcement'),
  // The day it is on, which only the digest model is asked for. One that is no date is none.
  day: z.string().refine(day => /^\d{4}-\d{2}-\d{2}$/.test(day) && new Date(`${day}T12:00:00Z`).toJSON()?.startsWith(day)).nullish().catch(null),
  sources,
}).transform(finding => finding.change === UNREADABLE
  ? { ...finding, change: null, changed: [...finding.changed, 'unreadable'] }
  : { ...finding, change: finding.change ?? null });
export const analysisSchema = z.object({
  overview: z.string().max(1600),
  findings: z.array(findingSchema).max(40),
  memories: z.array(z.object({ key: z.string().min(1).max(120), value: z.string().max(1200), sources })).max(15),
});
export type Analysis = z.infer<typeof analysisSchema>;
export type Finding = z.infer<typeof findingSchema>;
/** One group's share of a digest period: what its chunks were found to say. */
export interface DigestGroup { group: string; children: string[]; overviews: string[]; findings: { id: string; title: string; detail: string; day: string | null; shown: boolean }[] }
/** Something parents are going to be reminded of, as the digest model is shown it. */
export interface KnownItem { id: string; day: string; children: string[]; text: string }
/** The entries that can be read. Without the others something is told twice or not summed up, and that is better than no digest. */
const readable = <T extends z.ZodTypeAny>(entry: T) => z.array(z.unknown()).transform(list => list.slice(0, 40).flatMap((item): z.output<T>[] => { const read = entry.safeParse(item); return read.success ? [read.data] : []; }));
export const digestSchema = z.object({
  // A bare list of ids says all but the text.
  same: readable(z.preprocess(entry => Array.isArray(entry) ? { ids: entry } : entry, z.object({ ids: z.array(z.string().max(40)).max(40), text: z.string().trim().min(1).max(3000).optional().catch(undefined) }))).catch([]),
  replaced: readable(z.object({ id: z.string().max(40), by: z.string().max(40), how: z.enum(['changed', 'called_off']) })).catch([]),
  groups: readable(z.object({ group: z.number().int(), summary: z.string().min(1) })),
});
export type Digest = z.infer<typeof digestSchema>;
/**
 * What the parents were told about one occurrence for these children, in full. Children who
 * were told different things about the same occurrence have an event each. A "report" is a
 * matter parents raised themselves, "answered" once staff has spoken to it. saidAt is when
 * the newest message behind it was written, not when it was read. chats are the groups whose
 * messages may be in the text.
 */
export interface FamilyEvent {
  id: number; occurrence: number; title: string; told: string; children: string[]; chats: string[]; dueAt: number | null; saidAt: number;
  basis: 'announcement' | 'report' | 'answered'; urgent: boolean;
}
export const factsSchema = z.object({ facts: z.array(z.object({ key: z.string().min(1).max(120), value: z.string().min(1).max(600) })).max(12) });
export type Facts = z.infer<typeof factsSchema>;
export const answerSchema = z.object({ answer: z.string().max(12000), sources: z.array(z.string()).max(30) });
export type Answer = z.infer<typeof answerSchema>;
export interface Memory { key: string; value: string; confirmed: number; sources: string; updated_at: number }
export interface Model {
  /**
   * `earlier` is what was said before `messages`: it explains them and is not reported on. Nor is
   * `later`, said since the first of them and read by itself: it may have changed them or called them off.
   */
  analyze(messages: Message[], context: unknown, earlier?: Message[], later?: Message[]): Promise<Analysis>;
  /** Findings marked shown, and `known`, are told by themselves; the digest says what is one and the same among them, and what else there is to know. */
  digest(groups: DigestGroup[], context: unknown, known?: KnownItem[]): Promise<Digest>;
  answer(question: string, messages: Message[], context: unknown): Promise<Answer>;
  searchTerms(question: string): Promise<string[]>;
  extractFacts(comment: string, context: unknown): Promise<Facts>;
}
