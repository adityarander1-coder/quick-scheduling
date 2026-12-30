// util/residencyRules.ts — Residency program rules box + AI autofill
// (Deepika, 2026-12-10). ONE shared engine: the rules box UI, the
// autofill endpoints, and the Task/Email AI planner (via runTaskPlan,
// the same-brain path) all read the same saved rules through
// loadProgramRules(). Hard ACGME 2026 / ABIM Dec 2025 limits are
// constants here — they can be shown read-only but never edited away.
//
// Weeks are PER RESIDENT: every resident in the same PGY gets the same
// weeks per rotation by default. A per-resident override is an explicit
// named exception (resident + rotation + weeks + reason); the week
// difference is absorbed by that resident's Elective weeks, so the
// year still totals 52.

import { query } from '../db';

export interface HardRule { id: string; text: string; source: string; }

export const HARD_RULES: HardRule[] = [
  { id: 'total-36', text: '36 months total residency, including vacation time.', source: 'ABIM Dec 2025' },
  { id: 'clinical-30', text: 'At least 30 months of clinical experience.', source: 'ACGME 4.11.a' },
  { id: 'outpatient-10', text: 'At least 10 months of clinical experience in the outpatient setting.', source: 'ACGME 4.11.c.1' },
  { id: 'inpatient-10', text: 'At least 10 months of clinical experience in inpatient and critical care settings.', source: 'ACGME 4.11.c.2' },
  { id: 'icu-2-6', text: 'Critical care: at least 2 months and at most 6 months in total, and not solely in PGY-1.', source: 'ACGME 4.11.c.2.a' },
  { id: 'subspecialties', text: 'Foundational experience in each internal medicine subspecialty, plus geriatric medicine, hospice and palliative medicine, addiction medicine, emergency medicine, and neurology.', source: 'ACGME 4.11.c.3/c.4' },
  { id: 'individualized-6', text: 'At least 6 months of individualized educational experiences.', source: 'ACGME 4.11.d' },
  { id: 'night-float', text: 'Night float: at most 2 months in any year, at most 4 months in total, and at most 1 month consecutive.', source: 'ACGME 6.26.a/b' },
  { id: 'pgy1-caps', text: 'PGY-1 patient caps: at most 5 new patients per admitting day, 8 new in 48 hours, 10 patients under ongoing care.', source: 'ACGME 4.11.e.7-9' },
  { id: 'abim-direct-24', text: 'At least 24 months of direct patient responsibility, including at least 6 months on internal medicine rotations in the R-1 year.', source: 'ABIM Dec 2025' },
  { id: 'abim-elective-3', text: 'At most 3 months of other electives approved by the program director, and at most 3 months of vacation/leave.', source: 'ABIM Dec 2025' },
  { id: 'hours-80', text: '80-hour week, 1 day off in 7, in-house call no more often than every 3rd night averaged over 4 weeks.', source: 'ACGME 6.26-6.28' },
];

export interface Range { min: number; max: number; }
/** Min and max weeks per rotation per PGY, per resident — never a
 * total (Deepika, 2026-12-10: "I just say the minimum rule, I don't
 * give total number of weeks" + "also give min and max number, to
 * make more specific"). A blank min is 0; a blank max is 52. */
export type WeeksTable = Record<string, Record<string, Range>>; // PGY -> rotation -> {min, max}
export interface RuleOverride { userId: string; rotation: string; weeks: number; reason: string; }
export interface ClinicGroup {
  id: string;
  name: string;
  memberIds: string[];
  memberNames: string[];
  /** Clinic cadence (Deepika, 2026-12-10): the group is in clinic
   * every Nth week (e.g. 5 = weeks 5, 10, 15, 20, ...). Null = no
   * fixed cadence — clinic weeks are spread evenly as before. */
  cadenceWeeks: number | null;
  /** Dates and days of the week (Deepika, 2026-12-10): for each
   * group, give the rotation like dates (from-to) and which days of
   * the week the group does that rotation (e.g. Mon, Wed, Fri).
   * Autofill only places the group's rotation on the selected days
   * inside the selected dates, and never outside them. Days are
   * 0-6 (0 = Sunday); null = every day of the week. */
  startDate: string | null;
  endDate: string | null;
  days: number[] | null;
}

export interface SavedRules {
  plainRules: string;
  weeks: WeeksTable;
  /** Block length per rotation (Deepika, 2026-12-10): some rotations
   * are preferably filled in 4-week blocks — 1, 2 or 4 weeks per
   * block, picked per rotation. Clinic has NO min/max and NO block
   * length here: clinic weeks come only from a clinic group's
   * cadence, never from this table. */
  blockLengths: Record<string, number>;
  /** Residents per week per rotation, keyed "PGY-N|Rotation" (Deepika, 2026-12-28). */
  capacities: Record<string, number>;
  /** Rotations the director picked for these rules (from the company's shift types). */
  selectedRotations: string[];
  overrides: RuleOverride[];
  updatedAt?: string | null;
}

const PGYS = ['PGY-1', 'PGY-2', 'PGY-3'];

export function pgyOfJobRole(jobRoleName: string | null | undefined): string | null {
  const m = /PGY-?\s*([123])/i.exec(String(jobRoleName || ''));
  return m ? `PGY-${m[1]}` : null;
}

export function isIcuRotation(name: string): boolean {
  return /icu|critical\s*care/i.test(name);
}
export function isNightFloatRotation(name: string): boolean {
  return /night\s*float|^nf$/i.test(name);
}
export function isClinicRotation(name: string): boolean {
  return /clinic|ambulatory|outpatient/i.test(name);
}
export function isElectiveRotation(name: string): boolean {
  return /^elective$/i.test(name.trim());
}
/** ACGME/ABIM per-year maximum shown prefilled in the rules box
 * (Deepika, 2026-12-28), or null where the rulebook sets no cap.
 * Total-only caps are distributed evenly (Critical Care 24 total
 * shown as 8/yr; vacation/elective 12 total as 4/yr). A saved max
 * equal to this cap alone does not make a year "chosen". */
export function acgmePerYearCap(name: string): number | null {
  if (isNightFloatRotation(name)) return 8;
  if (isIcuRotation(name)) return 8;
  if (isVacationRotation(name) || isElectiveRotation(name)) return 4;
  return null;
}

export function isVacationRotation(name: string): boolean {
  return /^vacation$/i.test(name.trim());
}
function isSubspecialtyRotation(name: string): boolean {
  return !isIcuRotation(name) && !isNightFloatRotation(name) && !isClinicRotation(name)
    && !isElectiveRotation(name) && !isVacationRotation(name)
    && !/ward|inpatient|hospitalist/i.test(name);
}

/** Read a min/max range out of a stored cell (blank min = 0, blank max = 52). */
export function asRange(cell: unknown): Range {
  if (cell && typeof cell === 'object') {
    const min = Number((cell as any).min);
    const max = Number((cell as any).max);
    return {
      min: Number.isFinite(min) && min > 0 ? Math.floor(min) : 0,
      max: Number.isFinite(max) && max >= 0 ? Math.floor(max) : 52,
    };
  }
  const n = Number(cell);
  // Legacy exact-weeks cell: treat it as min = max = that number.
  if (Number.isFinite(n) && n > 0) return { min: Math.floor(n), max: Math.floor(n) };
  return { min: 0, max: 52 };
}

/** Sum minimums per rotation across the given PGY tables. Clinic is
 * never a min/max rotation, so a clinic cell never counts. */
export function sumRotationMins(weeks: WeeksTable, pgys: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const pgy of pgys) {
    for (const [rot, cell] of Object.entries(weeks[pgy] || {})) {
      if (isClinicRotation(rot)) continue;
      out[rot] = (out[rot] || 0) + asRange(cell).min;
    }
  }
  return out;
}

/** Sum maximums per rotation across the given PGY tables. Clinic is
 * never a min/max rotation, so a clinic cell never counts. */
export function sumRotationMaxes(weeks: WeeksTable, pgys: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const pgy of pgys) {
    for (const [rot, cell] of Object.entries(weeks[pgy] || {})) {
      if (isClinicRotation(rot)) continue;
      out[rot] = (out[rot] || 0) + asRange(cell).max;
    }
  }
  return out;
}

export function validateWeeksTable(weeks: WeeksTable, knownRotations: string[]): string[] {
  const errors: string[] = [];
  const known = new Set(knownRotations.map((r) => r.toLowerCase()));
  for (const pgy of PGYS) {
    const year = weeks[pgy] || {};
    for (const [rot, cell] of Object.entries(year)) {
      if (!known.has(rot.toLowerCase())) {
        errors.push(`${pgy}: "${rot}" is not a shift type in this company — remove it or add the shift type first.`);
        continue;
      }
      if (isClinicRotation(rot)) {
        errors.push(`${pgy}: "${rot}" is a clinic rotation — clinic weeks go in the Clinic section, not the main table.`);
        continue;
      }
      const raw = cell as any;
      const minRaw = raw?.min, maxRaw = raw?.max;
      if ((minRaw !== undefined && minRaw !== '' && (!Number.isInteger(Number(minRaw)) || Number(minRaw) < 0)) ||
          (maxRaw !== undefined && maxRaw !== '' && (!Number.isInteger(Number(maxRaw)) || Number(maxRaw) < 0))) {
        errors.push(`${pgy}: min/max for "${rot}" must be whole numbers of 0 or more.`);
        continue;
      }
    }
  }
  return errors;
}

export interface RangeError { pgy: string | null; message: string; }

/**
 * Range validation (Deepika, 2026-12-10): minimums for a year must
 * total 52 or less; maximums for a year must total 52 or more; min
 * must never exceed max for the same rotation. Any violation notifies
 * her right away (live in the rules box, same as an ACGME conflict)
 * and blocks autofill for that year until fixed — it does NOT reject
 * the save, so she can see and fix the flag. `pgy` names the year
 * the violation blocks, or null when it blocks every year (run
 * totals). ACGME weeks: 1 month = 4 weeks.
 *
 * A maximum ABOVE an ACGME maximum is NOT an error here — it is a
 * warning (see validateMinMaxWarnings). A maximum is a ceiling, not
 * a promise: autofill can always fill under it and stays inside the
 * ACGME cap when it fills. Only a MINIMUM that alone would break a
 * cap blocks autofill.
 */
export function validateMinMaxRanges(
  weeks: WeeksTable,
  clinicPerPgy?: Record<string, number>,
): RangeError[] {
  const errors: RangeError[] = [];
  const push = (pgy: string | null, message: string) => errors.push({ pgy, message });
  const mins = sumRotationMins(weeks, PGYS);
  const maxes = sumRotationMaxes(weeks, PGYS);
  const sumCat = (totals: Record<string, number>, pred: (name: string) => boolean): number =>
    Object.entries(totals).filter(([rot]) => pred(rot)).reduce((s, [, w]) => s + w, 0);
  for (const pgy of PGYS) {
    const year = weeks[pgy] || {};
    // Clinic weeks come only from a group's cadence (Deepika,
    // 2026-12-10 — clinic has NO min/max): the caller passes the
    // clinic weeks that PGY already has spoken for, so the minimums
    // are judged against the weeks actually left in the year. Clinic
    // alone never flags a year, though (Deepika, 2026-12-26): with no
    // min/max set, the cadence count by itself read as "maximums add
    // up to 10 weeks" and blocked a clinic-only rotations fill. Only
    // a set min/max cell makes the year judgeable; clinic then counts
    // toward the sums, and a clinic cell never counts at all.
    const clinicTaken = Math.max(0, Math.floor(Number(clinicPerPgy?.[pgy]) || 0));
    let minSum = clinicTaken;
    let maxSum = clinicTaken;
    let anySet = false;
    for (const [rot, cell] of Object.entries(year)) {
      if (isClinicRotation(rot)) continue;
      const { min, max } = asRange(cell);
      if (min > max) push(pgy, `${pgy}: "${rot}" minimum ${min} is above maximum ${max} — lower the minimum or raise the maximum.`);
      minSum += min;
      maxSum += max;
      if (min > 0 || max < 52) anySet = true;
    }
    if (!anySet) continue; // nothing set for this year — nothing to flag
    // Weeks-left accounting (Deepika, 2026-12-27): clinic weeks are
    // already filled, so minimums/maximums are judged against the
    // weeks LEFT after clinic — say the numbers plainly so her
    // calculations are right.
    const yearNo = pgy.slice(-1);
    const left = 52 - clinicTaken;
    const minOnly = minSum - clinicTaken;
    const maxOnly = maxSum - clinicTaken;
    if (minSum > 52) push(pgy, `Year ${yearNo} (${pgy}): minimums add up to ${minOnly} weeks, but only ${left} weeks are left after ${clinicTaken} clinic weeks (52 − ${clinicTaken} = ${left}) — the year cannot be built. Lower a minimum.`);
    if (maxSum < 52) push(pgy, `Year ${yearNo} (${pgy}): maximums add up to ${maxOnly} weeks, but ${left} weeks are left after ${clinicTaken} clinic weeks (52 − ${clinicTaken} = ${left}) — raise a maximum so the weeks left can be filled.`);
    // ACGME caps, per year: only a MINIMUM that alone would break
    // the cap blocks (a maximum above the cap is a warning — see
    // validateMinMaxWarnings — because autofill can fill under it).
    const nfMin = Object.entries(year).filter(([rot]) => isNightFloatRotation(rot))
      .reduce((s, [, cell]) => s + asRange(cell).min, 0);
    if (nfMin > 8) push(pgy, `${pgy}: night float minimum ${nfMin} weeks breaks the ACGME limit of 2 months (8 weeks) of night float in any year (ACGME 6.26.a) — the minimum alone would break it.`);
  }
  // ACGME caps and minimums across the 3-year run (min totals only:
  // a minimum total above a cap would force a violation).
  const nfMinTotal = sumCat(mins, isNightFloatRotation);
  const nfMaxTotal = sumCat(maxes, isNightFloatRotation);
  if (nfMinTotal > 16) push(null, `Night float minimum totals ${nfMinTotal} weeks over 3 years — at most 4 months (16 weeks) is allowed (ACGME 6.26.a); the minimums alone would break it.`);
  const icuMinTotal = sumCat(mins, isIcuRotation);
  const icuMaxTotal = sumCat(maxes, isIcuRotation);
  if (icuMinTotal > 24) push(null, `Critical care minimum totals ${icuMinTotal} weeks over 3 years — at most 6 months (24 weeks) is allowed (ACGME 4.11.c.2.a); the minimums alone would break it.`);
  const vacMaxTotal = sumCat(maxes, isVacationRotation);
  const vacMinTotal = sumCat(mins, isVacationRotation);
  if (vacMinTotal > 12) push(null, `Vacation minimum totals ${vacMinTotal} weeks over 3 years — at most 3 months (12 weeks) of vacation/leave is allowed (ABIM Dec 2025); the minimums alone would break it.`);
  const elecMaxTotal = sumCat(maxes, isElectiveRotation);
  const elecMinTotal = sumCat(mins, isElectiveRotation);
  if (elecMinTotal > 12) push(null, `Elective minimum totals ${elecMinTotal} weeks over 3 years — at most 3 months (12 weeks) of other electives is allowed (ABIM Dec 2025); the minimums alone would break it.`);
  // ACGME minimums the maximums must leave room for: if even the
  // maximums cannot reach a minimum, autofill can never meet it.
  // (Outpatient and clinical maximums are judged at plan level —
  // clinic weeks come from group cadences, not from this table.)
  const inpatientMax = sumCat(maxes, (r) => /ward|inpatient|hospitalist/i.test(r) || isIcuRotation(r) || isNightFloatRotation(r));
  if (inpatientMax > 0 && inpatientMax < 40) push(null, `Inpatient and critical care maximum is ${inpatientMax} weeks over 3 years — the ACGME minimum of 10 months (40 weeks) cannot be met (ACGME 4.11.c.2).`);
  if (icuMaxTotal > 0 && icuMaxTotal < 8) push(null, `Critical care maximum is ${icuMaxTotal} weeks over 3 years — the ACGME minimum of 2 months (8 weeks) cannot be met (ACGME 4.11.c.2.a).`);
  if (elecMaxTotal > 0 && elecMaxTotal < 24) push(null, `Elective maximum is ${elecMaxTotal} weeks over 3 years — the ACGME minimum of 6 months (24 weeks) of individualized experience cannot be met (ACGME 4.11.d).`);
  return errors;
}

/**
 * Maximum-above-ACGME-maximum warnings (Deepika, 2026-12-10: "a max
 * above an ACGME maximum is an ACGME conflict notification"). These
 * are NOT errors: a maximum is a ceiling, and autofill stays inside
 * the ACGME cap when it fills, so the run still proceeds. They are
 * shown right away in the rules box as a notification, the same as
 * an ACGME conflict. Same RangeError shape as validateMinMaxRanges.
 */
export function validateMinMaxWarnings(weeks: WeeksTable): RangeError[] {
  const warnings: RangeError[] = [];
  const push = (pgy: string | null, message: string) => warnings.push({ pgy, message });
  const maxes = sumRotationMaxes(weeks, PGYS);
  const sumCat = (totals: Record<string, number>, pred: (name: string) => boolean): number =>
    Object.entries(totals).filter(([rot]) => pred(rot)).reduce((s, [, w]) => s + w, 0);
  for (const pgy of PGYS) {
    const year = weeks[pgy] || {};
    const nfMax = Object.entries(year).filter(([rot]) => isNightFloatRotation(rot))
      .reduce((s, [, cell]) => s + asRange(cell).max, 0);
    if (nfMax > 8) push(pgy, `${pgy}: night float maximum ${nfMax} weeks is above the ACGME limit of 2 months (8 weeks) of night float in any year (ACGME 6.26.a) — autofill will stay inside 8 weeks, but the maximum allows more.`);
  }
  const nfMaxTotal = sumCat(maxes, isNightFloatRotation);
  if (nfMaxTotal > 16) push(null, `Night float maximum totals ${nfMaxTotal} weeks over 3 years — at most 4 months (16 weeks) is allowed (ACGME 6.26.a). Autofill will stay inside 16 weeks, but the maximums allow more.`);
  const icuMaxTotal = sumCat(maxes, isIcuRotation);
  if (icuMaxTotal > 24) push(null, `Critical care maximum totals ${icuMaxTotal} weeks over 3 years — at most 6 months (24 weeks) is allowed (ACGME 4.11.c.2.a). Autofill will stay inside 24 weeks, but the maximums allow more.`);
  const vacMaxTotal = sumCat(maxes, isVacationRotation);
  if (vacMaxTotal > 12) push(null, `Vacation maximum totals ${vacMaxTotal} weeks over 3 years — at most 3 months (12 weeks) of vacation/leave is allowed (ABIM Dec 2025). Autofill will stay inside 12 weeks, but the maximums allow more.`);
  const elecMaxTotal = sumCat(maxes, isElectiveRotation);
  if (elecMaxTotal > 12) push(null, `Elective maximum totals ${elecMaxTotal} weeks over 3 years — at most 3 months (12 weeks) of other electives is allowed (ABIM Dec 2025). Autofill will stay inside 12 weeks, but the maximums allow more.`);
  return warnings;
}

/** Validate one override against a year's min/max table. The override
 * sets an exact weeks value for that resident, so it must lie inside
 * the rotation's min–max range for that resident's PGY. */
export function validateOverride(
  o: RuleOverride, weeks: WeeksTable, residentPgy: string | null,
): string[] {
  const errors: string[] = [];
  if (!o.userId) errors.push('An override needs a resident.');
  if (!o.rotation) errors.push('An override needs a rotation.');
  if (!o.reason || !String(o.reason).trim()) errors.push(`Override for "${o.rotation || '?'}" needs a reason.`);
  if (!Number.isInteger(o.weeks) || o.weeks < 0) errors.push(`Override weeks for "${o.rotation || '?'}" must be a whole number of 0 or more.`);
  if (residentPgy) {
    const year = weeks[residentPgy] || {};
    const cell = Object.entries(year).find(([rot]) => rot.toLowerCase() === String(o.rotation || '').toLowerCase());
    if (!cell) {
      errors.push(`"${o.rotation}" has no min/max set for ${residentPgy}, so it cannot be overridden for that resident.`);
    } else {
      const { min, max } = asRange(cell[1]);
      if (o.weeks < min || o.weeks > max) {
        errors.push(`Override for "${o.rotation}" is ${o.weeks} weeks, outside its ${residentPgy} range of ${min}–${max} weeks — keep the exception inside the range.`);
      }
    }
  }
  return errors;
}

/**
 * Effective per-resident min/max ranges for one year after applying
 * that resident's overrides. An override pins its rotation to an
 * exact value (min = max = override weeks); the filler then fills
 * the rest to 52 around it, so the week difference is absorbed by
 * the other rotations — Elective first — inside their own ranges.
 */
export function effectiveYearRanges(
  yearRanges: Record<string, Range>, overrides: RuleOverride[],
): { mins: Record<string, number>; maxes: Record<string, number>; applied: RuleOverride[] } {
  const mins: Record<string, number> = {};
  const maxes: Record<string, number> = {};
  for (const [rot, cell] of Object.entries(yearRanges)) {
    const r = asRange(cell);
    mins[rot] = r.min;
    maxes[rot] = r.max;
  }
  const applied: RuleOverride[] = [];
  for (const o of overrides) {
    const key = Object.keys(mins).find((rot) => rot.toLowerCase() === String(o.rotation || '').toLowerCase());
    if (!key) continue;
    mins[key] = o.weeks;
    maxes[key] = o.weeks;
    applied.push(o);
  }
  return { mins, maxes, applied };
}

/** Block length for a rotation: 1, 2 or 4 weeks per block
 * (Deepika, 2026-12-10 — some rotations are preferably filled in
 * 4-week blocks). Anything else falls back to 2. */
export function blockLengthOf(blockLengths: Record<string, number> | undefined, rotation: string, pgy?: string): number {
  // Block length is per year table (Deepika, 2026-12-28): the Year 1
  // table showed 4w while Preview used 2-week blocks, because one
  // shared select per rotation was rendered in all three year tables
  // and gathering kept the LAST table's value. Keys are "PGY-N|Rotation"
  // now; a plain rotation key (saved before) still applies to all years.
  const n = Number((pgy ? blockLengths?.[`${pgy}|${rotation}`] : undefined) ?? blockLengths?.[rotation]);
  return n === 1 || n === 2 || n === 4 ? n : 2;
}

/** Chunk sizes for `total` weeks at block length `len`, preferring
 * 4-week blocks where possible (Deepika, 2026-12-28: "use 4 weeks
 * blocks where possible"): 12 at 4 = 4+4+4, 7 at 4 = 4+3 (prefer 4, then 3, then 2, then 1),
 * 7 at 2 = 2+2+2+1. A rotation set to 2-week blocks stays 2. */
export function chunkSizes(total: number, len: number): number[] {
  const sizes: number[] = [];
  let left = Math.max(0, Math.floor(total));
  const allowed = [4, 3, 2, 1].filter((n) => n <= len);
  while (left > 0) {
    const take = allowed.find((n) => n <= left) || 1;
    sizes.push(take);
    left -= take;
  }
  return sizes;
}

/** Deal one year's rotation weeks into chunks, round-robin across
 * rotations, so the same rotation never runs back-to-back for long —
 * night float never exceeds 4 consecutive weeks (1 month). Each
 * rotation is chunked by its own block length. */
export function dealChunks(
  yearWeeks: Record<string, number>,
  blockLengths?: Record<string, number>,
  pgy?: string,
): { rotation: string; weeks: number }[] {
  const order = Object.keys(yearWeeks).filter((r) => (Number(yearWeeks[r]) || 0) > 0);
  // Stable order: wards first, then ICU, night float, clinic, the rest
  // alphabetically, elective and vacation last.
  const rank = (r: string): number => {
    if (/ward|inpatient|hospitalist/i.test(r)) return 0;
    if (isIcuRotation(r)) return 1;
    if (isNightFloatRotation(r)) return 2;
    if (isClinicRotation(r)) return 3;
    if (isElectiveRotation(r)) return 90;
    if (isVacationRotation(r)) return 91;
    return 10;
  };
  order.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const chunksByRot: { rotation: string; weeks: number }[][] = order.map((rot) => {
    const chunks: { rotation: string; weeks: number }[] = [];
    const len = blockLengthOf(blockLengths, rot, pgy);
    for (const take of chunkSizes(Number(yearWeeks[rot]) || 0, len)) {
      chunks.push({ rotation: rot, weeks: take });
    }
    return chunks;
  });
  const dealt: { rotation: string; weeks: number }[] = [];
  let progress = true;
  while (progress) {
    progress = false;
    for (const chunks of chunksByRot) {
      const c = chunks.shift();
      if (c) { dealt.push(c); progress = true; }
    }
  }
  return dealt;
}

export interface YearPlanBlock { rotation: string; startWeek: number; weeks: number; source: 'rotation' | 'block' | 'clinic'; }

export interface YearPlan {
  weeks: string[];
  blocks: YearPlanBlock[];
  clinicWeeks: { startWeek: number; weeks: number }[];
  /** Plain-words flags: 4-week blocks interrupted by a fixed rotation,
   * blocks split to fit, clinic weeks skipped because the week was
   * already filled. Soft considerations — the draft still builds. */
  flags: string[];
  /** 1-based week numbers whose clinic week was skipped because the
   * week was already filled with another rotation. */
  skippedClinicWeeks: number[];
}

/**
 * Build one 52-week year (Deepika, 2026-12-10 — clinic is separate).
 * Pass 1 places clinic first, on its own, at its EXACT cadence
 * positions (every Nth week) — or, with no cadence, spread evenly in
 * 2-week blocks. Pass 2 places the other rotations in the gaps, in
 * their own block lengths, earliest fitting gap first — so a 4-week
 * block is not interrupted by a fixed rotation where a whole gap
 * exists. A resident on a clinic rotation does only clinic that
 * week. Weeks already filled by Filling rotations (`locked`) stay
 * exactly as they are: blocks cannot fill those weeks, and the
 * preview marks them so the director can see which is which.
 * `locked` maps 0-indexed week positions to the rotation already
 * filling that week.
 */
export function buildYearPlan(args: {
  otherWeeks: Record<string, number>;
  clinicPositions: number[] | null;
  clinicName: string;
  locked?: Map<number, string>;
  blockLengths?: Record<string, number>;
  pgy?: string;
}): YearPlan {
  const { otherWeeks, clinicName } = args;
  const blockLengths = args.blockLengths || {};
  const locked = args.locked || new Map<number, string>();
  const slots: (string | null)[] = new Array(52).fill(null);
  const sources: (('rotation' | 'block' | 'clinic') | null)[] = new Array(52).fill(null);
  const flags: string[] = [];
  const skippedClinicWeeks: number[] = [];
  // Locked weeks first — they stay exactly as they are.
  for (const [idx, rot] of locked) {
    if (idx >= 0 && idx < 52) { slots[idx] = rot; sources[idx] = 'rotation'; }
  }
  const clinicBlocks: { startWeek: number; weeks: number }[] = [];
  // Pass 1 — clinic at its exact cadence positions (or spread evenly).
  let positions: number[];
  if (args.clinicPositions && args.clinicPositions.length) {
    positions = [...args.clinicPositions].sort((a, b) => a - b);
  } else {
    const count = Math.max(0, 52 - locked.size - Object.values(otherWeeks).reduce((s, w) => s + (Number(w) || 0), 0));
    positions = [];
    if (count > 0) {
      // Even spread, skipping locked weeks.
      const freeIdx: number[] = [];
      for (let i = 0; i < 52; i++) if (slots[i] === null) freeIdx.push(i);
      const n = count;
      for (let i = 0; i < n; i++) {
        const at = Math.round((i * (freeIdx.length - 1)) / Math.max(1, n - 1));
        positions.push(freeIdx[at]);
      }
      positions = [...new Set(positions)].sort((a, b) => a - b);
    }
  }
  for (const pos of positions) {
    if (pos < 0 || pos >= 52) continue;
    if (slots[pos] === null) {
      slots[pos] = clinicName;
      sources[pos] = 'clinic';
    } else if (slots[pos] === clinicName) {
      // Already clinic (a locked clinic week) — it counts as clinic.
    } else {
      // A fixed rotation interrupts the cadence: the filled week wins,
      // the clinic week is skipped and flagged, never double-booked.
      skippedClinicWeeks.push(pos + 1);
      flags.push(`Clinic week ${pos + 1} was skipped — that week is already filled with ${slots[pos]}.`);
    }
  }
  // Pass 2 — other rotations into the gaps, earliest fitting gap first.
  const chunks = dealChunks(otherWeeks, blockLengths, args.pgy);
  const freeRuns = (): { start: number; len: number }[] => {
    const runs: { start: number; len: number }[] = [];
    let s = 0;
    while (s < 52) {
      if (slots[s] === null) {
        let e = s;
        while (e + 1 < 52 && slots[e + 1] === null) e++;
        runs.push({ start: s, len: e - s + 1 });
        s = e + 1;
      } else s++;
    }
    return runs;
  };
  const place = (rot: string, start: number, len: number): void => {
    for (let k = 0; k < len; k++) { slots[start + k] = rot; sources[start + k] = 'block'; }
  };
  for (const chunk of chunks) {
    let left = chunk.weeks;
    const len = blockLengthOf(blockLengths, chunk.rotation, args.pgy);
    while (left > 0) {
      const runs = freeRuns();
      if (!runs.length) throw new Error(`No free weeks left to place ${chunk.rotation} — the year is already full.`);
      // Whole chunk into the earliest gap that fits it.
      const whole = runs.find((r) => r.len >= left);
      if (whole) {
        place(chunk.rotation, whole.start, left);
        left = 0;
        break;
      }
      // No gap fits the whole chunk: split it across the largest gap.
      // Splitting a block is flagged, never silent — and a 4-week
      // block split by a clinic week is flagged as interrupted (soft
      // consideration, Deepika 2026-12-10: whenever possible a 4-week
      // block must not be interrupted by a fixed rotation). The
      // clinic week interrupts the block when it sits inside the
      // span the whole block would have covered — from the end of
      // the piece just placed to the end of the whole chunk
      // (inclusive of the week right after the piece: that is the
      // week that breaks it). The flag names the starting week so
      // two different interrupted blocks do not collapse into one
      // identical line in the end notification.
      const biggest = [...runs].sort((a, b) => b.len - a.len)[0];
      const take = Math.min(left, biggest.len);
      let clinicBetween = false;
      for (let p = biggest.start + take; p < Math.min(52, biggest.start + left); p++) {
        if (slots[p] === clinicName) { clinicBetween = true; break; }
      }
      place(chunk.rotation, biggest.start, take);
      left -= take;
      if (len === 4 && clinicBetween) {
        flags.push(`"${chunk.rotation}" 4-week block starting week ${biggest.start + 1} was interrupted by a clinic week — it had to be split around the clinic week.`);
      } else {
        flags.push(`"${chunk.rotation}" ${chunk.weeks}-week block starting week ${biggest.start + 1} did not fit whole and was split into pieces around the weeks already filled.`);
      }
    }
  }
  const weeks = slots as string[];
  // Collapse the week list back into blocks, keeping the source.
  const blocks: YearPlanBlock[] = [];
  for (let s = 0; s < 52; s++) {
    const rot = weeks[s];
    const src = sources[s] || 'block';
    const last = blocks[blocks.length - 1];
    if (last && last.rotation === rot && last.source === src) last.weeks++;
    else blocks.push({ rotation: rot, startWeek: s, weeks: 1, source: src });
  }
  for (let s = 0; s < 52; s++) {
    if (weeks[s] !== clinicName) continue;
    const last = clinicBlocks[clinicBlocks.length - 1];
    if (last && last.startWeek + last.weeks === s) last.weeks++;
    else clinicBlocks.push({ startWeek: s, weeks: 1 });
  }
  return { weeks, blocks, clinicWeeks: clinicBlocks, flags, skippedClinicWeeks };
}

export function maxConsecutiveWeeks(weekList: string[], rotation: (name: string) => boolean): number {
  let best = 0, run = 0;
  for (const w of weekList) {
    if (rotation(w)) { run++; best = Math.max(best, run); }
    else run = 0;
  }
  return best;
}

/**
 * Check a built multi-year plan against the hard rules. `counts` is
 * total weeks per rotation across the whole run; `years` is the run
 * length in academic years; `perYear` is per-year week lists (for the
 * consecutive-night-float check). Returns plain-words failures.
 */
export function validatePlanAgainstHardRules(
  counts: Record<string, number>, years: number, perYearWeeks: string[][],
): string[] {
  const failures: string[] = [];
  const scale = years / 3; // cumulative minimums scale with run length
  const sum = (pred: (name: string) => boolean): number =>
    Object.entries(counts).filter(([rot]) => pred(rot)).reduce((s, [, w]) => s + w, 0);
  const total = Object.values(counts).reduce((s, w) => s + w, 0);
  const clinical = total - sum(isVacationRotation);
  if (clinical < Math.ceil(120 * scale)) failures.push(`Clinical experience is ${clinical} weeks — at least ${Math.ceil(120 * scale)} weeks (${(30 * scale).toFixed(0)} months) is required over ${years} year(s).`);
  const outpatient = sum(isClinicRotation);
  if (outpatient < Math.ceil(40 * scale)) failures.push(`Outpatient experience is ${outpatient} weeks — at least ${Math.ceil(40 * scale)} weeks (${(10 * scale).toFixed(0)} months) is required over ${years} year(s).`);
  const inpatient = sum((r) => /ward|inpatient|hospitalist/i.test(r) || isIcuRotation(r) || isNightFloatRotation(r));
  if (inpatient < Math.ceil(40 * scale)) failures.push(`Inpatient and critical care experience is ${inpatient} weeks — at least ${Math.ceil(40 * scale)} weeks (${(10 * scale).toFixed(0)} months) is required over ${years} year(s).`);
  const icu = sum(isIcuRotation);
  if (icu < Math.ceil(8 * scale)) failures.push(`Critical care is ${icu} weeks — at least ${Math.ceil(8 * scale)} weeks (2 months scaled) is required.`);
  if (icu > 24) failures.push(`Critical care is ${icu} weeks — at most 6 months (24 weeks) is allowed.`);
  const nf = sum(isNightFloatRotation);
  if (nf > 16) failures.push(`Night float is ${nf} weeks — at most 4 months (16 weeks) in total.`);
  const elective = sum(isElectiveRotation);
  if (elective < Math.ceil(24 * scale)) failures.push(`Individualized (elective) experience is ${elective} weeks — at least ${Math.ceil(24 * scale)} weeks (6 months scaled) is required over ${years} year(s).`);
  const subspecialty = Object.entries(counts).filter(([rot, w]) => isSubspecialtyRotation(rot) && w > 0).map(([rot]) => rot);
  if (!subspecialty.length) failures.push('No subspecialty rotation has any weeks — foundational experience in each internal medicine subspecialty is required.');
  for (let y = 0; y < perYearWeeks.length; y++) {
    const nfYear = perYearWeeks[y].filter((w) => isNightFloatRotation(w)).length;
    if (nfYear > 8) failures.push(`Year ${y + 1}: night float is ${nfYear} weeks — at most 2 months (8 weeks) in any year.`);
    const maxRun = maxConsecutiveWeeks(perYearWeeks[y], isNightFloatRotation);
    if (maxRun > 4) failures.push(`Year ${y + 1}: night float runs ${maxRun} weeks in a row — at most 1 month (4 weeks) consecutive.`);
  }
  return failures;
}

/** Residents per PGY, counted live from the roster (Deepika,
 * 2026-12-10 — the rules box shows how many residents there are per
 * year, read live, so adding or end-dating a resident moves the count
 * at once; nothing is stored, so it can never go stale). */
export function countResidentsByPgy(
  residents: { jobRoleName?: string | null }[],
): Record<string, number> {
  const counts: Record<string, number> = { 'PGY-1': 0, 'PGY-2': 0, 'PGY-3': 0 };
  for (const r of residents) {
    const pgy = pgyOfJobRole(r.jobRoleName);
    if (pgy && pgy in counts) counts[pgy]++;
  }
  return counts;
}

/**
 * Warnings for rules that need more residents than a year has
 * (Deepika, 2026-12-10 — the rules box must say so BEFORE autofill
 * runs). A clinic group can only grow stale this way: its members are
 * picked from the roster, so a group "covering more residents than
 * exist" means some of its members are no longer active PGY residents
 * (end-dated or moved off a PGY role). Returns plain-words warnings.
 */
export function clinicGroupWarnings(
  groups: ClinicGroup[],
  residents: { id: string | number; jobRoleName?: string | null }[],
): string[] {
  const active = new Set(residents.map((r) => String(r.id)));
  const warnings: string[] = [];
  for (const g of groups) {
    const stale = g.memberIds.filter((id) => !active.has(String(id)));
    if (!stale.length) continue;
    const names = stale.map((id) => {
      const i = g.memberIds.indexOf(id);
      return g.memberNames[i] || 'a resident';
    });
    warnings.push(`Clinic group "${g.name}" covers ${names.join(', ')} — ${names.length === 1 ? 'that resident is' : 'those residents are'} no longer an active resident. Remove ${names.length === 1 ? 'them' : 'them'} from the group before autofill runs, or the group will schedule clinic for ${names.length === 1 ? 'someone who is no longer here' : 'people who are no longer here'}.`);
  }
  return warnings;
}

/** Per-year hard-rule checks for ONE academic year standing alone
 * (Deepika, 2026-12-10 — the schedule is made year by year): night
 * float caps. The cumulative minimums (30 months clinical, 10 months
 * outpatient, ...) are judged on the whole 3-year picture, not one
 * year — a single year can legitimately have 0 elective weeks. */
export function validateYearAgainstHardRules(
  counts: Record<string, number>, weekList: string[],
): string[] {
  const failures: string[] = [];
  const nfYear = weekList.filter((w) => isNightFloatRotation(w)).length;
  if (nfYear > 8) failures.push(`Night float is ${nfYear} weeks this year — at most 2 months (8 weeks) in any year.`);
  const maxRun = maxConsecutiveWeeks(weekList, isNightFloatRotation);
  if (maxRun > 4) failures.push(`Night float runs ${maxRun} weeks in a row this year — at most 1 month (4 weeks) consecutive.`);
  void counts;
  return failures;
}


/** Residents/week for a rotation: her saved number, else a sensible
 * default from totals — ceil(residents × weeks / 52), at least 1
 * (Deepika, 2026-12-28: "ask how many residents per week"). */
export function capacityOf(capacities: Record<string, number> | undefined, pgy: string, rotation: string, residents: number, weeksEach: number): number {
  const saved = Number(capacities?.[`${pgy}|${rotation}`] ?? capacities?.[rotation]);
  if (Number.isInteger(saved) && saved >= 1) return saved;
  return suggestedCapacity(Math.max(1, residents) * Math.max(0, weeksEach));
}

/** Feasible residents/week for total demand: ceil(demand/52), plus
 * one when that would run over 90% full — clinic gaps make a
 * near-full rotation unpackable in whole blocks (Day Ward 204
 * resident-weeks at 4/week = 98% full; default is 5/week). */
export function suggestedCapacity(demand: number): number {
  const base = Math.max(1, Math.ceil(demand / 52));
  return demand > 0.9 * base * 52 ? base + 1 : base;
}

export interface StaggerJob {
  key: string;
  /** Weeks to place per rotation (filler counts, excl. locked/clinic). */
  counts: Record<string, number>;
  clinicPositions: number[];
  locked: Map<number, string>;
  pgy: string;
  /** Optional spec date window per rotation: only these week
   * indexes may hold that rotation (Filling rotations specs). */
  allowed?: Record<string, Set<number>>;
}

/**
 * Staggered cohort assignment (Deepika, 2026-12-28: "You put all
 * residents at once in each rotation"). Places every resident's
 * blocks across the 52 weeks so no week exceeds the rotation's
 * residents/week capacity, clinic/locked weeks stay fixed, blocks
 * stay whole where possible (split around clinic only when needed,
 * flagged). Deterministic greedy with restarts: scarcest rotations
 * first, each chunk to the start with the lowest load. Returns
 * per-job week lists, or the rotation that could not fit.
 */
export function assignStaggered(
  jobs: StaggerJob[],
  capacities: Record<string, number>,
  clinicName: string,
  blockLengths?: Record<string, number>,
): { weeks: Map<string, string[]>; flags: Map<string, string[]> } | { failedRotation: string; suggested: number } {
  const rotations = [...new Set(jobs.flatMap((j) => [
    ...Object.keys(j.counts).filter((r) => j.counts[r] > 0),
    // Locked weeks (saved block drafts) load the same weekly
    // capacity even when this run places none of that rotation.
    ...[...j.locked.values()].filter((r) => r && r !== clinicName),
  ]))];
  // Total demand must fit capacity × 52 (locked weeks of that rotation count too).
  for (const rot of rotations) {
    const demand = jobs.reduce((s, j) => s + (j.counts[rot] || 0)
      + [...j.locked.values()].filter((v) => v === rot).length, 0);
    const cap = capacities[rot] ?? jobs.length;
    if (demand > cap * 52) return { failedRotation: rot, suggested: suggestedCapacity(demand) };
  }
  // Initial placement: each resident's chunks dealt in an order
  // rotated by resident index, filled into free weeks — already
  // staggered. Then local search swaps two weeks inside one
  // resident (counts unchanged) to bring every week inside
  // capacity while keeping blocks whole where possible.
  const capOf = (rot: string): number => capacities[rot] ?? jobs.length;
  for (let attempt = 0; attempt < 12; attempt++) {
    let seed = 987654321 + attempt * 104729;
    const rnd = (): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const slots: (string | null)[][] = jobs.map((j, ji) => {
      const a: (string | null)[] = new Array(52).fill(null);
      for (const [i, rot] of j.locked) if (i >= 0 && i < 52) a[i] = rot;
      for (const pos of j.clinicPositions) if (pos >= 0 && pos < 52 && a[pos] === null) a[pos] = clinicName;
      const ordered = dealChunks(j.counts, blockLengths, j.pgy);
      let cursor = (ji * 3 + attempt * 5) % 52;
      for (const chunk of ordered) {
        let left = chunk.weeks;
        const allowed = j.allowed?.[chunk.rotation];
        while (left > 0) {
          let placed = false;
          for (let step = 0; step < 52; step++) {
            const w = (cursor + step) % 52;
            if (a[w] === null && (!allowed || allowed.has(w))) { a[w] = chunk.rotation; cursor = w + 1; left--; placed = true; break; }
          }
          if (!placed) break;
        }
      }
      return a;
    });
    // Partial years are fine (Filling rotations: ticked rotations +
    // clinic may total under 52; the rest stays empty). But every
    // requested week must have been placed — a spec window too
    // small to hold its weeks is a failed assignment, not a
    // silently short fill.
    const short = jobs.some((j, ji) => Object.entries(j.counts).some(([rot, n]) =>
      slots[ji].filter((v) => v === rot).length < n));
    if (short) continue;
    const load: Record<string, number[]> = {};
    for (const rot of rotations) load[rot] = new Array(52).fill(0);
    slots.forEach((a) => a.forEach((v, w) => { if (v && load[v]) load[v][w]++; }));
    const overPenalty = (rot: string, w: number): number => {
      const over = Math.max(0, load[rot][w] - capOf(rot));
      return over * over * 1000 + load[rot][w] * load[rot][w];
    };
    const transitions = (ji: number, w: number): number => {
      const a = slots[ji]; let t = 0;
      if (w > 0 && a[w] !== a[w - 1]) t++;
      if (w < 51 && a[w] !== a[w + 1]) t++;
      return t;
    };
    const freeWeeks = jobs.map((j) => {
      const fixed = new Set<number>([...j.locked.keys(), ...j.clinicPositions]);
      return Array.from({ length: 52 }, (_, w) => w).filter((w) => !fixed.has(w));
    });
    const totalOver = (): number => rotations.reduce((sum, rot) =>
      sum + load[rot].reduce((t, n) => t + Math.max(0, n - capOf(rot)), 0), 0);
    let over = totalOver();
    const iterations = 240000;
    for (let it = 0; it < iterations && over > 0; it++) {
      const ji = Math.floor(rnd() * jobs.length);
      const free = freeWeeks[ji];
      if (free.length < 2) continue;
      const w1 = free[Math.floor(rnd() * free.length)];
      const w2 = free[Math.floor(rnd() * free.length)];
      if (w1 === w2) continue;
      const r1 = slots[ji][w1], r2 = slots[ji][w2];
      if (r1 === r2) continue;
      if ((r1 && !load[r1]) || (r2 && !load[r2])) continue;
      // Spec windows: a rotation may only move into its own window.
      const allowed = jobs[ji].allowed;
      if (r1 && allowed?.[r1] && !allowed[r1].has(w2)) continue;
      if (r2 && allowed?.[r2] && !allowed[r2].has(w1)) continue;
      const pen = (): number =>
        (r1 ? overPenalty(r1, w1) + overPenalty(r1, w2) : 0) +
        (r2 ? overPenalty(r2, w1) + overPenalty(r2, w2) : 0) +
        60 * (transitions(ji, w1) + transitions(ji, w2));
      const before = pen();
      // apply (empty weeks swap too — partial rotations years)
      slots[ji][w1] = r2; slots[ji][w2] = r1;
      if (r1) { load[r1][w1]--; load[r1][w2]++; }
      if (r2) { load[r2][w2]--; load[r2][w1]++; }
      const after = pen();
      const temp = 8 * (1 - it / iterations) + 0.2;
      if (after <= before || rnd() < Math.exp(-(after - before) / temp)) {
        over = totalOver();
      } else {
        slots[ji][w1] = r1; slots[ji][w2] = r2;
        if (r1) { load[r1][w1]++; load[r1][w2]--; }
        if (r2) { load[r2][w2]++; load[r2][w1]--; }
      }
    }
    if (over > 0) continue;
    // Flags: blocks split around clinic (a rotation run interrupted
    // by clinic then continuing) — short, grouped by caller.
    const flags = new Map<string, string[]>(jobs.map((j, ji) => {
      const a = slots[ji]; const out: string[] = [];
      for (const rot of rotations) {
        const len = blockLengthOf(blockLengths, rot, j.pgy);
        if (len < 4) continue;
        for (let w = 1; w < 51; w++) {
          if (a[w] === clinicName && a[w - 1] === rot && a[w + 1] === rot) {
            out.push(`"${rot}" 4-week block was interrupted by a clinic week — it had to be split around the clinic week.`);
            break;
          }
        }
      }
      return [j.key, out] as [string, string[]];
    }));
    return { weeks: new Map(jobs.map((j, ji) => [j.key, slots[ji].map((v) => v || '')])), flags };
  }
  // Name the scarcest rotation as the one to raise.
  const rot = [...rotations].sort((a, b) =>
    jobs.reduce((t, j) => t + (j.counts[b] || 0), 0) / capOf(b)
    - jobs.reduce((t, j) => t + (j.counts[a] || 0), 0) / capOf(a))[0];
  return { failedRotation: rot, suggested: (capacities[rot] ?? 1) + 1 };
}

/**
 * Flexible cohort solver (Deepika, 2026-12-29: "i need it build
 * schedule with some flexibility with the rules i give").
 *
 * Per-resident weeks may vary inside her min–max range to fit
 * residents/week: weeks move from an over-capacity rotation (never
 * below its minimum) to rotations with room (never above their
 * maximum, their residents/week, or an ACGME hard cap). Minimums
 * are preferred — only the weeks above a minimum move.
 *
 * When the range itself cannot fit (e.g. Day Ward 12/12 for 17
 * residents at 2/week: 204 weeks, 104 slots), Preview asks — she
 * chooses, in Preview only, never auto-changed in her saved rules:
 *   A. raise residents/week to the suggested feasible number;
 *   B. keep residents/week, lower that rotation to
 *      floor(cap × 52 / residents) weeks each, freed weeks (plus
 *      any extra week) go to rotation(s) SHE picks;
 *   C. widen the range (lower the minimum to that same floor,
 *      keep the maximum) so weeks vary inside it, freed weeks go
 *      to rotation(s) she picks.
 * A pick that cannot hold the freed weeks (capacity or ACGME)
 * stays a question with the short math — Fill stays disabled.
 */
export interface FlexJob {
  key: string;
  /** Adjustable weeks per rotation (excl. locked and clinic). */
  counts: Record<string, number>;
  lockedCounts: Record<string, number>;
  mins: Record<string, number>;
  maxes: Record<string, number>;
  /** ACGME hard maximum per rotation for this resident (Infinity = none). */
  hardMax: Record<string, number>;
  /** Extra weeks still needing her choice (clinic weeks differ). */
  pendingExtra: number;
}
export interface FlexFixChoice {
  option: 'raise' | 'lower' | 'widen';
  /** Raise: residents/week to use for this Preview only. */
  capacity?: number;
  /** Lower/widen: rotation(s) she picked to receive freed weeks. */
  receivers?: string[];
}
export interface FlexQuestion {
  rotation: string;
  current: number;
  suggested: number;
  residents: number;
  weeksEach: number;
  demand: number;
  slots: number;
  lowerTo: number;
  widenMin: number;
  widenMax: number;
  freedWeeks: number;
  receivers: { rotation: string; capacity: number; room: number; disabled: boolean; reason?: string }[];
  error?: string;
}
export interface FlexApplied {
  rotation: string;
  option: 'raise' | 'lower' | 'widen';
  capacity?: number;
  lowerTo?: number;
  receivers?: string[];
  freedWeeks?: number;
}

export function flexibleCohort(
  jobs: FlexJob[],
  capacities: Record<string, number>,
  receiverPool: string[],
  choices: Record<string, FlexFixChoice>,
): {
  counts: Map<string, Record<string, number>>;
  pendingExtra: Map<string, number>;
  capacities: Record<string, number>;
  questions: FlexQuestion[];
  applied: FlexApplied[];
  rebalanced: number;
} {
  const counts = new Map(jobs.map((j) => [j.key, { ...j.counts }]));
  const pending = new Map(jobs.map((j) => [j.key, j.pendingExtra]));
  const caps = { ...capacities };
  const applied: FlexApplied[] = [];
  const questions: FlexQuestion[] = [];
  let rebalanced = 0;
  const rotations = [...new Set(jobs.flatMap((j) => Object.keys(j.counts)))];
  const totalOf = (j: FlexJob, rot: string): number =>
    (counts.get(j.key)![rot] || 0) + (j.lockedCounts[rot] || 0);
  const demandOf = (rot: string): number => jobs.reduce((s, j) => s + totalOf(j, rot), 0);
  const capOf = (rot: string): number => caps[rot] ?? jobs.length;
  const hardOf = (j: FlexJob, rot: string): number => j.hardMax[rot] ?? Infinity;

  // 1) Flexibility inside her ranges first: move weeks above a
  // minimum off an over-capacity rotation into room elsewhere.
  for (const rot of rotations) {
    let guard = 0;
    while (demandOf(rot) > capOf(rot) * 52 && guard++ < 10000) {
      // Donor: resident furthest above the minimum, spread evenly.
      const donors = jobs
        .filter((j) => totalOf(j, rot) > (j.mins[rot] ?? 0) && (counts.get(j.key)![rot] || 0) > 0)
        .sort((a, b) => totalOf(b, rot) - totalOf(a, rot) || a.key.localeCompare(b.key));
      if (!donors.length) break;
      let moved = false;
      for (const donor of donors) {
        // Receiver: most room (max, residents/week, ACGME), least filled.
        const receivers = rotations
          .filter((r) => r !== rot && receiverPool.includes(r))
          .map((r) => ({
            r,
            room: Math.min(
              (donor.maxes[r] ?? 52) - totalOf(donor, r),
              capOf(r) * 52 - demandOf(r),
              hardOf(donor, r) - totalOf(donor, r),
            ),
            fill: demandOf(r) / Math.max(1, capOf(r) * 52),
          }))
          .filter((x) => x.room > 0)
          .sort((a, b) => a.fill - b.fill || b.room - a.room || a.r.localeCompare(b.r));
        if (!receivers.length) continue;
        const recv = receivers[0].r;
        counts.get(donor.key)![rot]--;
        counts.get(donor.key)![recv] = (counts.get(donor.key)![recv] || 0) + 1;
        rebalanced++;
        moved = true;
        break;
      }
      if (!moved) break;
    }
  }

  // 2) Range cannot fit: her choice in Preview (A / B / C).
  for (const rot of rotations) {
    const demand = demandOf(rot);
    const cap = capOf(rot);
    if (demand <= cap * 52) continue;
    const n = jobs.length;
    const lowerTo = Math.floor((cap * 52) / n);
    const weeksEach = Math.max(...jobs.map((j) => totalOf(j, rot)), 0);
    const widenMax = Math.max(...jobs.map((j) => j.maxes[rot] ?? weeksEach), weeksEach);
    const freedIfLower = jobs.reduce((s, j) => s + Math.max(0, totalOf(j, rot) - lowerTo), 0)
      + jobs.reduce((s, j) => s + (pending.get(j.key) || 0), 0);
    const receiverOptions = receiverPool
      .filter((r) => r !== rot)
      .map((r) => {
        const capRoom = capOf(r) * 52 - demandOf(r);
        const hardRoom = jobs.reduce((s, j) => s + Math.max(0, Math.min(hardOf(j, r), 52) - totalOf(j, r)), 0);
        const room = Math.max(0, Math.min(capRoom, hardRoom));
        const acgme = acgmePerYearCap(r);
        const reason = room <= 0
          ? (acgme !== null && hardRoom <= 0 ? `ACGME max ${acgme}/year` : 'no room at residents/week')
          : undefined;
        return { rotation: r, capacity: capOf(r), room, disabled: room <= 0, reason };
      });
    const question: FlexQuestion = {
      rotation: rot, current: cap, suggested: suggestedCapacity(demand),
      residents: n, weeksEach, demand, slots: cap * 52,
      lowerTo, widenMin: lowerTo, widenMax, freedWeeks: freedIfLower,
      receivers: receiverOptions,
    };
    const choice = choices[rot]
      || Object.entries(choices).find(([k]) => k.toLowerCase() === rot.toLowerCase())?.[1];
    if (!choice) { questions.push(question); continue; }
    if (choice.option === 'raise') {
      const want = Math.floor(Number(choice.capacity) || question.suggested);
      if (!Number.isInteger(want) || want < Math.ceil(demand / 52) || want > 200) {
        question.error = `${rot} needs at least ${Math.ceil(demand / 52)} residents/week to fit ${demand} weeks.`;
        questions.push(question);
        continue;
      }
      caps[rot] = want;
      applied.push({ rotation: rot, option: 'raise', capacity: want });
      continue;
    }
    // Lower (B) / widen (C): freed weeks go where she picked.
    const picked = [...new Set((choice.receivers || []).map(String))];
    const pickedOpts = picked.map((r) => receiverOptions.find((o) => o.rotation.toLowerCase() === r.toLowerCase()));
    if (!picked.length || pickedOpts.some((o) => !o || o.disabled)) {
      question.error = !picked.length
        ? 'Pick where the freed weeks go.'
        : 'A picked rotation has no room — pick another.';
      questions.push(question);
      continue;
    }
    const receivers = pickedOpts.map((o) => o!.rotation);
    // New donor weeks per resident.
    const donorNew = new Map<string, number>();
    if (choice.option === 'lower') {
      for (const j of jobs) donorNew.set(j.key, Math.min(totalOf(j, rot), lowerTo));
    } else {
      // Widen: use every slot, as evenly as possible inside
      // [lowerTo, max] — weeks vary, nobody is singled out.
      const target = Math.min(demand, cap * 52);
      const base = Math.floor(target / n);
      let remainder = target - base * n;
      const ordered = [...jobs].sort((a, b) => a.key.localeCompare(b.key));
      for (const j of ordered) {
        let v = base + (remainder > 0 ? 1 : 0);
        if (remainder > 0) remainder--;
        v = Math.max(lowerTo, Math.min(j.maxes[rot] ?? v, v));
        donorNew.set(j.key, Math.min(totalOf(j, rot), v));
      }
    }
    if (jobs.some((j) => (j.lockedCounts[rot] || 0) > (donorNew.get(j.key) || 0))) {
      question.error = `${rot} weeks already filled cannot be lowered — raise residents/week instead.`;
      questions.push(question);
      continue;
    }
    const need = jobs.map((j) => ({
      j,
      weeks: Math.max(0, totalOf(j, rot) - (donorNew.get(j.key) || 0)) + (pending.get(j.key) || 0),
    }));
    const needTotal = need.reduce((s, x) => s + x.weeks, 0);
    const roomTotal = pickedOpts.reduce((s, o) => s + o!.room, 0);
    if (roomTotal < needTotal) {
      question.error = `${receivers.join(', ')} can take ${roomTotal} of ${needTotal} freed weeks. Pick more rotations, or raise residents/week.`;
      questions.push(question);
      continue;
    }
    // Allocate: receiver totals in proportion to their room, then
    // per resident round-robin so counts stay even. Capacity and
    // ACGME hard caps bind every single week placed.
    const roomLeft = new Map(receivers.map((r) => [r, receiverOptions.find((o) => o.rotation === r)!.room]));
    const added = new Map<string, Record<string, number>>(jobs.map((j) => [j.key, {}]));
    const needLeft = new Map(need.map((x) => [x.j.key, x.weeks]));
    let guard = 0;
    while ([...needLeft.values()].some((v) => v > 0) && guard++ < 100000) {
      // Resident with most weeks still to place.
      const target = [...need].filter((x) => (needLeft.get(x.j.key) || 0) > 0)
        .sort((a, b) => (needLeft.get(b.j.key) || 0) - (needLeft.get(a.j.key) || 0)
          || a.j.key.localeCompare(b.j.key))[0];
      if (!target) break;
      const j = target.j;
      const options = receivers
        .filter((r) => (roomLeft.get(r) || 0) > 0
          && totalOf(j, r) + (added.get(j.key)![r] || 0) < hardOf(j, r))
        .sort((a, b) => {
          // Least-added for this resident first, then most room.
          const byAdded = (added.get(j.key)![a] || 0) - (added.get(j.key)![b] || 0);
          if (byAdded) return byAdded;
          const roomA = receiverOptions.find((o) => o.rotation === a)!.room;
          const roomB = receiverOptions.find((o) => o.rotation === b)!.room;
          return (roomLeft.get(b)! / Math.max(1, roomB)) - (roomLeft.get(a)! / Math.max(1, roomA))
            || a.localeCompare(b);
        });
      if (!options.length) break;
      const recv = options[0];
      added.get(j.key)![recv] = (added.get(j.key)![recv] || 0) + 1;
      roomLeft.set(recv, roomLeft.get(recv)! - 1);
      needLeft.set(j.key, needLeft.get(j.key)! - 1);
    }
    if ([...needLeft.values()].some((v) => v > 0)) {
      question.error = `The picked rotations cannot hold all ${needTotal} freed weeks inside residents/week and ACGME caps. Pick more rotations.`;
      questions.push(question);
      continue;
    }
    for (const j of jobs) {
      const c = counts.get(j.key)!;
      c[rot] = (donorNew.get(j.key) || 0) - (j.lockedCounts[rot] || 0);
      for (const [r, w] of Object.entries(added.get(j.key)!)) c[r] = (c[r] || 0) + w;
      pending.set(j.key, 0);
    }
    applied.push({
      rotation: rot, option: choice.option, lowerTo,
      receivers, freedWeeks: needTotal,
    });
  }
  return { counts, pendingExtra: pending, capacities: caps, questions, applied, rebalanced };
}

/** Load a company's saved rules (shared by the rules box, autofill, and the AI planner). */
export async function loadProgramRules(companyId: string): Promise<SavedRules> {
  const { rows } = await query(
    `SELECT plain_rules AS "plainRules", weeks_json AS weeks, block_lengths_json AS "blockLengths",
            selected_rotations_json AS "selectedRotations", capacities_json AS capacities,
            overrides_json AS overrides, updated_at AS "updatedAt"
     FROM program_rules WHERE company_id = $1`,
    [companyId],
  );
  if (!rows.length) return { plainRules: '', weeks: {}, blockLengths: {}, capacities: {}, selectedRotations: [], overrides: [] };
  const row = rows[0];
  return {
    plainRules: String(row.plainRules || ''),
    weeks: (row.weeks || {}) as WeeksTable,
    blockLengths: (row.blockLengths || {}) as Record<string, number>,
    capacities: (row.capacities || {}) as Record<string, number>,
    selectedRotations: Array.isArray(row.selectedRotations) ? (row.selectedRotations as string[]) : [],
    overrides: Array.isArray(row.overrides) ? (row.overrides as RuleOverride[]) : [],
    updatedAt: row.updatedAt ? String(row.updatedAt) : null,
  };
}

/** Load a company's clinic groups with their members (shared by the rules box, autofill, and the AI planner). */
export async function loadClinicGroups(companyId: string): Promise<ClinicGroup[]> {
  const { rows } = await query(
    `SELECT g.id, g.name, g.cadence_weeks AS "cadenceWeeks",
            g.start_date::text AS "startDate", g.end_date::text AS "endDate", g.days_json AS days,
            m.user_id AS "userId",
            TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')) AS "memberName"
     FROM clinic_groups g
     LEFT JOIN clinic_group_members m ON m.group_id = g.id
     LEFT JOIN users u ON u.id = m.user_id
     WHERE g.company_id = $1
     ORDER BY g.name, "memberName"`,
    [companyId],
  );
  const byId = new Map<string, ClinicGroup>();
  for (const r of rows) {
    let g = byId.get(String(r.id));
    if (!g) {
      g = {
        id: String(r.id), name: String(r.name), memberIds: [], memberNames: [],
        cadenceWeeks: r.cadenceWeeks == null ? null : Number(r.cadenceWeeks),
        startDate: r.startDate ? String(r.startDate).slice(0, 10) : null,
        endDate: r.endDate ? String(r.endDate).slice(0, 10) : null,
        days: Array.isArray(r.days) ? (r.days as number[]) : null,
      };
      byId.set(String(r.id), g);
    }
    if (r.userId) { g.memberIds.push(String(r.userId)); g.memberNames.push(String(r.memberName || '')); }
  }
  return [...byId.values()];
}

/** Validate a clinic cadence: every Nth week, N an integer from 2 to 52 (null = no fixed cadence). */
export function validateCadence(cadenceWeeks: number | null | undefined): string | null {
  if (cadenceWeeks === null || cadenceWeeks === undefined) return null;
  if (!Number.isInteger(cadenceWeeks) || cadenceWeeks < 2 || cadenceWeeks > 52) {
    return 'Clinic cadence must be a whole number of weeks from 2 to 52 (e.g. 5 = every 5th week) — or blank for no fixed cadence.';
  }
  return null;
}

/**
 * 0-indexed week positions of clinic in one 52-week academic year
 * (Deepika, 2026-12-26 — "fill all of them no drop offs"): the cadence
 * is anchored on the group's own start date — the start week is a
 * clinic week, then every Nth week after it — and EVERY cadence week
 * falling inside the year is placed. 52 weeks at every-5th-week is 10
 * rounds plus 2 leftover weeks, so a group whose cadence lands 11
 * times in the year gets 11 clinic weeks and groups starting a week
 * apart are staggered, never identical. No floor(52/N) cap.
 * With no group start date there is nothing to anchor on, so the old
 * year-relative positions (weeks N, 2N, ...) are used.
 */
export function cadenceWeekPositions(
  cadenceWeeks: number,
  groupStartDate?: string | null,
  yearStart?: Date,
): number[] {
  const out: number[] = [];
  if (!groupStartDate || !yearStart) {
    for (let w = cadenceWeeks; w <= 52; w += cadenceWeeks) out.push(w - 1);
    return out;
  }
  const anchor = mondayOf(groupStartDate);
  const weekMs = 7 * 24 * 60 * 60 * 1000;
  const firstK = Math.max(0, Math.ceil((yearStart.getTime() - anchor.getTime()) / (cadenceWeeks * weekMs)));
  for (let k = firstK; ; k++) {
    const pos = Math.round((anchor.getTime() + k * cadenceWeeks * weekMs - yearStart.getTime()) / weekMs);
    if (pos >= 52) break;
    if (pos >= 0) out.push(pos);
  }
  return out;
}

/**
 * Most clinic weeks this group can have in one 52-week year, for the
 * min/max range check when no specific year is being built: cadence
 * weeks in the first 52 weeks from the group's start, capped by the
 * group's end date (a one-week group counts 1). The real count in a
 * built year comes from cadenceWeekPositions.
 */
export function cadenceMaxClinicCount(
  group: { cadenceWeeks: number | null; startDate?: string | null; endDate?: string | null },
): number {
  if (group.cadenceWeeks == null) return 0;
  if (!group.startDate) return Math.ceil(52 / group.cadenceWeeks);
  const anchor = mondayOf(group.startDate);
  let count = 0;
  for (let k = 0; k * group.cadenceWeeks < 52; k++) {
    const monday = addDays(anchor, k * group.cadenceWeeks * 7);
    if (group.endDate && isoDate(monday) > group.endDate) break;
    count++;
  }
  return count;
}

/**
 * Create a clinic group with all its members in ONE action (Deepika,
 * 2026-12-10 — a whole group is added in one go, never one resident
 * at a time). Throws a plain-words error when the name is taken, a
 * member is not a PGY resident of this company, or fewer than 2
 * members are given. Used by the rules-box endpoint AND the Task/Email
 * AI executor — one owner, one rule.
 */
/** Validate a clinic group's dates and days of the week (Deepika,
 * 2026-12-10): dates must be real dates with the end on or after
 * the start; days must be 0-6 (0 = Sunday). Returns a plain-words
 * error or null. */
export function validateGroupDatesDays(opts?: { startDate?: string | null; endDate?: string | null; days?: number[] | null }): string | null {
  if (!opts) return null;
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (opts.startDate && !dateRe.test(opts.startDate)) return 'The clinic group start date must be a date like 2026-07-01.';
  if (opts.endDate && !dateRe.test(opts.endDate)) return 'The clinic group end date must be a date like 2027-06-30.';
  if (opts.startDate && opts.endDate && opts.endDate < opts.startDate) return 'The clinic group end date is before its start date.';
  if (opts.days && (!Array.isArray(opts.days) || opts.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6))) {
    return 'Clinic group days must be days of the week (Sunday to Saturday).';
  }
  return null;
}

export async function createClinicGroup(
  companyId: string, name: string, memberIds: string[], createdBy: string | null,
  cadenceWeeks: number | null = null,
  opts?: { startDate?: string | null; endDate?: string | null; days?: number[] | null },
): Promise<ClinicGroup> {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('A clinic group needs a name.');
  const cadenceError = validateCadence(cadenceWeeks);
  if (cadenceError) throw new Error(cadenceError);
  const datesDaysError = validateGroupDatesDays(opts);
  if (datesDaysError) throw new Error(datesDaysError);
  const uniqueIds = [...new Set(memberIds.map(String))].filter(Boolean);
  if (uniqueIds.length < 2) throw new Error('A clinic group needs at least 2 residents — pick several residents at once and save them as a group.');
  const { rows: existing } = await query(
    'SELECT id FROM clinic_groups WHERE company_id = $1 AND lower(name) = lower($2)',
    [companyId, cleanName],
  );
  if (existing.length) throw new Error(`There is already a clinic group called "${cleanName}" — pick a different name.`);
  const { rows: residents } = await query(
    `SELECT u.id, TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')) AS name,
            COALESCE(jr.name, u.job_role) AS "jobRoleName"
     FROM users u LEFT JOIN job_roles jr ON jr.id = u.job_role_id
     WHERE u.company_id = $1 AND u.id = ANY($2::uuid[]) AND u.is_active = true AND u.role = 'employee'`,
    [companyId, uniqueIds],
  );
  const byId = new Map(residents.map((r: any) => [String(r.id), r]));
  for (const id of uniqueIds) {
    const r = byId.get(id);
    if (!r) throw new Error('One of the picked residents is not a team member of this company.');
    if (!pgyOfJobRole(r.jobRoleName)) throw new Error(`${String(r.name)} is not a PGY resident — clinic groups are for residents.`);
  }
  const { rows: gRows } = await query(
    'INSERT INTO clinic_groups (company_id, name, created_by, cadence_weeks, start_date, end_date, days_json) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
    [companyId, cleanName, createdBy, cadenceWeeks ?? null, opts?.startDate || null, opts?.endDate || null, opts?.days && opts.days.length ? JSON.stringify(opts.days) : null],
  );
  const groupId = String(gRows[0].id);
  for (const id of uniqueIds) {
    await query('INSERT INTO clinic_group_members (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [groupId, id]);
  }
  const memberNames = uniqueIds.map((id) => String(byId.get(id).name));
  return {
    id: groupId, name: cleanName, memberIds: uniqueIds, memberNames, cadenceWeeks: cadenceWeeks ?? null,
    startDate: opts?.startDate || null, endDate: opts?.endDate || null,
    days: opts?.days && opts.days.length ? opts.days : null,
  };
}

/**
 * Replace a clinic group's members in ONE save (Deepika, 2026-12-10
 * — the group editor ticks exactly who belongs in the group; ticking
 * adds them, unticking removes them, one save). Same validation as
 * creation: at least 2 members, all active PGY residents of this
 * company. The group name never changes here. Returns the group.
 */
export async function updateClinicGroupMembers(
  companyId: string, groupId: string, memberIds: string[] | null,
  cadenceWeeks?: number | null,
  opts?: { startDate?: string | null; endDate?: string | null; days?: number[] | null },
): Promise<ClinicGroup> {
  const { rows: gRows } = await query(
    'SELECT id, name, cadence_weeks AS "cadenceWeeks", start_date::text AS "startDate", end_date::text AS "endDate", days_json AS days FROM clinic_groups WHERE company_id = $1 AND id = $2',
    [companyId, groupId],
  );
  if (!gRows.length) throw new Error('That clinic group was not found.');
  if (cadenceWeeks !== undefined) {
    const cadenceError = validateCadence(cadenceWeeks);
    if (cadenceError) throw new Error(cadenceError);
  }
  const datesDaysError = validateGroupDatesDays(opts);
  if (datesDaysError) throw new Error(datesDaysError);
  // No member list given (e.g. only the cadence, dates or days are
  // being changed): keep the members the group already has.
  let uniqueIds: string[];
  if (memberIds == null) {
    const { rows: kept } = await query(
      'SELECT user_id FROM clinic_group_members WHERE group_id = $1',
      [groupId],
    );
    uniqueIds = kept.map((r: any) => String(r.user_id));
  } else {
    uniqueIds = [...new Set(memberIds.map(String))].filter(Boolean);
  }
  if (uniqueIds.length < 2) throw new Error('A clinic group needs at least 2 residents — tick at least 2 residents to save.');
  const { rows: residents } = await query(
    `SELECT u.id, TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')) AS name,
            COALESCE(jr.name, u.job_role) AS "jobRoleName"
     FROM users u LEFT JOIN job_roles jr ON jr.id = u.job_role_id
     WHERE u.company_id = $1 AND u.id = ANY($2::uuid[]) AND u.is_active = true AND u.role = 'employee'`,
    [companyId, uniqueIds],
  );
  const byId = new Map(residents.map((r: any) => [String(r.id), r]));
  for (const id of uniqueIds) {
    const r = byId.get(id);
    if (!r) throw new Error('One of the picked residents is not a team member of this company.');
    if (!pgyOfJobRole(r.jobRoleName)) throw new Error(`${String(r.name)} is not a PGY resident — clinic groups are for residents.`);
  }
  await query('DELETE FROM clinic_group_members WHERE group_id = $1', [groupId]);
  for (const id of uniqueIds) {
    await query('INSERT INTO clinic_group_members (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [groupId, id]);
  }
  let cadence: number | null = gRows[0].cadenceWeeks == null ? null : Number(gRows[0].cadenceWeeks);
  if (cadenceWeeks !== undefined) {
    await query('UPDATE clinic_groups SET cadence_weeks = $1 WHERE id = $2', [cadenceWeeks ?? null, groupId]);
    cadence = cadenceWeeks ?? null;
  }
  let startDate: string | null = gRows[0].startDate ? String(gRows[0].startDate).slice(0, 10) : null;
  let endDate: string | null = gRows[0].endDate ? String(gRows[0].endDate).slice(0, 10) : null;
  let days: number[] | null = Array.isArray(gRows[0].days) ? (gRows[0].days as number[]) : null;
  if (opts && (opts.startDate !== undefined || opts.endDate !== undefined || opts.days !== undefined)) {
    if (opts.startDate !== undefined) startDate = opts.startDate || null;
    if (opts.endDate !== undefined) endDate = opts.endDate || null;
    if (opts.days !== undefined) days = opts.days && opts.days.length ? opts.days : null;
    await query(
      'UPDATE clinic_groups SET start_date = $1, end_date = $2, days_json = $3 WHERE id = $4',
      [startDate, endDate, days ? JSON.stringify(days) : null, groupId],
    );
  }
  const memberNames = uniqueIds.map((id) => String(byId.get(id).name));
  return { id: groupId, name: String(gRows[0].name), memberIds: uniqueIds, memberNames, cadenceWeeks: cadence, startDate, endDate, days };
}

/** The clinic group a resident belongs to, if any. */
export function clinicGroupForResident(groups: ClinicGroup[], residentId: string): ClinicGroup | null {
  return groups.find((g) => g.memberIds.includes(String(residentId))) || null;
}

/** Clinic dates and days for a group (Deepika, 2026-12-10): for each
 * group, give the rotation like dates (from-to) and which days of the
 * week the group does that rotation (e.g. Mon, Wed, Fri). Autofill
 * only places the group's rotation on the selected days inside the
 * selected dates, and never outside them. Days are 0-6 (0 = Sunday);
 * null means every day of the week. */
export function clinicGroupDatesDays(group: ClinicGroup): { startDate: string | null; endDate: string | null; days: number[] | null } {
  return {
    startDate: group.startDate || null,
    endDate: group.endDate || null,
    days: Array.isArray(group.days) && group.days.length ? group.days : null,
  };
}

/** Check whether a calendar date falls inside a clinic group's
 * dates and on one of its selected days of the week. */
export function dateInClinicGroup(group: ClinicGroup, dateStr: string): boolean {
  const { startDate, endDate, days } = clinicGroupDatesDays(group);
  if (startDate && dateStr < startDate) return false;
  if (endDate && dateStr > endDate) return false;
  if (days && days.length) {
    const d = new Date(dateStr + 'T12:00:00Z');
    if (Number.isNaN(d.getTime())) return false;
    if (!days.includes(d.getUTCDay())) return false;
  }
  return true;
}

export interface FillChoice {
  rotation: string;
  min: number;
  max: number;
  final: number;
  added: number;
  reason: string;
}

/** A fill that could not be completed (Deepika, 2026-12-10 —
 * the end notification names what was NOT possible, in plain
 * words). `unmet` lists the minimums that could not be met,
 * `emptyWeeks` the weeks left empty, `overMax` the rotations
 * whose locked weeks already exceed their maximum. */
export interface FillFailure {
  message: string;
  unmet?: string[];
  emptyWeeks?: number;
  overMax?: { rotation: string; locked: number; max: number }[];
}

export function fillFailure(message: string, extra?: Partial<FillFailure>): Error & FillFailure {
  const e = new Error(message) as Error & FillFailure;
  e.message = message;
  if (extra?.unmet) e.unmet = extra.unmet;
  if (extra?.emptyWeeks !== undefined) e.emptyWeeks = extra.emptyWeeks;
  if (extra?.overMax) e.overMax = extra.overMax;
  return e;
}

/**
 * The AI's fill (Deepika, 2026-12-10 — min/max, never totals): start
 * from every rotation's minimum, then fill the remaining weeks to 52
 * on the AI's own decisions — which rotations get the extra weeks,
 * in what order — as long as every min–max range and every ACGME
 * rule holds. It never breaks a rule to make a nicer-looking
 * schedule. Fill order: (1) the ACGME cumulative minimums, each
 * year's fair share of what is still missing across the resident's
 * whole run (this year + saved drafts + future years' minimums);
 * (2) the rest balanced across the selected rotations, in each
 * rotation's own block length, round-robin, up to each rotation's
 * max. Vacation only ever gets its minimum unless nothing else has
 * room. Night float is capped at 8 weeks this year and at the
 * 4-month run total; critical care at the 6-month run total.
 * Weeks already filled by Filling rotations are LOCKED
 * (`lockedCounts`/`lockedTotal`): they count toward the minimums
 * and maximums, they are never overwritten, and the filler only
 * fills the weeks still empty. A rotation's minimum is rounded up
 * to a whole number of its blocks (a 2-week minimum in 4-week
 * blocks starts at 4). `clinicFixed` pins the clinic count —
 * clinic weeks come only from a clinic group's cadence, never
 * from a min/max range. Returns the final counts (filler weeks
 * only — locked weeks are added by the caller), the clinic count,
 * the choices made (per rotation: minimum, final, added weeks,
 * why) and plain-words flags (a rotation whose weeks do not
 * divide evenly into its block length). Throws a structured
 * fillFailure when the year cannot be filled inside the ranges —
 * the caller turns it into the end notification.
 */
export function fillYearRanges(args: {
  mins: Record<string, number>;
  maxes: Record<string, number>;
  clinicMin: number;
  clinicMax: number;
  clinicFixed?: number;
  academicYear: number;
  savedOther: Record<string, number>;
  futureMins: Record<string, number>;
  /** Sum of clinic minimums across the resident's future academic years. */
  futureClinicMin: number;
  /** Weeks already filled by Filling rotations, per rotation
   * (Deepika, 2026-12-10 — locked: blocks never overwrite them). */
  lockedCounts?: Record<string, number>;
  /** Total locked week-slots this year (all rotations together). */
  lockedTotal?: number;
  /** Block length per rotation (1, 2 or 4 weeks per block). */
  blockLengths?: Record<string, number>;
  /** PGY whose year table this is — block lengths are per year. */
  pgy?: string;
  /** Her Preview choice for extra weeks, keyed by extra-week count
   * (Deepika, 2026-12-28: Preview asks, she chooses — never auto). */
  extraChoices?: Record<string, string>;
}): { counts: Record<string, number>; clinicCount: number; fill: FillChoice[]; flags: string[]; overflow: { rotation: string; extra: number; max: number; clinicCount: number }[];
  pendingExtra?: { weeks: number; clinicCount: number; options: { rotation: string; disabled: boolean; reason?: string }[] } } {
  const { mins, maxes, academicYear, savedOther, futureMins } = args;
  const clinicName = 'Clinic';
  const blockLengths = args.blockLengths || {};
  const lockedCounts = args.lockedCounts || {};
  const lockedTotal = Math.max(0, Math.floor(args.lockedTotal ?? Object.values(lockedCounts).reduce((s, w) => s + (Number(w) || 0), 0)));
  const flags: string[] = [];
  // A rotation already filled past its maximum can never be fixed
  // by the filler — say so before anything is written.
  const overMax: { rotation: string; locked: number; max: number }[] = [];
  for (const [rot, locked] of Object.entries(lockedCounts)) {
    const mx = maxes[rot] ?? 52;
    if ((Number(locked) || 0) > mx) overMax.push({ rotation: rot, locked: Number(locked) || 0, max: mx });
  }
  if (overMax.length) {
    throw fillFailure(
      overMax.map((o) => `"${o.rotation}" already has ${o.locked} filled weeks — above its maximum of ${o.max}. Lower the maximum or clear those filled weeks.`).join(' '),
      { overMax },
    );
  }
  // Exact minimums (Deepika, 2026-12-28): 7 weeks of Critical Care
  // at max 7 must fill, even in 4-week blocks — as 4+3 (one
  // shorter remainder, never above the maximum). Rounding the
  // minimum up to whole blocks (7 -> 8) made her exact Year 1
  // table unfillable for every resident.
  const effMins: Record<string, number> = {};
  const effMaxes: Record<string, number> = {};
  for (const rot of Object.keys(mins)) {
    const mn = Math.max(0, Math.floor(Number(mins[rot]) || 0));
    const mx = Math.max(0, Math.floor(Number(maxes[rot]) ?? 52));
    if (mn > mx) {
      throw fillFailure(
        `"${rot}" minimum ${mn} weeks is above its maximum of ${mx} weeks — raise the maximum or lower the minimum.`,
        { unmet: [`"${rot}" minimum ${mn} weeks (maximum ${mx} weeks)`] },
      );
    }
    effMins[rot] = mn;
    effMaxes[rot] = mx;
  }
  // Locked weeks count toward the minimums: the filler only adds
  // what is still missing.
  const counts: Record<string, number> = {};
  for (const rot of Object.keys(mins)) {
    counts[rot] = Math.max(0, effMins[rot] - (Number(lockedCounts[rot]) || 0));
  }
  let clinicCount = args.clinicFixed !== undefined
    ? args.clinicFixed
    : args.clinicMin;
  // The minimums (plus the clinic weeks) must fit in the weeks
  // still free after the locked weeks — otherwise no fill can ever
  // meet them, and the filler must say so instead of writing a
  // year that is longer than 52 weeks. The shortfall is charged
  // against the largest minimums first, so the notice names which
  // minimums could not be met and how many weeks were possible.
  {
    const freeWeeks = 52 - lockedTotal;
    const minTotal = Object.values(counts).reduce((s, w) => s + w, 0) + clinicCount;
    if (minTotal > freeWeeks) {
      const unmet: string[] = [];
      let shortfall = minTotal - freeWeeks;
      const byMin = Object.entries(counts).sort(([, a], [, b]) => b - a);
      for (const [rot, n] of byMin) {
        if (shortfall <= 0) break;
        if (n <= 0) continue;
        const possible = Math.max(0, n - shortfall);
        unmet.push(`"${rot}" minimum ${mins[rot] ?? n} weeks could not be met — only ${possible} weeks are free in the year after the locked weeks.`);
        shortfall -= (n - possible);
      }
      if (shortfall > 0 && clinicCount > 0) {
        unmet.push(`Clinic is ${clinicCount} weeks, and only ${freeWeeks} weeks are free in the year after the locked weeks — the minimums and the clinic weeks together do not fit.`);
      }
      throw fillFailure(
        `Minimums add up to ${minTotal} weeks but only ${freeWeeks} weeks are free in the year after the locked weeks. ${unmet.join(' ')}`,
        { unmet },
      );
    }
  }
  const reasons: Record<string, string> = {};
  for (const rot of Object.keys(counts)) reasons[rot] = 'minimum';
  reasons[clinicName] = 'minimum';
  const sum = (pred: (name: string) => boolean, table: Record<string, number>): number =>
    Object.entries(table).filter(([rot]) => pred(rot)).reduce((s, [, w]) => s + w, 0);
  const used = (): number => Object.values(counts).reduce((s, w) => s + w, 0) + clinicCount;
  const remaining = (): number => 52 - lockedTotal - used();
  const icuOther = sum(isIcuRotation, savedOther);
  const nfOther = sum(isNightFloatRotation, savedOther);
  const icuHeadroom = 24 - icuOther;
  const nfHeadroom = 16 - nfOther;
  const yearsRemaining = 4 - academicYear;
  // This year's fair share of each ACGME cumulative minimum that is
  // still missing across the resident's whole run.
  const needShare = (category: (name: string) => boolean, acgmeMin: number, table: 'counts' | 'clinic'): number => {
    // Weeks of this category already saved in other years (drafts
    // for years outside this run, plus years built earlier in this
    // run) count toward the minimum — clinic included. Ignoring
    // saved clinic weeks made the filler ask for the full 40
    // outpatient weeks again in year 2 (20) and year 3 (40),
    // starving elective and getting year 3 dropped.
    const haveOther = sum(category, savedOther);
    const runMin = table === 'clinic'
      ? args.futureClinicMin + args.clinicMin
      : sum(category, futureMins) + sum(category, effMins);
    const need = Math.max(0, acgmeMin - haveOther - runMin);
    return Math.ceil(need / yearsRemaining);
  };
  const headroom = (rot: string): number => (effMaxes[rot] ?? 52) - (counts[rot] ?? 0) - (Number(lockedCounts[rot]) || 0);
  const capFor = (rot: string): number => {
    let cap = headroom(rot);
    if (isIcuRotation(rot)) cap = Math.min(cap, icuHeadroom - sum(isIcuRotation, counts) - sum(isIcuRotation, lockedCounts));
    if (isNightFloatRotation(rot)) {
      cap = Math.min(cap, 8 - sum(isNightFloatRotation, counts) - sum(isNightFloatRotation, lockedCounts), nfHeadroom - sum(isNightFloatRotation, counts) - sum(isNightFloatRotation, lockedCounts));
    }
    // ACGME/ABIM maximums are HARD caps per resident (Deepika,
    // 2026-12-28: "resident cannot go beyond ACGME max"), never
    // warning-only: vacation and other electives at most 12 weeks
    // (3 months) across the 3 years.
    if (isVacationRotation(rot)) cap = Math.min(cap, 12 - sum(isVacationRotation, savedOther) - sum(isVacationRotation, counts) - sum(isVacationRotation, lockedCounts));
    if (isElectiveRotation(rot)) cap = Math.min(cap, 12 - sum(isElectiveRotation, savedOther) - sum(isElectiveRotation, counts) - sum(isElectiveRotation, lockedCounts));
    return Math.max(0, cap);
  };
  // Add weeks to `rot` (up to `want`), in the rotation's own block
  // length, recording why.
  const addTo = (rot: string, want: number, reason: string): number => {
    let added = 0;
    const len = blockLengthOf(blockLengths, rot, args.pgy);
    while (added < want && remaining() > 0) {
      const cap = capFor(rot);
      if (cap <= 0) break;
      const take = Math.min(len, want - added, remaining(), cap);
      if (take <= 0) break;
      counts[rot] = (counts[rot] ?? 0) + take;
      added += take;
      if (added > 0 && reasons[rot] === 'minimum') reasons[rot] = reason;
    }
    return added;
  };
  const addClinic = (want: number, reason: string): number => {
    if (args.clinicFixed !== undefined) return 0;
    let added = 0;
    while (added < want && remaining() > 0) {
      const cap = args.clinicMax - clinicCount;
      if (cap <= 0) break;
      const take = Math.min(2, want - added, remaining(), cap);
      if (take <= 0) break;
      clinicCount += take;
      added += take;
      if (added > 0 && reasons[clinicName] === 'minimum') reasons[clinicName] = reason;
    }
    return added;
  };
  // (1) ACGME cumulative minimums, this year's share.
  const rank = (r: string): number => {
    if (/ward|inpatient|hospitalist/i.test(r)) return 0;
    if (isIcuRotation(r)) return 1;
    if (isNightFloatRotation(r)) return 2;
    if (isElectiveRotation(r)) return 90;
    if (isVacationRotation(r)) return 91;
    return 10;
  };
  const byRank = (rots: string[]): string[] =>
    [...rots].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  // Critical care first (scarcest, capped at 6 months total).
  {
    const want = needShare(isIcuRotation, 8, 'counts');
    let left = want;
    for (const rot of byRank(Object.keys(counts).filter(isIcuRotation))) {
      if (left <= 0) break;
      left -= addTo(rot, left, 'critical care minimum');
    }
  }
  // Inpatient + critical care: wards first, then ICU, then night float.
  {
    const want = needShare((r) => /ward|inpatient|hospitalist/i.test(r) || isIcuRotation(r) || isNightFloatRotation(r), 40, 'counts');
    let left = want;
    for (const rot of byRank(Object.keys(counts).filter((r) => /ward|inpatient|hospitalist/i.test(r) || isIcuRotation(r) || isNightFloatRotation(r)))) {
      if (left <= 0) break;
      left -= addTo(rot, left, 'inpatient minimum');
    }
  }
  // Outpatient: clinic.
  {
    const want = needShare(isClinicRotation, 40, 'clinic');
    if (want > 0) addClinic(want, 'outpatient minimum');
  }
  // Individualized (elective) experience — BEFORE the clinical
  // phase: the clinical share is large enough to eat every free
  // week (wards first), which used to leave elective with 0 weeks
  // even though 6 months of individualized experience is its own
  // ACGME minimum. Every cumulative minimum gets its fair share
  // before the generic clinical fill.
  {
    const want = needShare(isElectiveRotation, 24, 'counts');
    let left = want;
    for (const rot of byRank(Object.keys(counts).filter(isElectiveRotation))) {
      if (left <= 0) break;
      left -= addTo(rot, left, 'individualized minimum');
    }
  }
  // Clinical: every non-vacation rotation, wards first.
  {
    const want = needShare((r) => !isVacationRotation(r), 120, 'counts');
    let left = want;
    const cands = byRank(Object.keys(counts).filter((r) => !isVacationRotation(r)));
    for (const rot of cands) {
      if (left <= 0) break;
      left -= addTo(rot, left, 'clinical minimum');
    }
    if (left > 0) left -= addClinic(left, 'clinical minimum');
  }
  // (2) Balance the rest across the selected rotations, in each
  // rotation's own block length, round-robin, up to each rotation's
  // max. Vacation is last resort.
  {
    const cands = byRank(Object.keys(counts).filter((r) => !isVacationRotation(r)));
    let progress = true;
    while (remaining() > 0 && progress) {
      progress = false;
      for (const rot of cands) {
        if (remaining() <= 0) break;
        if (addTo(rot, blockLengthOf(blockLengths, rot, args.pgy), 'balance') > 0) progress = true;
      }
      if (!progress && args.clinicFixed === undefined && remaining() > 0) {
        if (addClinic(2, 'balance') > 0) progress = true;
      }
    }
    if (remaining() > 0) {
      for (const rot of byRank(Object.keys(counts).filter(isVacationRotation))) {
        if (remaining() <= 0) break;
        addTo(rot, remaining(), 'only weeks left');
      }
    }
  }
  // (3) Extra weeks are HER choice in Preview (Deepika,
  // 2026-12-28: "preview asks and give option to fix it", "I would
  // like to choose it" — not auto Day Ward). Clinic weeks differ
  // per resident (groups land 10 or 11), so an exact table
  // totalling 41 leaves 1 week over for clinic-10 residents.
  // Without her choice, return pendingExtra: the question +
  // options (ACGME caps disable an option, with the reason).
  // With her choice, all extra weeks go to that one rotation,
  // exceeding the program maximum only as needed; ACGME hard
  // caps still bind (NF 8/yr + 16 total, CC 24 total,
  // vacation/elective 12 total).
  const overflow: { rotation: string; extra: number; max: number; clinicCount: number }[] = [];
  let pendingExtra: { weeks: number; clinicCount: number; options: { rotation: string; disabled: boolean; reason?: string }[] } | undefined;
  if (remaining() > 0) {
    const weeks = remaining();
    const acgmeRoom = (rot: string): number => {
      let room = weeks;
      if (isIcuRotation(rot)) room = Math.min(room, icuHeadroom - sum(isIcuRotation, counts) - sum(isIcuRotation, lockedCounts));
      if (isNightFloatRotation(rot)) room = Math.min(room, 8 - sum(isNightFloatRotation, counts) - sum(isNightFloatRotation, lockedCounts), nfHeadroom - sum(isNightFloatRotation, counts) - sum(isNightFloatRotation, lockedCounts));
      if (isVacationRotation(rot)) room = Math.min(room, 12 - sum(isVacationRotation, savedOther) - sum(isVacationRotation, counts) - sum(isVacationRotation, lockedCounts));
      if (isElectiveRotation(rot)) room = Math.min(room, 12 - sum(isElectiveRotation, savedOther) - sum(isElectiveRotation, counts) - sum(isElectiveRotation, lockedCounts));
      return Math.max(0, room);
    };
    const capReason = (rot: string): string | undefined => {
      if (isNightFloatRotation(rot)) return 'ACGME max 8/year, 16 total';
      if (isIcuRotation(rot)) return 'ACGME max 24 total';
      if (isVacationRotation(rot) || isElectiveRotation(rot)) return 'ACGME max 12 total';
      return undefined;
    };
    const options = Object.keys(counts).map((rot) => {
      const room = acgmeRoom(rot);
      return room >= weeks
        ? { rotation: rot, disabled: false }
        : { rotation: rot, disabled: true, reason: capReason(rot) || 'no room' };
    });
    const chosen = args.extraChoices?.[String(weeks)];
    const chosenOpt = chosen ? options.find((o) => o.rotation.toLowerCase() === chosen.toLowerCase()) : undefined;
    if (chosenOpt && !chosenOpt.disabled) {
      counts[chosenOpt.rotation] = (counts[chosenOpt.rotation] ?? 0) + weeks;
      reasons[chosenOpt.rotation] = 'extra — you chose it in Preview';
      overflow.push({ rotation: chosenOpt.rotation, extra: weeks, max: effMaxes[chosenOpt.rotation] ?? 52, clinicCount });
    } else {
      pendingExtra = { weeks, clinicCount, options };
    }
  }
  // The year must end at exactly 52 weeks: every minimum met,
  // nothing left empty. Program maximums may be exceeded only by
  // the overflow above (noticed, grouped); ACGME caps never. When
  // it still cannot be filled, say exactly what could not be done.
  // Extra = weeks above the program maximum (overflow may first
  // top a rotation up to its maximum when an ACGME cap held it back).
  for (let i = overflow.length - 1; i >= 0; i--) {
    const o = overflow[i];
    o.extra = (counts[o.rotation] ?? 0) + (Number(lockedCounts[o.rotation]) || 0) - o.max;
    if (o.extra <= 0) overflow.splice(i, 1);
  }
  const overflowRots = new Set(overflow.map((o) => o.rotation));
  const unmet: string[] = [];
  for (const [rot, n] of Object.entries(counts)) {
    const total = n + (Number(lockedCounts[rot]) || 0);
    const mn = mins[rot] ?? 0, mx = maxes[rot] ?? 52;
    if (total < mn) unmet.push(`"${rot}" minimum ${mn} weeks could not be met — only ${total} weeks were possible.`);
    if (total > mx && !overflowRots.has(rot)) unmet.push(`"${rot}" is ${total} weeks — above its maximum of ${mx} weeks.`);
  }
  if (clinicCount < args.clinicMin || clinicCount > args.clinicMax) {
    unmet.push(`Clinic is ${clinicCount} weeks — outside its ${args.clinicMin}–${args.clinicMax} week range.`);
  }
  const nfYear = sum(isNightFloatRotation, counts) + sum(isNightFloatRotation, lockedCounts);
  if (nfYear > 8) unmet.push(`Night float is ${nfYear} weeks this year — at most 2 months (8 weeks) in any year.`);
  const icuTotal = sum(isIcuRotation, counts) + sum(isIcuRotation, lockedCounts) + icuOther;
  if (icuTotal > 24) unmet.push(`Critical care is ${icuTotal} weeks across the saved years — at most 6 months (24 weeks) is allowed.`);
  const nfTotal = nfYear + nfOther;
  if (nfTotal > 16) unmet.push(`Night float is ${nfTotal} weeks across the saved years — at most 4 months (16 weeks) in total.`);
  const vacTotal = sum(isVacationRotation, counts) + sum(isVacationRotation, lockedCounts) + sum(isVacationRotation, savedOther);
  if (vacTotal > 12) unmet.push(`Vacation is ${vacTotal} weeks across the 3 years — at most 3 months (12 weeks) is allowed (ABIM Dec 2025).`);
  const elecTotal = sum(isElectiveRotation, counts) + sum(isElectiveRotation, lockedCounts) + sum(isElectiveRotation, savedOther);
  if (elecTotal > 12) unmet.push(`Elective is ${elecTotal} weeks across the 3 years — at most 3 months (12 weeks) of other electives is allowed (ABIM Dec 2025).`);
  const emptyWeeks = pendingExtra ? 0 : remaining();
  if (unmet.length || emptyWeeks > 0) {
    const bits: string[] = [...unmet];
    if (emptyWeeks > 0) bits.push(`${emptyWeeks} week${emptyWeeks === 1 ? '' : 's'} were left empty — every rotation is at its ACGME maximum (night float 8/year and 16 total, critical care 24 total, vacation/elective 12 total), so no rotation may take them.`);
    throw fillFailure(bits.join(' '), { unmet: unmet.length ? unmet : undefined, emptyWeeks: emptyWeeks > 0 ? emptyWeeks : undefined });
  }
  // Flag a rotation whose weeks do not divide evenly into its block
  // length, instead of silently splitting a block.
  for (const [rot, n] of Object.entries(counts)) {
    const total = n + (Number(lockedCounts[rot]) || 0);
    const len = blockLengthOf(blockLengths, rot, args.pgy);
    if (total % len !== 0) {
      flags.push(`"${rot}" is ${total} weeks in ${len}-week blocks — filled as ${chunkSizes(total, len).join('+')} (4-week blocks where possible, then a shorter remainder).`);
    }
  }
  const fill: FillChoice[] = [];
  for (const rot of Object.keys(counts)) {
    const mn = mins[rot] ?? 0, mx = maxes[rot] ?? 52;
    const total = counts[rot] + (Number(lockedCounts[rot]) || 0);
    fill.push({ rotation: rot, min: mn, max: mx, final: total, added: total - mn, reason: reasons[rot] || 'minimum' });
  }
  fill.push({ rotation: clinicName, min: args.clinicMin, max: args.clinicMax, final: clinicCount, added: clinicCount - args.clinicMin, reason: reasons[clinicName] || 'minimum' });
  fill.sort((a, b) => rank(a.rotation) - rank(b.rotation) || a.rotation.localeCompare(b.rotation));
  return { counts, clinicCount, fill, flags, overflow, pendingExtra };
}

/** One-paragraph summary of the saved rules for the AI planner context (same-brain: every door). */
export function programRulesSummary(rules: SavedRules, groups: ClinicGroup[] = []): string | null {
  const parts: string[] = [];
  const years = PGYS.filter((p) => Object.keys(rules.weeks[p] || {}).length > 0);
  if (!years.length && !rules.plainRules.trim() && !rules.overrides.length && !groups.length) return null;
  parts.push('Residency program rules for this company (ACGME/ABIM hard limits apply: 36 months total; at least 30 months clinical; at least 10 months outpatient; at least 10 months inpatient + critical care; critical care 2-6 months total, not solely PGY-1; night float at most 2 months/year, 4 months total, 1 month consecutive; PGY-1 patient caps 5 new/day, 8 in 48h, 10 ongoing).');
  if (rules.selectedRotations.length) {
    parts.push(`Rotations in these rules (only these are scheduled by autofill): ${rules.selectedRotations.join(', ')}.`);
  }
  for (const pgy of years) {
    const entries = Object.entries(rules.weeks[pgy] || {})
      .map(([r, cell]) => [r, asRange(cell)] as const)
      .filter(([, rg]) => rg.min > 0 || rg.max < 52);
    if (entries.length) parts.push(`${pgy} min–max weeks per resident: ${entries.map(([r, rg]) => `${r} ${rg.min}–${rg.max}`).join(', ')} (autofill fills each year to 52).`);
  }
  if (groups.length) {
    // Clinic has NO min/max (Deepika, 2026-12-10): its weeks come
    // only from each group's cadence, never from a range.
    parts.push(`Clinic (its own section, filled first — a resident on clinic does only clinic that week; clinic weeks come only from each group's cadence): ${groups.map((g) => `"${g.name}": ${g.memberNames.join(', ')}${g.cadenceWeeks ? `, every ${g.cadenceWeeks}th week` : ''}`).join('; ')}.`);
  }
  if (rules.plainRules.trim()) parts.push(`Program rules in the program director's words: ${rules.plainRules.trim().split('\n').map((l) => l.trim()).filter(Boolean).join(' | ')}`);
  if (rules.overrides.length) parts.push(`Per-resident exceptions: ${rules.overrides.map((o) => `${o.rotation} ${o.weeks} weeks (${o.reason})`).join('; ')}.`);
  return parts.join(' ');
}

export interface RuleConflict {
  line: string;
  hardRuleId: string;
  source: string;
  message: string;
}

interface Amount { value: number; unit: 'month' | 'week'; weeks: number; }

function findAmounts(line: string): Amount[] {
  const out: Amount[] = [];
  const re = /(\d+(?:\.\d+)?)\s*(months?|mos?|weeks?|wks?)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const unit = /^mo/i.test(m[2]) ? 'month' : 'week';
    out.push({ value: Number(m[1]), unit, weeks: unit === 'month' ? Number(m[1]) * 4 : Number(m[1]) });
  }
  return out;
}

function scopeOf(line: string): 'total' | 'perYear' | 'consecutive' | 'perDay' | 'per48h' | 'ongoing' | 'none' {
  if (/consecutive|in a row/i.test(line)) return 'consecutive';
  if (/in total|total|over (3|three) years|across (the )?residency|in all/i.test(line)) return 'total';
  if (/per year|a year|each year|yearly|annually|\/ ?year/i.test(line)) return 'perYear';
  if (/per day|a day|\/ ?day/i.test(line)) return 'perDay';
  if (/48\s*(h|hour)/i.test(line)) return 'per48h';
  if (/ongoing/i.test(line)) return 'ongoing';
  return 'none';
}

function monthsLabel(weeks: number): string {
  return weeks % 4 === 0 ? `${weeks / 4} month${weeks / 4 === 1 ? '' : 's'}` : `${weeks} weeks`;
}

/**
 * Detect plain-words rules that go against an ACGME/ABIM hard rule.
 * A line is only flagged when it breaks the hard rule under its stated
 * scope, or under every plausible reading (so "Clinic 6 months" with
 * no scope is NOT flagged — it may mean per year). Returns plain-words
 * conflicts naming the ACGME rule and how it breaks.
 */
export function detectPlainRuleConflicts(plainRules: string): RuleConflict[] {
  const conflicts: RuleConflict[] = [];
  const lines = String(plainRules || '').split('\n').map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const lower = line.toLowerCase();
    const scope = scopeOf(line);
    const amounts = findAmounts(line);
    const push = (hardRuleId: string, source: string, message: string) => {
      conflicts.push({ line, hardRuleId, source, message });
    };
    if (/night\s*float|^nf\b/.test(lower)) {
      for (const a of amounts) {
        if (scope === 'perYear' && a.weeks > 8) {
          push('night-float', 'ACGME 6.26.a', `"${line}" breaks the ACGME limit of 2 months of night float in any year (ACGME 6.26.a) — it asks for ${monthsLabel(a.weeks)} a year.`);
        } else if (scope === 'total' && a.weeks > 16) {
          push('night-float', 'ACGME 6.26.a', `"${line}" breaks the ACGME limit of 4 months of night float in total (ACGME 6.26.a) — it asks for ${monthsLabel(a.weeks)} in total.`);
        } else if (scope === 'consecutive' && a.weeks > 4) {
          push('night-float', 'ACGME 6.26.b', `"${line}" breaks the ACGME limit of 1 month of consecutive night float (ACGME 6.26.b) — it asks for ${monthsLabel(a.weeks)} in a row.`);
        } else if (scope === 'none' && a.weeks > 16) {
          push('night-float', 'ACGME 6.26.a', `"${line}" breaks the ACGME night float limits (at most 2 months a year and 4 months in total, ACGME 6.26.a) — it asks for ${monthsLabel(a.weeks)}.`);
        }
      }
      continue;
    }
    if (/icu|critical\s*care/.test(lower)) {
      if (/only (in )?pgy-?1|solely (in )?pgy-?1/.test(lower)) {
        push('icu-2-6', 'ACGME 4.11.c.2.a', `"${line}" breaks the ACGME rule that critical care must not occur solely in PGY-1 (ACGME 4.11.c.2.a).`);
      }
      for (const a of amounts) {
        if ((scope === 'total' || scope === 'none') && a.weeks > 24) {
          push('icu-2-6', 'ACGME 4.11.c.2.a', `"${line}" breaks the ACGME limit of 6 months of critical care in total (ACGME 4.11.c.2.a) — it asks for ${monthsLabel(a.weeks)}.`);
        } else if (scope === 'total' && a.weeks < 8) {
          push('icu-2-6', 'ACGME 4.11.c.2.a', `"${line}" breaks the ACGME minimum of 2 months of critical care in total (ACGME 4.11.c.2.a) — it asks for only ${monthsLabel(a.weeks)}.`);
        }
      }
      continue;
    }
    if (/clinic|ambulatory|outpatient/.test(lower)) {
      for (const a of amounts) {
        if (scope === 'total' && a.weeks < 40) {
          push('outpatient-10', 'ACGME 4.11.c.1', `"${line}" breaks the ACGME minimum of 10 months of outpatient experience (ACGME 4.11.c.1) — it asks for only ${monthsLabel(a.weeks)} in total.`);
        }
      }
      continue;
    }
    if (/clinical (experience|training|months)|30 months/.test(lower)) {
      for (const a of amounts) {
        if (scope === 'total' && a.weeks < 120) {
          push('clinical-30', 'ACGME 4.11.a', `"${line}" breaks the ACGME minimum of 30 months of clinical experience (ACGME 4.11.a) — it asks for only ${monthsLabel(a.weeks)} in total.`);
        }
      }
      continue;
    }
    if (/inpatient|wards?/.test(lower)) {
      for (const a of amounts) {
        if (scope === 'total' && a.weeks < 40) {
          push('inpatient-10', 'ACGME 4.11.c.2', `"${line}" breaks the ACGME minimum of 10 months of inpatient and critical care experience (ACGME 4.11.c.2) — it asks for only ${monthsLabel(a.weeks)} in total.`);
        }
      }
      continue;
    }
    if (/elective/.test(lower)) {
      for (const a of amounts) {
        if (scope === 'total' && a.weeks > 12) {
          push('abim-elective-3', 'ABIM Dec 2025', `"${line}" breaks the ABIM limit of 3 months of other electives (ABIM Dec 2025) — it asks for ${monthsLabel(a.weeks)} in total.`);
        }
      }
      continue;
    }
    if (/vacation|leave/.test(lower)) {
      for (const a of amounts) {
        if (scope === 'total' && a.weeks > 12) {
          push('abim-elective-3', 'ABIM Dec 2025', `"${line}" breaks the ABIM limit of 3 months of vacation/leave (ABIM Dec 2025) — it asks for ${monthsLabel(a.weeks)} in total.`);
        }
      }
      continue;
    }
    if (/hours?\s*(per|\/) ?week|week.*hours?/.test(lower)) {
      const hm = /(\d+(?:\.\d+)?)\s*hours?/i.exec(line);
      if (hm && Number(hm[1]) > 80) {
        push('hours-80', 'ACGME 6.26-6.28', `"${line}" breaks the ACGME 80-hour week limit — it asks for ${hm[1]} hours a week.`);
      }
      continue;
    }
    if (/pgy-?1/.test(lower) && /new patients?/.test(lower)) {
      const nm = /(\d+(?:\.\d+)?)\s*new patients?/i.exec(line);
      if (nm) {
        const n = Number(nm[1]);
        if (scope === 'perDay' && n > 5) push('pgy1-caps', 'ACGME 4.11.e.7', `"${line}" breaks the ACGME PGY-1 cap of 5 new patients per admitting day (ACGME 4.11.e.7).`);
        else if (scope === 'per48h' && n > 8) push('pgy1-caps', 'ACGME 4.11.e.8', `"${line}" breaks the ACGME PGY-1 cap of 8 new patients in 48 hours (ACGME 4.11.e.8).`);
        else if (scope === 'ongoing' && n > 10) push('pgy1-caps', 'ACGME 4.11.e.9', `"${line}" breaks the ACGME PGY-1 cap of 10 patients under ongoing care (ACGME 4.11.e.9).`);
      }
      continue;
    }
  }
  return conflicts;
}

/** Monday of the week containing the given date (ISO date string). */
export function mondayOf(dateStr: string): Date {
  const d = new Date(dateStr + 'T12:00:00Z');
  if (Number.isNaN(d.getTime())) throw new Error('Invalid start date.');
  const day = d.getUTCDay(); // 0 Sun .. 6 Sat
  const shift = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + shift);
  return d;
}

export function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(d: Date, n: number): Date {
  const c = new Date(d.getTime());
  c.setUTCDate(c.getUTCDate() + n);
  return c;
}
