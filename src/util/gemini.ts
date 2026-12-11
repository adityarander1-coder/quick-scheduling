// util/gemini.ts — Google Gemini API client for schedule plan generation.

import { isBillingError } from './planHelpers.js';
import { noteGeminiBillingFailure, noteGeminiSuccess } from './platformAlert.js';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export function isGeminiConfigured(): boolean {
  return !!process.env.GEMINI_API_KEY;
}

// Cache the working model name after discovery. The cache carries a
// TTL (2026-10-31): before that, discovery ran on every process start
// with no expiry, which both spammed ListModels (134 calls in Oct
// 2026) and pinned the pick forever once made. After the TTL the list
// is re-read, so a retired model gets replaced on its own.
let cachedModel: string | null = null;
let cachedModelAt = 0;
const MODEL_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

export interface GeminiModelInfo {
  name: string;
  supportedGenerationMethods?: string[];
}

/** Variants that are not plain stable text models: previews and
 * experimentals (unstable, can vanish), image/audio specialists, TTS,
 * embeddings. Excluded whenever a stable text model exists. */
const NON_TEXT_MODEL_RE = /preview|experimental|-exp|image|audio|tts|embedding/i;

/** Capability tier of a model name: flash-lite < flash < everything
 * else < pro. Used by the quality-first ranking below. */
function modelTierOf(name: string): number {
  const n = name.toLowerCase();
  if (n.includes('flash-lite') || n.includes('flash_lite') || n.includes('flashlite')) return 0;
  if (n.includes('flash')) return 1;
  if (n.includes('pro')) return 3;
  return 2;
}

/** Version key for a model name ("gemini-2.5-..." -> 205). HIGHER is
 * preferred within a tier under the quality-first ranking: the newest
 * generation of a tier is its most capable. Unversioned names
 * ("...-latest" aliases, which drift to the newest release) sort as
 * the newest of their tier. */
function modelVersionOf(name: string): number {
  const n = name.toLowerCase();
  const m = n.match(/gemini-(\d+)\.(\d+)/);
  if (m) return parseInt(m[1]) * 100 + parseInt(m[2]);
  const major = n.match(/gemini-(\d+)(?![\d.])/);
  if (major) return parseInt(major[1]) * 100;
  return Number.POSITIVE_INFINITY;
}

/**
 * Pick the model a call should use — pure and unit-testable.
 * The GEMINI_MODEL override wins above everything. Otherwise the
 * STRONGEST suitable model (Deepika, 2026-11-01: "our model should be
 * very good" — first-pass accuracy is the product; this supersedes
 * the 2026-10-31 cheapest-first ranking for PLANNING calls, which is
 * every call this module makes): stable text models that support
 * generateContent, highest capability tier first (pro before flash
 * before flash-lite), newest version first within a tier. The cost
 * guards are unchanged and live elsewhere: retry caps in the poller,
 * per-call usage logging, the discovery cache. When NO stable text
 * model exists, fall back to ranking the full generateContent list
 * the same way and flag it (`fallback: true`) so the caller can log a
 * warning. `model: null` when nothing supports generateContent at all.
 */
export function pickGeminiModel(
  models: GeminiModelInfo[],
  override?: string | null
): { model: string | null; fallback: boolean } {
  if (override && override.trim()) return { model: override.trim(), fallback: false };
  const usable = (models || []).filter((m) =>
    m.supportedGenerationMethods?.includes('generateContent')
  );
  if (!usable.length) return { model: null, fallback: false };
  const bare = (name: string) => name.replace(/^models\//, '');
  const stable = usable.filter((m) => !NON_TEXT_MODEL_RE.test(bare(m.name)));
  const fallback = stable.length === 0;
  const pool = fallback ? usable : stable;
  const sorted = [...pool].sort((a, b) =>
    modelTierOf(b.name) - modelTierOf(a.name) ||
    modelVersionOf(b.name) - modelVersionOf(a.name) ||
    a.name.localeCompare(b.name));
  return { model: bare(sorted[0].name), fallback };
}

/** Discover an available model that supports generateContent */
async function discoverModel(apiKey: string): Promise<string> {
  // The env override sits above discovery, always.
  if (process.env.GEMINI_MODEL) {
    cachedModel = process.env.GEMINI_MODEL;
    cachedModelAt = Date.now();
    return cachedModel;
  }
  if (cachedModel && Date.now() - cachedModelAt < MODEL_CACHE_TTL_MS) return cachedModel;
  try {
    const res = await fetch(`${GEMINI_API_BASE}/models?key=${apiKey}`);
    if (!res.ok) throw new Error(`Gemini list models failed: ${res.status}`);
    const data = await res.json() as { models?: GeminiModelInfo[] };
    const { model, fallback } = pickGeminiModel(data.models || []);
    if (!model) throw new Error('No Gemini models support generateContent for this API key');
    if (fallback) {
      console.log(`[gemini] warning: no stable text model in the list — falling back to ${model}`);
    }
    cachedModel = model;
    cachedModelAt = Date.now();
    console.log(`[gemini] using model: ${cachedModel}`);
    return cachedModel;
  } catch (err) {
    // A failed re-discovery must not break calls that a stale cached
    // model would still serve (the pre-TTL behavior cached forever).
    if (cachedModel) {
      console.log(`[gemini] model re-discovery failed (${(err as Error).message}) — keeping ${cachedModel}`);
      cachedModelAt = Date.now();
      return cachedModel;
    }
    // No cached model to fall back on: this failure IS the call's
    // failure, so it feeds the outage tracker like any other.
    geminiCallFailed((err as Error).message);
    throw err;
  }
}

/**
 * Per-call token usage, one log line per successful call (2026-10-31
 * cost controls): `[gemini] usage model=<m> input=<n> output=<n>`.
 * Before this, the app logged nothing about call sizes, so a drained
 * balance could not be attributed from the app's own logs. Missing
 * usageMetadata fields log as 0. Logging never breaks a call.
 */
function logGeminiUsage(model: string, data: any): void {
  try {
    const u = data?.usageMetadata || {};
    const input = typeof u.promptTokenCount === 'number' ? u.promptTokenCount : 0;
    const output = typeof u.candidatesTokenCount === 'number' ? u.candidatesTokenCount : 0;
    const finishReason = data?.candidates?.[0]?.finishReason || '';
    console.log(`[gemini] usage model=${model} input=${input} output=${output} finishReason=${finishReason}`);
  } catch { /* logging is best-effort */ }
}

/**
 * Platform outage hooks (2026-10-31): every generateContent outcome
 * in this module flows through these two functions, so the platform
 * alert tracker (platformAlert.ts) sees billing failures and
 * recoveries across ALL AI surfaces — email plans, in-app Task/Ask,
 * help, onboarding, document import. Fire-and-forget: alerting must
 * never delay or break a call, and the tracker never throws.
 * Only billing-class failures open an episode; ordinary errors
 * (503s, bad JSON, …) are not the platform's billing problem.
 */
function geminiCallFailed(errorText: string): void {
  if (isBillingError(errorText)) void noteGeminiBillingFailure(errorText);
}
function geminiCallSucceeded(): void {
  void noteGeminiSuccess();
}

interface PlanChange {
  action: 'assign' | 'unassign' | 'move' | 'swap' | 'add_job_role' | 'rename_job_role' |
          'add_department' | 'rename_department' |
          'add_team_member' | 'update_team_member' |
          'add_shift_type' | 'rename_shift_type' |
          'add_rotation' |
          'create_clinic_group' |
          'change_member_role_in_department' |
          'set_staffing_target' |
          'bulk_publish' | 'bulk_unpublish' |
          'close_open_slots' |
          'add_open_slots' |
          'draft_schedule' |
          'add_session' | 'update_session' | 'cancel_session';
  person?: string;          // name for assign/unassign/update_team_member
  fromPerson?: string;       // for move/swap
  toPerson?: string;         // for move/swap
  date?: string;             // YYYY-MM-DD
  fromDate?: string;
  toDate?: string;
  shiftType?: string;       // shift type name
  jobRoleName?: string;     // for add_job_role, add_team_member, update_team_member, change_member_role_in_department
  newJobRoleName?: string;  // for rename_job_role
  department?: string;      // department name
  newDepartment?: string;   // for rename_department
  firstName?: string;       // for add_team_member
  lastName?: string;        // for add_team_member
  email?: string;           // for add_team_member
  newShiftType?: string;    // for rename_shift_type
  targetCount?: number;     // for set_staffing_target
  groupName?: string;       // for create_clinic_group — clinic group name
  members?: string[];       // for create_clinic_group — member full names, at least 2
  cadenceWeeks?: number;    // for create_clinic_group — every Nth week the group is in clinic (e.g. 5 = every 5th week)
  startDate?: string;       // for create_clinic_group — first date of the group's rotation (YYYY-MM-DD)
  // Open-slot close fields (close_open_slots, Deepika 2026-11-19):
  // exactly one of closeCount / keepCount / closeAll / keepTotal
  // says HOW MUCH to close. keepTotal (Deepika, 2026-11-21 —
  // "close excess slots ... to keep day hospitalist slot to 14
  // per day") keeps the TOTAL (filled + open) at that many per
  // date and closes only the excess; keepCount keeps that many
  // OPEN slots.
  closeCount?: number;      // for close_open_slots — slots to close PER date
  keepCount?: number;       // for close_open_slots — open slots to KEEP per date
  closeAll?: boolean;       // for close_open_slots — close the whole type for the date(s)
  keepTotal?: number;       // for close_open_slots — TOTAL (filled + open) to keep per date
  // Open-only unpublish field (bulk_unpublish, Deepika
  // 2026-11-22 — "unpublish OPEN ... shifts"): when the request
  // names only the OPEN slots, the executor must leave the
  // assigned shifts published and move only the opens to draft.
  // Set it whenever the user says "open" (open slots, open
  // only, open shifts) — and keep the word "open" in the plan
  // title, so the approver can see the scope before tapping.
  openOnly?: boolean;   // for bulk_unpublish — open slots only, never assigned shifts
  // Open-slot top-up field (add_open_slots, Deepika 2026-11-20 —
  // "make it total 14"): the TOTAL (filled + open) to reach per
  // date. Exactly one of addCount / targetTotal on an add change.
  targetTotal?: number;     // for add_open_slots — total slots to reach per date
  // Per-person rotation fields (add_rotation)
  weekdays?: number[];      // 0=Sun..6=Sat, e.g. [1,3,5] = Mon/Wed/Fri
  cycleWeeks?: number;      // 1 = every week, 2 = every other week
  days?: number[];          // explicit cycle days, 1-based (e.g. 7 on / 7 off)
  cycleDays?: number;       // cycle length in days, 1-84 (with days)
  endDate?: string;         // optional last day of the rotation (YYYY-MM-DD)
  rotationName?: string;    // optional rotation name
  // Draft-from-rotations fields (draft_schedule, Deepika
  // 2026-11-27 — Draft two-options): draftScope is the panel's
  // main option ('new' = draft for new dates, 'already' = draft
  // for already published or drafted dates); draftChoice is the
  // simple choice on the already-path ('keep' = keep what is
  // there, draft what is missing; 'fresh' = draft everything
  // fresh). The six clear flags are the More-choices picks —
  // a prose answer naming specific categories sets them instead
  // of a simple choice. The gate asks either as a clarification
  // when the request doesn't say, so the planner NEVER guesses
  // scope or choice: leave them out when unstated.
  draftScope?: 'new' | 'already'; // for draft_schedule
  draftChoice?: 'keep' | 'fresh'; // for draft_schedule, already-path
  clearOpenPublished?: boolean; // for draft_schedule — close published opens
  clearOpenDraft?: boolean; // for draft_schedule — close draft opens
  clearDeleteManualPublished?: boolean; // for draft_schedule — delete hand-placed published shifts
  clearDeleteManualDraft?: boolean; // for draft_schedule — delete hand-placed draft shifts
  clearDeleteRotationPublished?: boolean; // for draft_schedule — delete rotation published shifts (rebuilt)
  clearDeleteRotationDraft?: boolean; // for draft_schedule — delete rotation draft shifts (rebuilt)
  // Calendar session fields (add_session / update_session / cancel_session)
  dashboard?: string;       // dashboard name, e.g. "Calendars"
  title?: string;           // add_session: the title; update_session: the NEW title
  sessionTitle?: string;    // update/cancel: the session's current title
  sessionType?: string;     // session type label for that dashboard
  presenter?: string;       // presenter (lecturer) full name
  supervisor?: string;      // supervisor full name
  location?: string;        // room name or location text
  startTime?: string;       // HH:MM (24h)
  endTime?: string;         // HH:MM (24h)
  scope?: 'date' | 'series';// update/cancel of a recurring session
  newDate?: string;         // move the session to this date (YYYY-MM-DD)
  recurRule?: string;       // add_session: none|daily|weekly|monthly|yearly
  recurInterval?: number;   // add_session: every N (e.g. 2 = every 2 weeks)
  recurUntil?: string;      // add_session: repeat until YYYY-MM-DD
  notes?: string;
}

export interface SchedulePlan {
  changes: PlanChange[];
  summary: string;
  confidence: 'high' | 'medium' | 'low';
  needsClarification?: string; // question to ask if ambiguous
  emailType: 'change_request' | 'schedule_question' | 'settings_change' | 'bulk_action' | 'other';
  question?: {
    kind: 'schedule_for_dates' | 'who_is_on' | 'person_schedule' | 'general';
    startDate?: string;  // YYYY-MM-DD
    endDate?: string;    // YYYY-MM-DD
    person?: string;     // person name if asking about someone
    shiftType?: string;  // shift type if specified
  };
}

/**
 * Ask Gemini to parse an email into a structured schedule change plan,
 * or classify it as a schedule question or unrelated.
 * Returns the plan, or a clarification request if the email is ambiguous.
 */
export async function planFromEmail(
  emailBody: string,
  emailSubject: string,
  context: {
    shiftTypes: string[]; members: string[]; today: string;
    memberDetails?: string[];   // "Full Name (first name: X; known as: Y)" lines — the exact-name roster
    schedule?: string[];        // authoritative who-holds-what lines for the coming weeks (stored + pattern-drawn)
    shiftTypeRules?: string[];  // "Red Team: only PGY1, PGY2, PGY3" lines for restricted types
    dashboards?: string[];          // dashboard names, e.g. ["Calendars"]
    sessionKinds?: string[];        // "Calendars: Lecture, Event" lines
    rooms?: string[];               // room / location names
    sessions?: string[];            // upcoming calendar session lines
    dashboardDepartments?: string[];// "Calendars: Internal Medicine" lines
    history?: Array<{ q: string; a: string }>; // in-app Task thread: earlier user messages + agent questions
    attachmentText?: string;        // spreadsheet/doc attachments converted to text
    pdfAttachments?: { filename: string; base64: string }[]; // PDFs, sent to Gemini as documents
    attachmentNotes?: string[];     // attachments that could not be read (name + reason)
    examples?: string[];            // this company's learned examples: past unclear wording -> what it meant
  }
): Promise<SchedulePlan> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Gemini API key not configured.');

  const prompt = `You are a scheduling assistant. Classify this email and parse it accordingly.

Today's date: ${context.today}

Available shift types: ${context.shiftTypes.join(', ') || '(none listed)'}
Job-role rules for shift types (only assign someone to a shift type when their job role is listed here; types not listed are open to everyone): ${(context.shiftTypeRules || []).join(' | ') || '(none — everyone may take every shift type)'}
Team members (copy person names EXACTLY as written here — these are the only people who exist):
${(context.memberDetails && context.memberDetails.length ? context.memberDetails : context.members).join('\n') || '(none listed)'}
Schedule — who actually holds each shift (AUTHORITATIVE: stored shifts and rotation-pattern shifts combined; within the shown range stated on the first Schedule line, if a shift type is not listed for a date, nobody is scheduled for it that day; for a date beyond the shown range you cannot see that date — say so in needsClarification instead of treating it as empty):
${(context.schedule || []).join('\n') || '(no schedule data)'}
Dashboards (calendars): ${(context.dashboards || []).join(', ') || '(none)'}
Session types by dashboard: ${(context.sessionKinds || []).join(' | ') || '(none)'}
Dashboard departments: ${(context.dashboardDepartments || []).join(' | ') || '(none)'}
Rooms / locations: ${(context.rooms || []).join(', ') || '(none listed)'}
Calendar sessions:
${(context.sessions || []).join('\n') || '(none listed)'}

${(context.examples || []).length ? `Lessons from this company's own past emails (when their wording was unclear before, this is what they turned out to mean — read new emails the same way):
${(context.examples || []).join('\n')}

` : ''}${(context.history || []).length ? `Earlier in this conversation:
${(context.history || []).map(h => `User: ${h.q}\nQ-Scheduler: ${h.a}`).join('\n')}

The messages above are context for the request below. The latest message refines the original request — carry forward every detail from earlier messages (names, patterns like "every 5th week", dates, weekends off) unless the user changed them. Do not ask again for details already given.

` : ''}Email subject: ${emailSubject}
Email body:
${emailBody}
${context.attachmentText ? `
Attached file contents (files the sender attached — spreadsheets/documents converted to text):
${context.attachmentText}
` : ''}${(context.pdfAttachments || []).length ? `
The sender also attached PDF file(s): ${(context.pdfAttachments || []).map(p => p.filename).join(', ')}. The PDF pages follow this prompt as documents — read them as part of the request.
` : ''}${(context.attachmentNotes || []).length ? `
Some attachments could not be read: ${(context.attachmentNotes || []).join('; ')}. If the request cannot be completed without them, say so in needsClarification.
` : ''}
First, classify the email into one of:
- "change_request": the sender wants to change the schedule (assign, unassign, move, swap shifts, close open slots, add open slots) or change the calendar (add, move, cancel a session, change a session's presenter/supervisor/room/time)
- "schedule_question": the sender is asking about the schedule (who is working when, what is the schedule for certain dates)
- "settings_change": the sender wants to manage settings (add a job role, add a department, add a team member)
- "bulk_action": the sender wants a bulk operation (publish/unpublish shifts for a date range)
- "other": not related to scheduling

Respond with JSON only, no other text:
{
  "emailType": "change_request|schedule_question|settings_change|bulk_action|other",
  "changes": [
    {
      "action": "assign|assign_recurring|unassign|move|swap|add_job_role|rename_job_role|add_department|rename_department|add_team_member|update_team_member|add_shift_type|rename_shift_type|add_rotation|create_clinic_group|change_member_role_in_department|set_staffing_target|bulk_publish|bulk_unpublish|close_open_slots|add_open_slots|draft_schedule|add_session|update_session|cancel_session",
      "person": "Full Name (for assign/unassign/update_team_member/change_member_role_in_department)",
      "fromPerson": "Full Name (for move/swap)",
      "toPerson": "Full Name (for move/swap)",
      "date": "YYYY-MM-DD",
      "fromDate": "YYYY-MM-DD (for move/bulk)",
      "toDate": "YYYY-MM-DD (for move/bulk)",
      "shiftType": "Shift type name",
      "jobRoleName": "Job role name",
      "newJobRoleName": "New job role name (for rename_job_role)",
      "department": "Department name",
      "newDepartment": "New department name (for rename_department)",
      "firstName": "First name (for add_team_member)",
      "lastName": "Last name (for add_team_member)",
      "email": "Email (for add_team_member)",
      "newShiftType": "New shift type name (for rename_shift_type)",
      "targetCount": "Number (for set_staffing_target)",
      "closeCount": "Number, how many open slots to close per date (for close_open_slots, e.g. 1)",
      "keepCount": "Number, how many open slots to KEEP per date, closing the rest (for close_open_slots, e.g. 13)",
      "closeAll": "true to close the whole shift type for the date(s) (for close_open_slots)",
      "keepTotal": "Number, the TOTAL slots (filled + open) to KEEP per date, closing only the excess (for close_open_slots, e.g. 14)",
      "addCount": "Number, how many open slots to add per date (for add_open_slots, e.g. 3)",
      "targetTotal": "Number, the TOTAL slots (filled + open) to reach per date (for add_open_slots top-up, e.g. 14)",
      "draftScope": "'new' for new dates, or 'already' for already published or drafted dates (for draft_schedule)",
      "draftChoice": "'keep' (keep what is there, draft what is missing) or 'fresh' (draft everything fresh) — for draft_schedule on already-published/drafted dates",
      "clearOpenPublished": "true to close published open slots (for draft_schedule)",
      "clearOpenDraft": "true to close draft open slots (for draft_schedule)",
      "clearDeleteManualPublished": "true to delete hand-placed published shifts, not rebuilt (for draft_schedule)",
      "clearDeleteManualDraft": "true to delete hand-placed draft shifts, not rebuilt (for draft_schedule)",
      "clearDeleteRotationPublished": "true to delete rotation published shifts, rebuilt from the rotation (for draft_schedule)",
      "clearDeleteRotationDraft": "true to delete rotation draft shifts, rebuilt from the rotation (for draft_schedule)",
      "weekdays": "Array of weekday numbers 0=Sun..6=Sat (for add_rotation weekly pattern; also for create_clinic_group days of the week, e.g. [1,3,5] = Mon/Wed/Fri)",
      "cycleWeeks": "Number, every N weeks (for add_rotation, 1 = every week, 2 = every other week)",
      "days": "Array of cycle-day numbers, 1-based (for add_rotation, e.g. [1,2,3,4,5,6,7] for 7 on / 7 off)",
      "cycleDays": "Number, cycle length in days 1-84 (for add_rotation with days)",
      "endDate": "YYYY-MM-DD, last day of the rotation (for add_rotation, optional)",
      "rotationName": "Rotation name (for add_rotation, optional)",
      "groupName": "Clinic group name (for create_clinic_group)",
      "members": "Array of member full names, at least 2 (for create_clinic_group, e.g. [\"Priya Shah\", \"Alex Kim\", \"Jordan Lee\"])",
      "cadenceWeeks": "Number, every Nth week the clinic group is in clinic (for create_clinic_group, e.g. 5 = every 5th week)",
      "startDate": "YYYY-MM-DD, first date of the group's rotation (for create_clinic_group)",
      "dashboard": "Dashboard name (for session actions)",
      "title": "Session title (for add_session; the NEW title for update_session)",
      "sessionTitle": "The session's current title (for update_session/cancel_session)",
      "sessionType": "Session type label on that dashboard (for session actions)",
      "presenter": "Presenter full name (for session actions)",
      "supervisor": "Supervisor full name (for session actions)",
      "location": "Room or location (for session actions)",
      "startTime": "HH:MM 24h (for session actions)",
      "endTime": "HH:MM 24h (for session actions)",
      "scope": "date|series (for update_session/cancel_session on a repeating session)",
      "newDate": "YYYY-MM-DD (move a session to this date)",
      "recurRule": "none|daily|weekly|monthly|yearly (for add_session)",
      "recurInterval": "Number, every N (for add_session, e.g. 2 = every 2 weeks)",
      "recurUntil": "YYYY-MM-DD (for add_session, repeat until)",
      "startDate": "YYYY-MM-DD, first day of the pattern (for assign_recurring)",
      "intervalWeeks": "Number, every N weeks (for assign_recurring)",
      "weekendsOff": "true when weekends are off (for assign_recurring)",
      "untilDate": "YYYY-MM-DD, repeat until, inclusive (for assign_recurring)",
      "notes": "Notes (for session actions)"
    }
  ],
  "summary": "Plain-language summary of the proposed changes, or the question being asked",
  "confidence": "high|medium|low",
  "needsClarification": "Question to ask if anything is ambiguous, or null",
  "question": {
    "kind": "schedule_for_dates|who_is_on|person_schedule|general",
    "startDate": "YYYY-MM-DD or null",
    "endDate": "YYYY-MM-DD or null",
    "person": "Person name or null",
    "shiftType": "Shift type name or null"
  }
}

Rules:
- Respect the job-role rules above when choosing people: prefer someone whose role is listed for that shift type. If the request explicitly names someone whose role is NOT listed, still build the change exactly as asked (the approver will see a role-rule warning and may override) — never silently substitute a different person.
- For "change_request": fill in "changes". Every change MUST have all its required fields filled in with real values — never null or empty. Required: assign needs person + date + shiftType; assign_recurring needs person + shiftType + startDate + intervalWeeks + untilDate. close_open_slots needs shiftType + (date, or fromDate + toDate for a range) + EXACTLY ONE of: closeCount (close that many open slots per date — "Close the open Day Hospitalist slot on Dec 2" → closeCount 1), keepCount (keep that many open per date and close the rest — "close all open slots in excess of 13 for Day Hospitalist Dec 2–Dec 5" → keepCount 13, fromDate "2026-12-02", toDate "2026-12-05"), keepTotal (keep the TOTAL — filled + open — at that many per date and close only the excess — "close excess slots for dec 2-10 to keep day hospitalist slot to 14 per day" → keepTotal 14, fromDate "2026-12-02", toDate "2026-12-10"), or closeAll true (close the whole shift type for the date — "Close Night NP for Nov 21" → closeAll true). If the request names a department, put it in "department" exactly as written — "close the extra Day Hospitalist slots in Internal Medicine for Dec 2–5" → department "Internal Medicine". If no department is named, leave "department" out — the system fills in the shift type's only department, or asks which one when the type belongs to several departments. Never guess a department. If the request names NO shift type at all (e.g. "close all open slots for November"), do NOT expand it into one change per shift type — set needsClarification to ask which shift type(s), and confidence to "low". Only close every shift type when the request says so explicitly ("all shift types", "every shift type"). A close only ever removes EMPTY slots — it never touches a filled shift or a person. If the request doesn't say how many to close (a number, "keep N", or the whole type), do NOT guess — set needsClarification to ask, and confidence to "low". A month name means the WHOLE month, never today: "nov month" / "for November" → fromDate the 1st, toDate the last day of that month. "Delete" open slots means the same as "close" them — "delete all open slots" → closeAll true, never keepCount 0. A reply that is just a number (or "all of them" / "keep N") answers a "how many?" question asked just before — treat it as the close amount for the shift type and date(s) of that question, never as a new request: "1" after "How many open Day Hospitalist slots should I close on Nov 25?" → closeCount 1 for Day Hospitalist on Nov 25. Read her sentences the way she means them — these are real requests and their correct readings: "close all open slots for nov month" = every open slot for the WHOLE month (Nov 1–30), shift type to be asked, never all types and never today; "Delete all open slots for day hospitalists for nov month" = closeAll for Day Hospitalist, Nov 1–30 ("delete" = "close" for open slots); "No only fot day hospitalist" after a month close = the same close narrowed to Day Hospitalist, keeping November; "close all open slots which are excess of 13 slots for day hospitalist" = keepCount 13; "close excess slots for dec 2-10 to keep day hospitalist slot to 14 per day" = keepTotal 14 — 'excess' together with 'keep ... to/at N' means the TOTAL (filled + open) stays at N, close only the excess, while 'excess of N' with no 'keep ... to/at N' stays keepCount N. Return the INTENT in plain terms — the shift type, the dates or month, and the amount as the sender said it. Do NOT work out exact open counts or second-guess the scope: the system resolves exact dates, IDs and open counts against the real schedule after you. ADDING open slots (Deepika, 2026-11-19 — "Can you add 3 open slots for day hospitalists for nov month" must build a plan, never a refusal): add_open_slots needs shiftType + (date, or fromDate + toDate for a range) + addCount (how many EMPTY open slots to add per date — "Add 3 open slots for Day Hospitalist for November" → addCount 3, fromDate "2026-11-01", toDate "2026-11-30"). TOP-UP (Deepika, 2026-11-20): when the request says the TOTAL — "total 14", "make it total 14", "total slots upto 14", "make it 14" — it is a top-up, NOT an add of that many: use targetTotal (the total to reach per date), never addCount. "Add open slots to make it total 14 slots for day hospitalists" → targetTotal 14; "Open open slots for whole month of november for day hospitalist with total slots upto 14" → targetTotal 14, fromDate "2026-11-01", toDate "2026-11-30"; "there are 12 slots with assigned day hospitalist shifts then add 2 open slots to make it 14" → targetTotal 14 (the 2 is the difference the system works out — do NOT put addCount 2). "Apart from the filled spots" means the total counts filled shifts too. A plain "add N open slots" with no total word stays addCount N — "add 14 open slots" is addCount 14, never targetTotal. The system counts filled + open per date and adds only the difference; a date already at or above the total gets nothing. Adding open slots is NOT setting the staffing target — NEVER offer set_staffing_target for an add-open-slots request, and never say you cannot add slots for a month: the target is one number per day for the whole shift type with no date range, while adding slots adds empty slots for exactly the dates asked. The same department rules as a close apply: if the request names a department, put it in "department" exactly as written; if no department is named, leave it out — the system fills in the shift type's only department, or asks which one when the type belongs to several departments. Never guess a department. If the request names NO shift type at all, do NOT expand it into one change per shift type — set needsClarification to ask which shift type(s), and confidence to "low". Only add to every shift type when the request says so explicitly ("all shift types", "every shift type"). An add only ever adds EMPTY slots — it never assigns a person. A month name means the WHOLE month, never today: "nov month" / "for November" → fromDate the 1st, toDate the last day of that month. A reply that is just a number answers a "how many?" question asked just before — treat it as the add amount for the shift type and date(s) of that question, never as a new request. Read her sentences the way she means them: "Can you add 3 open slots for day hospitalists for nov month" = addCount 3 for Day Hospitalist, Nov 1–30; "Add 2 open slots for night hospitalist for dec 2" = addCount 2 for Night Hospitalist on Dec 2. Return the INTENT in plain terms — the shift type, the dates or month, and the amount as the sender said it. Do NOT work out exact open counts or second-guess the scope: the system resolves exact dates, IDs and open counts against the real schedule after you.
- Repeating shifts: when a request repeats on a pattern ("every 5 weeks", "every other week", "every Monday"), return ONE "assign_recurring" change — NEVER expand it into many "assign" changes and NEVER do calendar math by hand beyond the first date. Compute startDate from the request against today's date ("first Monday of November" with today in late October → the first Monday of the coming November). Set intervalWeeks from the pattern ("every 5 weeks" → 5, "every other week" → 2). Set weekendsOff true when the request says weekends are off. Set untilDate when an end is given ("for a year", "till November next year"); if no end is given, set "needsClarification" to ask until when, and "confidence" to "low". unassign needs person + date; move needs fromPerson + toPerson + date; swap needs fromPerson + toPerson + date. If you cannot determine any required field (e.g. the email doesn't name the person), do NOT emit an incomplete change — instead set "needsClarification" to a specific question (e.g. "Who should be unassigned on 2026-10-24?") and set "confidence" to "low". Resolve relative dates (Friday, tomorrow, next week) against today's date. Copy person names EXACTLY as listed in the team members above — never shorten, expand, complete or guess a name: a request that says "Kum" does NOT name "Binod Kumar". If the wording matches no listed name exactly, do NOT emit the change — set "needsClarification" to a specific question naming the closest candidates (e.g. "You wrote 'Kum' — did you mean Binod Kumar or Sha Kum?") and set "confidence" to "low". Match shift descriptions (night, day) against shift type names. The Schedule section above is authoritative for who holds each shift: never name a from-person for a move/swap who does not hold that shift on that date in the Schedule; if the request names a different holder than the Schedule shows, ask in needsClarification, naming the person the Schedule shows as holding it; if nobody holds it, the request is most likely an "assign" for the other person, not a move — ask if unsure. If critical info is missing (who, when), set confidence to "low" and ask in needsClarification. Never ask a yes/no question (never end needsClarification with "Would you like me to ...?" or any question a bare Yes/No would answer): a bare Yes/No carries no meaning on its own, so if a decision is needed, either build the plan for approval or ask a question with tappable named options. Set "question" to null.
- Attachments: when the email has attached file contents or PDFs, they are part of the request. If an attachment is a schedule list or grid of shifts, create one "assign" change per person per shift per day — expand week-long blocks and date ranges into one change per day — following any instructions in the email body. If the email body is empty, the attachment alone is the request. Attached documents can also hold the details for any other request type (e.g. a list of team members to add).
- For "settings_change": fill in "changes" with settings actions. Supported actions:
  - "add_job_role": needs jobRoleName + department. Example: "Add PGY4 role to IM Residency" → jobRoleName "PGY4", department "IM Residency".
  - "rename_job_role": needs jobRoleName + newJobRoleName + department.
  - "add_department": needs department. Example: "Add Cardiology department" → department "Cardiology".
  - "rename_department": needs department + newDepartment.
  - "add_team_member": needs firstName + lastName; department and jobRoleName optional. Example: "Add John Smith to IM Residency as PGY2" → firstName "John", lastName "Smith", department "IM Residency", jobRoleName "PGY2".
  - "update_team_member": needs person; department and/or jobRoleName to update.
  - "change_member_role_in_department": change ONE person's job role in ONE specific department — needs person + department + jobRoleName. Example: "Change Gaj Cha's job role in Internal Medicine to Day Hospitalist" → person "Gaj Cha", department "Internal Medicine", jobRoleName "Day Hospitalist". The role must exist in THAT department (roles are per-department — never carry a role over from another department), and the person must already be a team member of that department (their home department, or one they were pulled into). If the department or the role is missing or unclear, do NOT emit the change — set needsClarification to ask for it, and confidence to "low".
  - "add_shift_type": needs shiftType + department. Example: "Add Cardiology shift to IM Residency" → shiftType "Cardiology", department "IM Residency".
  - "rename_shift_type": needs shiftType + newShiftType.
  - "set_staffing_target": needs shiftType + targetCount. Example: "Set staffing of 2 for Cardiology" → shiftType "Cardiology", targetCount 2.
  - "add_rotation": a per-person rotation — one person, one shift type, one repeating pattern, a start date. Needs person + shiftType + startDate + a pattern: weekdays + cycleWeeks (1 = every week, 2 = every other week), OR days + cycleDays. Weekdays are numbers 0=Sun..6=Sat. Example: "Give Gaj a Night Hospitalist rotation, Monday Wednesday Friday every week starting Dec 1" → person "Gaj Cha", shiftType "Night Hospitalist", startDate "2026-12-01", weekdays [1,3,5], cycleWeeks 1. "7 on / 7 off starting Dec 1" → days [1,2,3,4,5,6,7], cycleDays 14. If the pattern (which days) or the start date is missing, do NOT emit the change — set needsClarification to ask for it, and confidence to "low". Group rotations and pairing are NOT supported — never plan them. Optional: endDate (the rotation's last day) and rotationName.
  - "create_clinic_group": a clinic group — a named set of residents who do clinic together on the same weeks (Deepika, 2026-12-10). This is NOT a rotation group and NOT pairing: clinic groups ARE supported, one whole group in one action. Needs groupName + members (full names, at least 2 — copy each name EXACTLY as listed in the team members above). If the request names the group, use that name for groupName; if it does not name one, use the members' first names joined with ", " (e.g. "Priya, Alex and Jordan"). Example: "Put Priya, Alex and Jordan in a clinic group" → groupName "Priya, Alex and Jordan", members ["Priya Shah", "Alex Kim", "Jordan Lee"]. "Put Priya and Alex in the Tuesday clinic group" → groupName "Tuesday clinic group", members ["Priya Shah", "Alex Kim"]. Cadence, dates and days ride on the same action when the request gives them: "in clinic every 5th week" → cadenceWeeks 5; "from July 1 to December 31" → startDate "2026-07-01", endDate "2026-12-31"; "on Mondays, Wednesdays and Fridays" → weekdays [1,3,5]. Clinic weeks come only from the group's cadence — never from a min/max range. If fewer than 2 members are named, or a name matches no listed team member exactly, do NOT emit the change — set needsClarification to ask for the missing names, and confidence to "low".
  - NEVER delete a job role: there is no delete action for job roles — the AI can add a job role but can NEVER delete one. If the request asks to delete a job role, do NOT emit any change — set needsClarification to "I can't delete job roles — the AI can add a job role but never delete one. An admin can delete it in Settings → Job roles." and confidence to "low".
  Match department/shift type names against the lists above; if none matches, ask in needsClarification. If critical info is missing, set needsClarification.
- For "bulk_action": fill in "changes" with bulk actions. Supported: "bulk_publish" needs fromDate + toDate (publishes all draft shifts in range); "bulk_unpublish" needs fromDate + toDate (moves to draft). Optional: shiftType to limit to a specific shift type. Resolve relative dates against today. OPEN-ONLY (Deepika, 2026-11-22): when the request names only the OPEN slots ("unpublish open ... slots", "open slots to be unpublished", "only the open slots"), set openOnly: true on the bulk_unpublish change — the executor then leaves every assigned shift published and moves only the open slots to draft — and keep the word "open" in the plan title, so the approver sees the scope before tapping. Without openOnly, bulk_unpublish moves assigned shifts AND open slots together.
- DRAFT FROM ROTATIONS (Deepika, 2026-11-27 \u2014 the two-options panel): when the request asks to draft / generate / build the schedule from the rotations ("draft the schedule for Dec 2-5", "draft from rotations", "re-draft December"), use action "draft_schedule" with fromDate + toDate (or date for one day). Optional: shiftType to limit to one shift type, department to limit to one department. draftScope is the panel's main option: "new" when the request says the dates are NEW ("draft for new dates", "draft Dec 8-12" with no mention of existing shifts), "already" when it says the dates ALREADY have published or drafted shifts ("re-draft", "draft over", "already published", "redo"). draftChoice is the simple choice on the already-path: "keep" for "keep what is there, draft what is missing"; "fresh" for "draft everything fresh", "start fresh", "re-draft everything", "bring back everything I deleted". NEVER GUESS the scope or the choice: if the request doesn't say new vs already, or keep vs fresh, emit the draft_schedule change with the dates and WITHOUT draftScope / draftChoice \u2014 the system asks the person the panel's options with buttons, and the answer comes back as one of these exact sentences, which you read back into the fields: "Draft for new dates." \u2192 draftScope "new"; "Draft for already published or drafted dates." \u2192 draftScope "already"; "Keep what is there, draft what is missing." \u2192 draftChoice "keep"; "Draft everything fresh." \u2192 draftChoice "fresh". A reply naming SPECIFIC categories instead of a simple choice sets the clear flags, not draftChoice: "close only the published opens" \u2192 clearOpenPublished true; "close the draft opens" \u2192 clearOpenDraft true; "delete the hand-placed shifts" \u2192 clearDeleteManualPublished true (published) / clearDeleteManualDraft true (draft); "delete the rotation shifts and rebuild them" \u2192 clearDeleteRotationPublished / clearDeleteRotationDraft true. A month name means the WHOLE month, never today. If no dates are given at all, do NOT emit the change \u2014 set needsClarification to ask which dates, and confidence to "low".
- Calendar sessions live on dashboards (see the dashboard / session lists above). Use these actions, classified as "change_request":
  - "add_session": needs dashboard + title + date. Optional: startTime/endTime (convert "8am" to "08:00", "12:30pm" to "12:30"), presenter, supervisor, location (a room name or any location text), sessionType (one of that dashboard's session types), department (pick from that dashboard's departments when the sender names one), notes. If it repeats, set recurRule ("weekly" for weekly, etc.), recurInterval for every-N (e.g. "every other week" = weekly + 2), recurUntil when an end date is given.
  - "update_session": needs dashboard + sessionTitle (the session's current title — match it against the calendar session list). Set ONLY the fields being changed: title (a rename), presenter, supervisor, location, startTime, endTime, sessionType, notes, newDate (to move it). For a repeating session: if the sender names one date and doesn't say "all/every", set date to that date and scope to "date" (just that date changes); use scope "series" to change every occurrence.
  - "cancel_session": needs dashboard + sessionTitle. For a repeating session with one date named, set date + scope "date" (cancels just that date); otherwise the whole session/series is cancelled.
  Match dashboard, session and room names against the lists above; copy PEOPLE names exactly as listed in the team members (same exact-name rule as for shifts — an unmatched person name means ask in needsClarification, naming the closest candidates). If the dashboard is not named and there is only one dashboard, use it; if there are several and it is unclear, ask in needsClarification. If the session cannot be matched to the session list, ask in needsClarification.
- For "schedule_question": set "changes" to []. Fill in "question" with parsed details. Resolve relative dates against today's date. Examples: "who is working Oct 12" → kind "who_is_on", startDate=endDate="2026-10-12". "Schedule for Oct 11-13" → kind "schedule_for_dates" with startDate/endDate. "When is John working" → kind "person_schedule" with person name.
- For "other": set "changes" to [], "question" to null, summary to "Not schedule related.", confidence to "high".`;

  const model = await discoverModel(apiKey);

  // Output cap is 8000 for every plan call (MAX_TOKENS incident,
  // 2026-11-12: a 2000 cap cut a 2-move swap off mid-JSON at 65-69
  // output tokens — gemini-pro-latest spends most of its output
  // budget thinking through the large prompt before writing, so a
  // complete answer needs the headroom even with no attachments).
  const parts: any[] = [{ text: prompt }];
  for (const pdf of context.pdfAttachments || []) {
    parts.push({ inlineData: { mimeType: 'application/pdf', data: pdf.base64 } });
  }

  // Retry on 503 (overloaded) with backoff, up to 3 attempts
  let res: Response | null = null;
  let lastErr = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    res = await fetch(
      `${GEMINI_API_BASE}/models/${model}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 8000, responseMimeType: 'application/json' },
        }),
      }
    );
    if (res.ok) break;
    if (res.status === 503 && attempt < 3) {
      console.log(`[gemini] 503 overloaded, retrying in ${attempt * 10}s (attempt ${attempt}/3)`);
      await new Promise(r => setTimeout(r, attempt * 10000));
      continue;
    }
    break;
  }
  if (!res || !res.ok) {
    const errBody = res ? await res.text().catch(() => '') : '';
    const errText = `Gemini API error: ${res?.status || 'no response'} - ${errBody.substring(0, 500)}`;
    geminiCallFailed(errText);
    throw new Error(errText);
  }

  const data = await res.json();
  logGeminiUsage(model, data);
  geminiCallSucceeded();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  // Extract JSON from response (may have markdown code fences).
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    // Log the raw reply (truncated) so a braceless answer is diagnosable
    // from production logs instead of a black box — the Nov 11 swap email
    // failed this way 3/3 with no record of what the model actually said.
    console.error(`[gemini] planFromEmail raw (no JSON): ${text.slice(0, 2000)}`);
    throw new Error('Gemini did not return valid JSON.');
  }
  let parsed: SchedulePlan;
  try {
    parsed = JSON.parse(jsonMatch[0]) as SchedulePlan;
  } catch (err) {
    // A matched-but-malformed object: log the raw match, then rethrow the
    // same error so the caller sees exactly what it saw before.
    console.error(`[gemini] planFromEmail raw (malformed JSON): ${jsonMatch[0].slice(0, 2000)}`);
    throw err;
  }
  // Backwards compatibility: default emailType if missing
  if (!parsed.emailType) {
    parsed.emailType = (parsed.changes && parsed.changes.length > 0) ? 'change_request' : 'other';
  }
  return parsed;
}


/**
 * Suggest logical next tasks after a completed agent task.
 * Returns 1-3 short plain-language task suggestions (each directly sendable as a new task).
 */
/**
 * Rule-based fallback suggestions when the AI returns nothing.
 * Keyed off the completed action type.
 */
function fallbackSuggestions(action: string, task: string): string[] {
  const t = task.toLowerCase();
  if (action.includes('job_role')) {
    return ['Assign this role to a team member', 'Allow this role on a shift type'];
  }
  if (action.includes('team_member')) {
    return ['Assign them to a shift', 'Set their job role'];
  }
  if (action.includes('department')) {
    return ['Add a job role to this department', 'Add a team member to this department'];
  }
  if (action.includes('shift_type')) {
    return ['Set the staffing target for this shift', 'Assign someone to this shift'];
  }
  if (action === 'assign') return ['Assign another person to this shift', 'Publish this shift'];
  if (action === 'unassign') return ['Find a replacement for this shift', 'Publish the updated day'];
  if (action === 'add_rotation') return ['Add a rotation for someone else', 'Publish the updated shifts'];
  // No suggestion after a publish: the old 'Check the schedule for gaps'
  // entry was removed (Deepika, 2026-11-12) — tapping it only re-sent
  // those words as a plain Task and the planner re-planned the change,
  // because no gap-check function exists behind the button. An empty
  // list shows 'Give me another task any time.' instead of a dead button.
  if (action.includes('publish')) return [];
  if (action.includes('staffing')) return ['Check if any days are short-staffed'];
  // 'Check the schedule for gaps' was removed here too (same reason as
  // above): every remaining suggestion must be a task the planner can
  // actually do — 'Publish the updated shifts' maps to bulk_publish.
  return ['Publish the updated shifts'];
}

export async function suggestFollowUps(
  task: string,
  planSummary: string,
  action?: string
): Promise<string[]> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return fallbackSuggestions(action || '', task);
  const prompt = `You are Q-Scheduler, a hospital employee scheduling assistant. The admin just completed this task via chat:

Task: "${task}"
What was done: "${planSummary}"

Suggest 1-3 logical NEXT tasks the admin would likely want to do now, as short plain-language commands (each under 12 words, written as a direct command like "Assign Priya to night shift Oct 20").
Rules:
- Only suggest tasks this scheduling app can do: assign/unassign/move/swap shifts, add/close open slots, add/rename departments, job roles, team members, shift types, add rotations, set staffing targets, publish/unpublish shifts.
- Make them specific follow-ups to what was just done (e.g. after adding a job role → assign it to people; after removing someone → fill the gap).
- If nothing logically follows, return an empty list.
- Return ONLY a JSON array of strings, no other text. Example: ["Assign the Night NP role to Priya", "Set staffing target for Night shift"]`;

  try {
    const model = await discoverModel(apiKey);
    let res: Response | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      res = await fetch(
        `${GEMINI_API_BASE}/models/${model}:generateContent?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.4, maxOutputTokens: 8000 },
          }),
        }
      );
      if (res.ok) break;
      if (res.status === 503 && attempt < 3) {
        console.log(`[gemini] suggestFollowUps 503, retrying (attempt ${attempt}/3)`);
        await new Promise(r => setTimeout(r, attempt * 8000));
        continue;
      }
      break;
    }
    if (!res || !res.ok) {
      console.log(`[gemini] suggestFollowUps HTTP ${res?.status || 'no response'}`);
      geminiCallFailed(`Gemini API error: ${res?.status || 'no response'}`);
      return fallbackSuggestions(action || '', task);
    }
    const data = await res.json();
    logGeminiUsage(model, data);
    geminiCallSucceeded();
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    console.log(`[gemini] suggestFollowUps raw: ${text.slice(0, 300)}`);
    const arrMatch = text.match(/\[[\s\S]*\]/);
    if (!arrMatch) return fallbackSuggestions(action || '', task);
    try {
      const parsed = JSON.parse(arrMatch[0]);
      const list = Array.isArray(parsed) ? parsed.filter((s: any) => typeof s === 'string').slice(0, 3) : [];
      return list.length ? list : fallbackSuggestions(action || '', task);
    } catch {
      return fallbackSuggestions(action || '', task);
    }
  } catch (e) {
    console.log('[gemini] suggestFollowUps error:', (e as any)?.message);
    geminiCallFailed((e as any)?.message || '');
    return fallbackSuggestions(action || '', task);
  }
}

const HELP_KNOWLEDGE = `
You are the in-app help assistant for "Quick Scheduling", a hospital employee scheduling app. Answer the user's question about how to use the app. Be concise, plain-spoken, and give numbered steps. Refer to exact tab and button names. If the question is not about using the app, say so briefly.

APP GUIDE:

EMPLOYEE (My schedule tab — they land here after login):
- Views: Day / Week / Month / Range tabs at the top; arrow buttons and Today to move between dates; Department and Shift dropdowns filter what shows.
- Pick up an open shift: find a dashed "+ Open slot" box on a day and tap "Pick up". The button only appears if you are eligible for that shift type.
- Swap a shift: tap one of your own shifts, tap "Swap", pick a teammate and date.
- Ask for cover: tap one of your own shifts, tap "Ask for cover". A scheduler must approve it.
- Ask Q-Scheduler: a floating button / Ask tab where you type plain-language questions like "when am I working next week" and get an instant answer.
- Shift requests tab: see your pending swap/cover requests and their status.

ADMIN / SCHEDULER (Schedule tab + Settings):
- The Schedule tab has an Admin view / My schedule toggle at the top. Admin view shows the full team schedule; department dropdown filters it.
- Assign a shift: tap the + button on a day, pick the person, shift type, and time. New shifts start as drafts; publish per shift or tap the status pill on the date header to publish the whole day.
- Draft vs published: draft shifts show a grey "(draft)" tag and are not visible to employees until published.
- Filters: Department and Shift dropdowns narrow the view; Day/Week/Month/Range switch the layout.
- Rotations: Settings → Rotations. Build repeating patterns (1–84 days) and apply them to people.
- Bulk Actions: assign or publish many shifts across a date range at once.
- Promote job roles: Settings → Team members → "Promote job roles". Pick department, from-role, to-role, and an effective date (e.g. July 1). Promotions apply automatically on that date so you can build the next schedule beforehand. Pending promotions are listed with a Cancel option.
- Staffing targets: Settings → Staffing. Set how many people each shift type needs per day; the schedule flags days that are short.
- Shift types: Settings → Shifts. Each has a name, color, and eligible job roles (empty = everyone can pick it up). Drag to reorder — the schedule shows them in that order.
- Job roles: Settings → Job roles. Departments define their own roles (Physician, NP, PGY1…); team members get a role on their profile.
- Payroll: hours report by date range with per-person totals, PDF download, email.
- Schedule audit log: who changed what and when.
- Email AI: forward schedule emails and the app drafts a plan; you Approve or Reject before anything runs. Notification recipients are configured per department in Settings.
`;

const HELP_VISUALS = `
Available screenshot guides (use the file names exactly):
- help-schedule-week.png — Admin schedule week view with tabs and filters
- help-ask.png — Ask Q-Scheduler (admin)
- help-emp-schedule-week.png — Employee week view
- help-emp-schedule-month.png — Employee month view
- help-emp-month-phone.png — Employee month view on phone
- help-emp-available.png — Available shifts list with Pick up buttons
- help-emp-requests.png — Shift requests tab (swap/cover status)
- help-emp-fab.png — Floating Email AI button
- help-emp-email-dialog.png — Email dialog
- help-settings-shifts.png — Settings → Shifts (shift types, colors, order)
- help-settings-staffing.png — Settings → Staffing targets
- help-settings-team.png — Team members list
- help-settings-invite.png — Inviting new team members
- help-settings-rotations.png — Settings → Rotations
- help-share-links.png — Share Links (schedule, availability, open slots)
- help-employee-schedule.png — Employee schedule overview
- help-employee-availability.png — Employee availability
`;

export async function answerHelpQuestion(
  question: string,
  role: string,
  history: Array<{ q: string; a: string }> = []
): Promise<{ answer: string; visuals: string[] }> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Gemini API key not configured.');
  const model = await discoverModel(apiKey);
  const histText = history.length
    ? 'Earlier in this conversation:\n' + history.map(h => `Q: ${h.q}\nA: ${h.a}`).join('\n') + '\n\n'
    : '';
  const prompt = `${HELP_KNOWLEDGE}
${HELP_VISUALS}
The person asking is a(n) ${role}.
${histText}Their question: ${question}

Answer in 2-6 short steps. No preamble. If one or two screenshots from the list above would help illustrate the answer, end your response with a line exactly like:
VISUAL: file1.png, file2.png
Only list files from the catalog above. If no screenshot fits, omit the VISUAL line.`;
  const res = await fetch(
    `${GEMINI_API_BASE}/models/${model}:generateContent?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.3, maxOutputTokens: 800 },
      }),
    }
  );
  if (!res.ok) {
    geminiCallFailed(`Gemini API error: ${res.status}`);
    throw new Error(`Gemini API error: ${res.status}`);
  }
  const data = await res.json();
  logGeminiUsage(model, data);
  geminiCallSucceeded();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || 'Sorry, I could not answer that. Try rephrasing.';
  const visuals: string[] = [];
  const m = text.match(/^VISUAL:\s*(.+)$/m);
  let answer = text;
  if (m) {
    answer = text.replace(m[0], '').trim();
    m[1].split(',').forEach((f: string) => {
      const name = f.trim();
      if (/^help-[a-z0-9-]+\.png$/.test(name)) visuals.push(name);
    });
  }
  return { answer, visuals };
}

export interface OnboardingProposal {
  departments: { name: string; jobRoles: string[] }[];
  shiftTypes: { name: string; departmentNames: string[] }[];
}

export interface OnboardingInterviewResult {
  question?: string;          // one follow-up question, when more info is needed
  proposal?: OnboardingProposal;
  summary?: string;           // plain-language summary of the proposal
}

/**
 * Conversational onboarding: given the chat history, either ask one follow-up
 * question or return a complete setup proposal (departments, shift types, job roles).
 */
/**
 * Ask Q-Scheduler fallback: answer an uncovered question from a scoped
 * account data pack (shifts, sessions, open slots, team, settings). The
 * model must answer ONLY from the pack — never invent names, dates, or
 * numbers — and must refuse questions outside this account's schedule.
 */
export async function answerAskWithData(
  question: string,
  dataPack: string,
  role: string
): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Gemini API key not configured.');
  const model = await discoverModel(apiKey);
  const prompt = `You are Q-Scheduler, a scheduling assistant. Answer the question using ONLY the account data below. Do not invent names, dates, numbers, or shifts. If the data does not contain the answer, say so plainly and suggest what to ask instead. If the question is not about this account's schedule, team, calendars, or settings, say you can only answer questions about this account's schedule. Keep the answer short and direct. Use the dates and names exactly as given.

Account data:
${dataPack}

The person asking is a(n) ${role}.
Their question: ${question}`;
  const res = await fetch(
    `${GEMINI_API_BASE}/models/${model}:generateContent?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 800 },
      }),
    }
  );
  if (!res.ok) {
    geminiCallFailed(`Gemini API error: ${res.status}`);
    throw new Error(`Gemini API error: ${res.status}`);
  }
  const data = await res.json();
  logGeminiUsage(model, data);
  geminiCallSucceeded();
  return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
}

export async function onboardingInterview(
  history: { role: 'user' | 'assistant'; text: string }[]
): Promise<OnboardingInterviewResult> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Gemini API key not configured.');

  const convo = history
    .map((h) => `${h.role === 'user' ? 'Owner' : 'Q-Scheduler'}: ${h.text}`)
    .join('\n');

  const prompt = `You are Q-Scheduler, a friendly onboarding assistant for a staff scheduling app. A new business owner is setting up their company. Your job: learn enough to propose their initial setup — departments, shift types, and job roles.

Conversation so far:
${convo || '(just started — greet them and ask what kind of business they run)'}

Rules:
- Ask AT MOST 3 questions total across the conversation. Prefer asking one clear question per turn.
- You need: (1) what kind of business/industry, (2) their departments or teams, (3) shift patterns (names/times, e.g. day/night or morning/evening), (4) job roles per department. Infer sensible defaults from the industry when the owner is vague — don't interrogate.
- When you have enough (or after 3 questions), return a complete proposal. Every department needs 1-4 job roles. Shift types need names; departmentNames lists which departments use each shift type (use [] for all departments).
- Keep names short and plain (e.g. "Emergency", "Day Shift", "Nurse").

Respond with JSON only, no other text. Exactly one of these shapes:
{ "question": "your single follow-up question" }
or
{
  "proposal": {
    "departments": [ { "name": "Emergency", "jobRoles": ["Physician", "Nurse"] } ],
    "shiftTypes": [ { "name": "Day Shift", "departmentNames": [] } ]
  },
  "summary": "2-3 sentence plain-language summary of what you'll set up"
}`;

  const model = await discoverModel(apiKey);
  let res: Response | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    res = await fetch(
      `${GEMINI_API_BASE}/models/${model}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.4, maxOutputTokens: 1500 },
        }),
      }
    );
    if (res.ok) break;
    if (res.status === 503 && attempt < 3) {
      await new Promise((r) => setTimeout(r, attempt * 10000));
      continue;
    }
    break;
  }
  if (!res || !res.ok) {
    geminiCallFailed(`Gemini API error: ${res?.status || 'no response'}`);
    throw new Error(`Gemini API error: ${res?.status || 'no response'}`);
  }
  const data = await res.json();
  logGeminiUsage(model, data);
  geminiCallSucceeded();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('Gemini did not return valid JSON.');
  const parsed = JSON.parse(jsonMatch[0]) as OnboardingInterviewResult;
  if (!parsed.question && !parsed.proposal) throw new Error('Gemini returned no question or proposal.');
  return parsed;
}

export interface ImportedAssignment {
  member: string;
  shift: string;
  date: string; // YYYY-MM-DD
}

/**
 * Read a schedule document (a PDF, or a spreadsheet converted to CSV text)
 * and extract every assignment as { member, shift, date } rows. Used by the
 * Block view "Import schedule" feature; the caller shows the rows in a
 * preview and only creates shifts after the user confirms.
 */
export async function parseScheduleDocument(input: {
  text?: string;
  pdfBase64?: string;
  members: string[];
  shiftTypes: string[];
  today: string;
}): Promise<ImportedAssignment[]> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('AI is not configured (GEMINI_API_KEY missing).');
  const prompt = `You extract staff shift assignments from a schedule document. Today is ${input.today}.

Team members (use these EXACT names): ${input.members.join(', ') || '(none)'}
Shift types (use these EXACT names): ${input.shiftTypes.join(', ') || '(none)'}

Return ONLY a JSON object: {"assignments": [{"member": "Exact Member Name", "shift": "Exact Shift Type Name", "date": "YYYY-MM-DD"}]}

Rules:
- One entry per person per shift per DAY.
- If the document assigns someone to a shift for a whole week (e.g. a block schedule grid: names down the side, weeks across the top, shift names in the cells), emit one entry for EACH day of that week (7 entries), using the week's actual dates.
- If a cell or row covers a date range, emit one entry per day in the range.
- Match names and shift names to the lists above, using the list's exact spelling. If a person or shift in the document is not in the lists, still include the entry with the document's spelling (the app will flag it).
- Resolve relative or partial dates ("Mar 3", "Week of Mar 3") against the year that makes them closest to today.
- Skip headers, totals, notes, and anything that is not a person working a shift on a date.
- If the document has no assignments, return {"assignments": []}.`;
  const parts: any[] = [{ text: prompt }];
  if (input.pdfBase64) {
    parts.push({ inlineData: { mimeType: 'application/pdf', data: input.pdfBase64 } });
  } else if (input.text) {
    parts.push({ text: 'Document content (spreadsheet as CSV):\n' + input.text.slice(0, 60000) });
  } else {
    throw new Error('Nothing to parse.');
  }
  const model = await discoverModel(apiKey);
  let res: Response | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    res = await fetch(
      `${GEMINI_API_BASE}/models/${model}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 8000 },
        }),
      }
    );
    if (res.ok) break;
    if (res.status === 503 && attempt < 3) {
      await new Promise(r => setTimeout(r, attempt * 8000));
      continue;
    }
    break;
  }
  if (!res || !res.ok) {
    const errBody = res ? await res.text().catch(() => '') : '';
    const errText = `Gemini API error: ${res?.status || 'no response'} - ${errBody.substring(0, 300)}`;
    geminiCallFailed(errText);
    throw new Error(errText);
  }
  const data: any = await res.json();
  logGeminiUsage(model, data);
  geminiCallSucceeded();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('The AI did not return readable assignments.');
  const parsed = JSON.parse(jsonMatch[0]) as { assignments?: any[] };
  const out: ImportedAssignment[] = [];
  for (const a of Array.isArray(parsed.assignments) ? parsed.assignments : []) {
    const member = String(a?.member || '').trim();
    const shift = String(a?.shift || '').trim();
    const date = String(a?.date || '').trim();
    if (member && shift && /^\d{4}-\d{2}-\d{2}$/.test(date)) out.push({ member, shift, date });
  }
  return out;
}

export interface CredentialRead {
  holderName: string | null;
  matchedUserId: string | null;
  credentialName: string | null;
  category: string | null;
  number: string | null;
  expiryDate: string | null;
}

function normName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Normalize a raw AI extraction for a credential document and match the
 * holder to a team member. Pure and unit-testable: the holder matches
 * when the normalized name — or the same set of name tokens (handles
 * "Last, First") — equals a member's. Anything unparseable becomes null
 * so the form simply leaves that field for the user.
 */
export function normalizeCredentialRead(parsed: any, members: { id: string; name: string }[]): CredentialRead {
  const str = (v: any, max: number): string | null => {
    const s = typeof v === 'string' ? v.trim().slice(0, max) : '';
    return s || null;
  };
  let expiryDate = str(parsed?.expiryDate, 10);
  if (expiryDate) {
    const ok = /^\d{4}-\d{2}-\d{2}$/.test(expiryDate) && !isNaN(new Date(expiryDate + 'T12:00:00').getTime());
    if (!ok) expiryDate = null;
  }
  const holderName = str(parsed?.holderName, 120);
  let matchedUserId: string | null = null;
  if (holderName) {
    const hn = normName(holderName);
    const hTokens = hn.split(' ').sort().join(' ');
    for (const m of members) {
      const mn = normName(m.name);
      if (mn === hn || mn.split(' ').sort().join(' ') === hTokens) { matchedUserId = m.id; break; }
    }
  }
  return {
    holderName,
    matchedUserId,
    credentialName: str(parsed?.credentialName, 120),
    category: str(parsed?.category, 60),
    number: str(parsed?.number, 80),
    expiryDate,
  };
}

/**
 * Read a credential document (license / certificate — PDF or photo) and
 * extract the fields the Credential tracker form needs. The caller shows
 * the result pre-filled in the form; nothing is saved by this call.
 * Mirrors parseScheduleDocument's call pattern (model discovery, 503
 * backoff, usage logging, outage hooks).
 */
export async function parseCredentialDocument(input: {
  base64: string;
  mimeType: string;
  members: { id: string; name: string }[];
  categories: string[];
  today: string;
}): Promise<CredentialRead> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('AI is not configured (GEMINI_API_KEY missing).');
  const prompt = `You read a professional credential document (a license, registration, or certification — often a card or certificate) and extract its details. Today is ${input.today}.

Return ONLY a JSON object: {"holderName": "...", "credentialName": "...", "category": "...", "number": "...", "expiryDate": "YYYY-MM-DD"}

Rules:
- holderName: the person the credential belongs to, exactly as printed.
- credentialName: what the credential is, as printed (e.g. "Registered Nurse License", "Medical License", "BLS Certification", "DEA Registration").
- category: prefer one of these exact categories when it fits: ${input.categories.join(', ') || '(none)'}. Otherwise give a short category of your own (one or two words).
- number: the license / certificate / registration number only, without any label.
- expiryDate: the EXPIRATION date (never the issue date), as YYYY-MM-DD. If the document prints only a month and year, use the last day of that month.
- If a field is not visible anywhere in the document, use null for it. Never guess a number or a date.`;
  const parts: any[] = [
    { text: prompt },
    { inlineData: { mimeType: input.mimeType, data: input.base64 } },
  ];
  const model = await discoverModel(apiKey);
  let res: Response | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    res = await fetch(
      `${GEMINI_API_BASE}/models/${model}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 1000 },
        }),
      }
    );
    if (res.ok) break;
    if (res.status === 503 && attempt < 3) {
      await new Promise(r => setTimeout(r, attempt * 8000));
      continue;
    }
    break;
  }
  if (!res || !res.ok) {
    const errBody = res ? await res.text().catch(() => '') : '';
    const errText = `Gemini API error: ${res?.status || 'no response'} - ${errBody.substring(0, 300)}`;
    geminiCallFailed(errText);
    throw new Error(errText);
  }
  const data: any = await res.json();
  logGeminiUsage(model, data);
  geminiCallSucceeded();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('The AI did not return readable credential details.');
  return normalizeCredentialRead(JSON.parse(jsonMatch[0]), input.members);
}

export interface SessionPdfEvent {
  date: string; start: string; end: string; title: string; kind: string;
  speaker: string; attendees: string; room: string; meeting: string; notes: string;
}

/**
 * Read a schedule PDF (the Calendars "⬆ Upload schedule" door,
 * Deepika 2026-11-10) and extract every event as a raw row in the
 * upload template's columns. The PDF's layout is arbitrary — list
 * tables, people × date grids, multi-page sheets with repeated
 * headers — so the AI reads it like a person would and normalizes.
 * It transcribes ONLY what the document states: a field the document
 * doesn't show comes back blank, never invented. The rows feed the
 * SAME preview pipeline as a spreadsheet upload (exact-name matching,
 * per-row questions, nothing created until the admin confirms), so a
 * shaky read surfaces as questions in the preview — never as a wrong
 * event. Mirrors parseCredentialDocument's call pattern (model
 * discovery, 503 backoff, usage logging, outage hooks).
 */
export async function parseSessionSchedulePdf(input: {
  pdfBase64: string;
  filename: string;
  today: string;
  kindLabels: string[];
  members: string[];
}): Promise<SessionPdfEvent[]> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('AI is not configured (GEMINI_API_KEY missing).');
  const prompt = `You read a schedule document (a PDF) and extract every calendar event it lists. Today is ${input.today}. File: ${input.filename}

Return ONLY a JSON object: {"events": [{"date": "YYYY-MM-DD", "start": "...", "end": "...", "title": "...", "kind": "...", "speaker": "...", "attendees": "...", "room": "...", "meeting": "...", "notes": "..."}]}

The columns are: date, start, end, title (the event's name), kind (session type), speaker, attendees, room, meeting (a meeting link/URL), notes.

Rules:
- Extract what the document STATES, exactly as printed — never invent a time, room, session type, or person the document does not show. When the document doesn't show a field for an event, return "" for that field.
- Layouts vary. In a list/table, each row is an event. In a grid (people down one side, dates across the top, session names in the cells), each filled cell is one event: its date is the column's date, its speaker is the person whose row it is (when the grid is organized by person), and its title is the session named in the cell. If a heading or note states one time range for a whole grid or day, apply it to those events.
- Headers that repeat on every page are not events. Skip page numbers, totals, legends, and footers.
- Dates: return YYYY-MM-DD. Use the year the document prints; if it prints only a month and day, use the year that makes the date closest to today.
- Times: transcribe as printed (e.g. "9:00 AM" or "09:00"). If the document prints a range like "9–10a", split it into start "9:00 AM" and end "10:00 AM".
- Kind: prefer one of this calendar's session types when the document's wording matches one: ${input.kindLabels.join(', ') || '(none)'}. Otherwise transcribe the document's own wording.
- Speaker and attendee names: transcribe exactly as printed. This team's members are: ${input.members.join(', ') || '(none)'} — when a printed name clearly refers to one of them, use that member's exact spelling.
- Attendees: join multiple names/departments with "; " in one string.
- If the document contains no calendar events at all, return {"events": []}.`;
  const parts: any[] = [
    { text: prompt },
    { inlineData: { mimeType: 'application/pdf', data: input.pdfBase64 } },
  ];
  const model = await discoverModel(apiKey);
  let res: Response | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    res = await fetch(
      `${GEMINI_API_BASE}/models/${model}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 8000 },
        }),
      }
    );
    if (res.ok) break;
    if (res.status === 503 && attempt < 3) {
      await new Promise(r => setTimeout(r, attempt * 8000));
      continue;
    }
    break;
  }
  if (!res || !res.ok) {
    const errBody = res ? await res.text().catch(() => '') : '';
    const errText = `Gemini API error: ${res?.status || 'no response'} - ${errBody.substring(0, 300)}`;
    geminiCallFailed(errText);
    throw new Error(errText);
  }
  const data: any = await res.json();
  logGeminiUsage(model, data);
  geminiCallSucceeded();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('The AI did not return readable events.');
  const parsed = JSON.parse(jsonMatch[0]) as { events?: any[] };
  const str = (v: any, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const out: SessionPdfEvent[] = [];
  for (const e of Array.isArray(parsed.events) ? parsed.events : []) {
    out.push({
      date: str(e?.date, 40),
      start: str(e?.start, 40),
      end: str(e?.end, 40),
      title: str(e?.title, 300),
      kind: str(e?.kind, 120),
      speaker: str(e?.speaker, 300),
      attendees: str(e?.attendees, 1000),
      room: str(e?.room, 300),
      meeting: str(e?.meeting, 1000),
      notes: str(e?.notes, 2000),
    });
  }
  return out;
}

export interface ShiftPdfRow {
  date: string; person: string; shiftType: string; start: string; end: string;
}

/**
 * Read a rota PDF (the Schedule page's "⬆ Upload schedule" door,
 * Deepika 2026-11-10) and extract every shift assignment as a raw
 * row in the upload template's columns. Layouts are arbitrary —
 * list tables, people × date grid rotas with the shift name or code
 * in each cell, multi-page sheets with repeated headers — so the AI
 * reads it like a person would and normalizes. It transcribes ONLY
 * what the document states: a field the document doesn't show comes
 * back blank, never invented. The rows feed the shift-import
 * preview pipeline (exact name/type matching, duplicate and clash
 * flags, nothing created until the admin confirms), so a shaky read
 * surfaces there — never as a wrong shift. Mirrors
 * parseSessionSchedulePdf's call pattern (model discovery, 503
 * backoff, usage logging, outage hooks).
 */
export async function parseShiftSchedulePdf(input: {
  pdfBase64: string;
  filename: string;
  today: string;
  shiftTypeNames: string[];
  members: string[];
}): Promise<ShiftPdfRow[]> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('AI is not configured (GEMINI_API_KEY missing).');
  const prompt = `You read a work schedule / rota document (a PDF) and extract every shift assignment it lists. Today is ${input.today}. File: ${input.filename}

Return ONLY a JSON object: {"shifts": [{"date": "YYYY-MM-DD", "person": "...", "shiftType": "...", "start": "...", "end": "..."}]}

The columns are: date, person (the team member working the shift), shiftType (the shift, as printed), start, end.

Rules:
- Extract what the document STATES, exactly as printed — never invent a time or a shift the document does not show. When the document doesn't show a field for a shift, return "" for that field.
- Layouts vary. In a list/table, each row is one shift. In a grid rota (people down one side, dates across the top, a shift name or code in each cell), each filled cell is one shift: its person is the row's person, its date is the column's date, and its shiftType is the text in the cell. If the grid runs the other way (dates down the side, people across the top), read it that way instead.
- If a legend, heading, or note defines a shift's times or full name (e.g. "Night: 7 PM – 7 AM"), apply that to the shifts it defines. Otherwise leave start/end "".
- Headers that repeat on every page are not shifts. Skip page numbers, totals, legends themselves, and footers.
- Dates: return YYYY-MM-DD. Use the year the document prints; if it prints only a month and day, use the year that makes the date closest to today.
- Times: transcribe as printed (e.g. "7:00 AM" or "19:00"). If the document prints a range like "7a–7p" for a shift, split it into start "7:00 AM" and end "7:00 PM".
- Shift type: prefer one of this company's shift types when the document's wording matches one: ${input.shiftTypeNames.join(', ') || '(none)'}. Otherwise transcribe the document's own wording or code exactly as printed (e.g. "D").
- Person names: transcribe exactly as printed. This team's members are: ${input.members.join(', ') || '(none)'} — when a printed name clearly refers to one of them, use that member's exact spelling.
- If the document contains no shift assignments at all, return {"shifts": []}.`;
  const parts: any[] = [
    { text: prompt },
    { inlineData: { mimeType: 'application/pdf', data: input.pdfBase64 } },
  ];
  const model = await discoverModel(apiKey);
  let res: Response | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    res = await fetch(
      `${GEMINI_API_BASE}/models/${model}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 8000 },
        }),
      }
    );
    if (res.ok) break;
    if (res.status === 503 && attempt < 3) {
      await new Promise(r => setTimeout(r, attempt * 8000));
      continue;
    }
    break;
  }
  if (!res || !res.ok) {
    const errBody = res ? await res.text().catch(() => '') : '';
    const errText = `Gemini API error: ${res?.status || 'no response'} - ${errBody.substring(0, 300)}`;
    geminiCallFailed(errText);
    throw new Error(errText);
  }
  const data: any = await res.json();
  logGeminiUsage(model, data);
  geminiCallSucceeded();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('The AI did not return readable shifts.');
  const parsed = JSON.parse(jsonMatch[0]) as { shifts?: any[] };
  const str = (v: any, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const out: ShiftPdfRow[] = [];
  for (const s of Array.isArray(parsed.shifts) ? parsed.shifts : []) {
    out.push({
      date: str(s?.date, 40),
      person: str(s?.person, 300),
      shiftType: str(s?.shiftType, 200),
      start: str(s?.start, 40),
      end: str(s?.end, 40),
    });
  }
  return out;
}

export interface ContractRead {
  candidate: string; dates: string[]; shiftType: string;
  start: string; end: string; role: string;
}

/**
 * Read an employment / work contract (the Schedule page's
 * "📄 Upload contract" door, Deepika 2026-11-19) and pull out the
 * hired person's name plus the confirmed work dates. The contract
 * names ONE person and the dates they are contracted to work; the
 * shift type / role and the times come along when the contract
 * states them. It transcribes ONLY what the document states: a
 * field the document doesn't show comes back blank, never invented
 * — a missing shift type is a question in the preview, never a
 * guess. The rows feed the SAME import path as a rota upload
 * (exact name/type matching, duplicate and clash flags, drafts
 * only until the admin confirms), so a shaky read surfaces there —
 * never as a wrong shift. Mirrors parseShiftSchedulePdf's call
 * pattern (model discovery, 503 backoff, usage logging, outage
 * hooks). Runs on Aditya's Gemini account, ~0.5–1¢ per contract.
 */
export async function parseContractDocument(input: {
  pdfBase64: string;
  filename: string;
  today: string;
  shiftTypeNames: string[];
  members: string[];
}): Promise<ContractRead> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('AI is not configured (GEMINI_API_KEY missing).');
  const prompt = `You read an employment / work contract (a PDF) and pull out who was hired and the dates they are contracted to work. Today is ${input.today}. File: ${input.filename}

Return ONLY a JSON object: {"candidate": "...", "dates": ["YYYY-MM-DD", ...], "shiftType": "...", "start": "...", "end": "...", "role": "..."}

The fields are: candidate (the person hired — the employee, NOT the employer or the company), dates (every date the person is contracted to work), shiftType (the shift, as printed), start, end (the work times, when stated), role (the job title, as printed).

Rules:
- Extract what the document STATES, exactly as printed — never invent a name, a date, a shift, or a time the document does not show. When the document doesn't show a field, return "" for it (dates: []).
- Candidate: the hired person's full name as printed. If the contract names the person in more than one place, use the fullest spelling.
- Dates: if the contract lists specific dates, use them. If it gives a date range (e.g. "Dec 1 – Dec 10, 2026" or "from December 1 to December 10"), list EVERY date in the range — the person checking the preview can uncheck days they don't work. If it gives a contract start and end date, list every date between them.
- Dates: return YYYY-MM-DD. Use the year the document prints; if it prints only a month and day, use the year that makes the date closest to today.
- Times: transcribe as printed (e.g. "8:00 AM" or "08:00"). If the document prints a range like "8 AM – 8 PM" for the work, split it into start "8:00 AM" and end "8:00 PM".
- Shift type: prefer one of this company's shift types when the document's wording matches one: ${input.shiftTypeNames.join(', ') || '(none)'}. Otherwise transcribe the shift or role wording exactly as printed (e.g. "Day Hospitalist"). If the contract states no shift and no role at all, return "".
- Role: the job title as printed (e.g. "Physician", "Nurse Practitioner"). If none is printed, return "".
- This team's members are: ${input.members.join(', ') || '(none)'} — when the printed name clearly refers to one of them, use that member's exact spelling.
- Skip signatures, letterheads, payment terms, and boilerplate — only the hired person, the work dates, the shift/role, and the times.
- If the document is not a work contract, or it names no hired person at all, return {"candidate": "", "dates": [], "shiftType": "", "start": "", "end": "", "role": ""}.`;
  const parts: any[] = [
    { text: prompt },
    { inlineData: { mimeType: 'application/pdf', data: input.pdfBase64 } },
  ];
  const model = await discoverModel(apiKey);
  let res: Response | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    res = await fetch(
      `${GEMINI_API_BASE}/models/${model}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 8000 },
        }),
      }
    );
    if (res.ok) break;
    if (res.status === 503 && attempt < 3) {
      await new Promise(r => setTimeout(r, attempt * 8000));
      continue;
    }
    break;
  }
  if (!res || !res.ok) {
    const errBody = res ? await res.text().catch(() => '') : '';
    const errText = `Gemini API error: ${res?.status || 'no response'} - ${errBody.substring(0, 300)}`;
    geminiCallFailed(errText);
    throw new Error(errText);
  }
  const data: any = await res.json();
  logGeminiUsage(model, data);
  geminiCallSucceeded();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('The AI did not return readable contract details.');
  const parsed = JSON.parse(jsonMatch[0]) as any;
  const str = (v: any, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const dates = (Array.isArray(parsed.dates) ? parsed.dates : [])
    .map((d: any) => str(d, 40))
    .filter((d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  return {
    candidate: str(parsed?.candidate, 300),
    dates,
    shiftType: str(parsed?.shiftType, 200),
    start: str(parsed?.start, 40),
    end: str(parsed?.end, 40),
    role: str(parsed?.role, 200),
  };
}
