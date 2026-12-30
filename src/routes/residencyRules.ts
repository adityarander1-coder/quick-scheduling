// routes/residencyRules.ts — Residency program rules box + AI autofill
// (Deepika, 2026-12-10, corrected). Rules are per company. The rules box
// opens from the "Make resident schedule" button in Block view for owners,
// schedulers and department admins (schedulers with department edit
// access — there is no separate 'admin' session role in this app);
// employees cannot see it at all (403 on every endpoint here).
// Autofill writes DRAFT blocks only — nothing publishes automatically.
// Residents advance one PGY per academic year of the run (PGY-3 repeats).
//
// Two SEPARATE options (Deepika, 2026-12-10 — doing one never requires
// doing the other):
//   * "Filling rotations" — pick rotations (and clinic groups, dates,
//     days) and fill them. Clinic is filled first, on its own, from
//     each group's cadence. Weeks filled here are LOCKED.
//   * "Filling the blocks" — the min/max rules fill the blocks. It
//     skips locked weeks entirely and never overwrites them; it only
//     fills weeks still empty.
// At the end of a run, a notification says plainly what was NOT
// possible — rotations that could not be filled, minimums that could
// not be met, weeks left empty, 4-week blocks that had to be
// interrupted, residents who could not be placed, and WHO missed out
// on a rotation (resident + rotation + reason). It stays visible with
// the draft until the draft is approved or discarded.

import { Router, Request, Response } from 'express';
import { query, withTransaction } from '../db';
import { requireAuth, requireRole } from '../middleware/auth';
import {
  HARD_RULES,
  WeeksTable,
  Range,
  FillChoice,
  FillFailure,
  RuleOverride,
  ClinicGroup,
  loadProgramRules,
  loadClinicGroups,
  createClinicGroup,
  updateClinicGroupMembers,
  asRange,
  clinicGroupForResident,
  clinicGroupWarnings,
  programRulesSummary,
  validateWeeksTable,
  validateMinMaxRanges,
  validateMinMaxWarnings,
  validateOverride,
  validateCadence,
  validateGroupDatesDays,
  detectPlainRuleConflicts,
  validatePlanAgainstHardRules,
  validateYearAgainstHardRules,
  effectiveYearRanges,
  fillYearRanges,
  buildYearPlan,
  assignStaggered,
  flexibleCohort,
  FlexFixChoice,
  FlexQuestion,
  FlexApplied,
  capacityOf,
  blockLengthOf,
  acgmePerYearCap,
  cadenceMaxClinicCount,
  cadenceWeekPositions,
  countResidentsByPgy,
  isClinicRotation,
  isIcuRotation,
  isNightFloatRotation,
  pgyOfJobRole,
  mondayOf,
  isoDate,
  addDays,
} from '../util/residencyRules';

const router = Router();

const PGYS = ['PGY-1', 'PGY-2', 'PGY-3'];

/** One impossible item in the end notification (Deepika, 2026-12-10):
 * plain words, with WHO missed out and why. */
export interface NoticeItem {
  kind: 'unmet-minimum' | 'empty-weeks' | 'interrupted-block' | 'skipped-clinic-week' | 'missed-rotation' | 'uneven-block' | 'year-skipped' | 'over-max' | 'hard-rule';
  message: string;
  residentName?: string;
  rotation?: string;
  year: number;
}

async function companyShiftTypeNames(companyId: string): Promise<string[]> {
  const { rows } = await query(
    'SELECT name FROM shift_types WHERE company_id = $1 AND is_active = true ORDER BY sort_order, name',
    [companyId],
  );
  return rows.map((r: any) => String(r.name));
}

async function companyResidents(companyId: string): Promise<any[]> {
  const { rows } = await query(
    `SELECT u.id, TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')) AS name,
            u.first_name AS "firstName", u.last_name AS "lastName",
            COALESCE(jr.name, u.job_role) AS "jobRoleName", u.job_role_id AS "jobRoleId"
     FROM users u LEFT JOIN job_roles jr ON jr.id = u.job_role_id
     WHERE u.company_id = $1 AND u.is_active = true AND u.role = 'employee'
     ORDER BY u.last_name, u.first_name`,
    [companyId],
  );
  return rows.filter((u: any) => pgyOfJobRole(u.jobRoleName));
}

function nextPgy(pgy: string, yearsAhead: number): string {
  const n = Math.min(3, Number(pgy.slice(-1)) + yearsAhead);
  return `PGY-${n}`;
}

interface ResidentPlan {
  userId: string;
  name: string;
  startPgy: string;
  clinicGroup: { id: string; name: string; cadenceWeeks: number | null; clinicWeeks?: number } | null;
  years: {
    academicYear: number;
    pgy: string;
    startDate: string;
    counts: Record<string, number>;
    blocks: { rotation: string; startDate: string; endDate: string; weeks: number; source: 'rotation' | 'block' | 'clinic' }[];
    /** Clinic weeks, separate from the other rotations. */
    clinicWeeks: { startDate: string; endDate: string; weeks: number; days?: number[] }[];
    overridesApplied: RuleOverride[];
    /** The AI's chosen fill — which rotations got the extra weeks and why. */
    fill: FillChoice[];
  }[];
  totalCounts: Record<string, number>;
}

/** One rotation the director asked Filling rotations to fill. */
export interface RotationFillSpec {
  rotation: string;
  /** Residents to fill for — default: every resident whose PGY has this rotation in the rules. */
  residentIds?: string[];
  /** PGY to fill for — default: every PGY that has this rotation in the rules. */
  pgy?: string;
  /** Date window to place it in — default: the whole year. */
  startDate?: string;
  endDate?: string;
  /** Days of the week (0-6, 0 = Sunday) — only with dates. */
  days?: number[];
  /** Weeks to place — default: the rotation's minimum for that PGY. */
  weeks?: number;
}

/** Locked weeks for one resident in one year: week index (0-51 from the
 * year's Monday) -> rotation already filling that week. Weeks already
 * filled are locked — the filler skips them and never overwrites them. */
interface LockedYear {
  weekMap: Map<number, string>;
  counts: Record<string, number>;
  total: number;
}

/** Load the locked weeks for one resident in one year from the draft
 * blocks whose source is in `keepSources`. Rows of other sources are
 * the ones this run will replace, so they do not lock anything. */
async function loadLockedYear(
  companyId: string, userId: string, academicYear: number, yearStart: Date, keepSources: string[],
): Promise<LockedYear> {
  const { rows } = await query(
    `SELECT rotation_name AS rotation, start_date::text AS "startDate", weeks, source
     FROM residency_draft_blocks
     WHERE company_id = $1 AND user_id = $2 AND status = 'draft' AND academic_year = $3
       AND source = ANY($4::text[])`,
    [companyId, userId, academicYear, keepSources],
  );
  const weekMap = new Map<number, string>();
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const rot = String(row.rotation);
    const startIdx = Math.round((new Date(String(row.startDate) + 'T12:00:00Z').getTime() - yearStart.getTime()) / (7 * 24 * 60 * 60 * 1000));
    const weeks = Number(row.weeks) || 0;
    for (let k = 0; k < weeks; k++) {
      const idx = startIdx + k;
      if (idx < 0 || idx >= 52) continue;
      if (!weekMap.has(idx)) {
        weekMap.set(idx, rot);
        counts[rot] = (counts[rot] || 0) + 1;
      }
    }
  }
  return { weekMap, counts, total: weekMap.size };
}

/** Does a week (its 7 dates, Monday first) fall inside a group's dates
 * and on one of its selected days? A week counts when at least one of
 * its dates is inside the range and on a selected day. */
function weekInGroupWindow(weekMonday: Date, startDate?: string | null, endDate?: string | null, days?: number[] | null): boolean {
  for (let k = 0; k < 7; k++) {
    const d = addDays(weekMonday, k);
    const s = isoDate(d);
    if (startDate && s < startDate) continue;
    if (endDate && s > endDate) continue;
    if (days && days.length && !days.includes(d.getDay())) continue;
    return true;
  }
  return false;
}

/** Clinic cadence positions for one resident in one year, honouring the
 * group's dates and days (Deepika, 2026-12-10): only cadence weeks
 * inside the group's dates and on its selected days are placed. */
function clinicPositionsForResident(
  group: ClinicGroup | null, yearStart: Date,
): { positions: number[]; skippedOutOfWindow: number } {
  if (!group || group.cadenceWeeks == null) return { positions: [], skippedOutOfWindow: 0 };
  // Anchored on the group's own start date, every cadence week in
  // the year placed — no drop-offs (Deepika, 2026-12-26).
  const raw = cadenceWeekPositions(group.cadenceWeeks, group.startDate, yearStart);
  const positions: number[] = [];
  let skippedOutOfWindow = 0;
  for (const pos of raw) {
    if (group.startDate || group.endDate || (group.days && group.days.length)) {
      if (!weekInGroupWindow(addDays(yearStart, pos * 7), group.startDate, group.endDate, group.days)) {
        skippedOutOfWindow++;
        continue;
      }
    }
    positions.push(pos);
  }
  return { positions, skippedOutOfWindow };
}

async function buildPreview(
  companyId: string,
  opts: {
    startDate: string;
    endDate: string;
    mode: 'rotations' | 'blocks';
    years: number[];
    rotations?: string[];
    rotationSpecs?: RotationFillSpec[];
    /** Her Preview extra-week choices, keyed "year|weeks" -> rotation. */
    extraChoices?: Record<string, string>;
    /** Her Preview fix choices when a range cannot fit residents/week
     * (Deepika, 2026-12-29), keyed "year|rotation". Preview/draft
     * only — saved rules are never changed by a choice. */
    fixChoices?: Record<string, FlexFixChoice>;
  },
): Promise<{
  ok: boolean;
  failures: string[];
  plans: ResidentPlan[];
  /** Every resident in the run with their clinic group, including
   * residents whose year could not be built — the Preview summary
   * by group names ungrouped residents too (Deepika, 2026-12-26). */
  allResidents: { userId: string; name: string; startPgy: string; clinicGroup: ResidentPlan['clinicGroup']; yearsBuiltFor: number[] }[];
  notices: NoticeItem[];
  warnings: string[];
  residents: any[];
  residentCounts: Record<string, number>;
  yearsBuilt: number[];
  yearsSkipped: { year: number; reason: string }[];
  /** Extra-week questions for Preview only (Deepika, 2026-12-28). */
  extraQuestions: { year: number; weeks: number; residentCount: number; names: string[];
    options: { rotation: string; disabled: boolean; reason?: string }[] }[];
  /** Range cannot fit residents/week (Deepika, 2026-12-29) —
   * Preview asks A raise / B lower + pick receivers / C widen. */
  capacityQuestions: (FlexQuestion & { year: number; pgy: string })[];
  /** Short weekly counts summary for Preview: rotation -> min–max residents/week + capacity. */
  weeklyCounts: { year: number; rotation: string; min: number; max: number; capacity: number }[];
  /** Short totals per rotation for Preview. */
  rotationTotals: { year: number; rotation: string; total: number; perResidentMin: number; perResidentMax: number }[];
  appliedFixes: (FlexApplied & { year: number })[];
}> {
  const rules = await loadProgramRules(companyId);
  const failures: string[] = [];
  const notices: NoticeItem[] = [];
  const warnings: string[] = [];
  const residents = await companyResidents(companyId);
  let residentCounts = countResidentsByPgy(residents);
  const empty = { ok: false, failures, plans: [] as ResidentPlan[], allResidents: [] as { userId: string; name: string; startPgy: string; clinicGroup: ResidentPlan['clinicGroup']; yearsBuiltFor: number[] }[], notices, warnings, residents, residentCounts, yearsBuilt: [] as number[], yearsSkipped: [] as { year: number; reason: string }[], extraQuestions: [] as { year: number; weeks: number; residentCount: number; names: string[]; options: { rotation: string; disabled: boolean; reason?: string }[] }[], capacityQuestions: [] as (FlexQuestion & { year: number; pgy: string })[], weeklyCounts: [] as { year: number; rotation: string; min: number; max: number; capacity: number }[], rotationTotals: [] as { year: number; rotation: string; total: number; perResidentMin: number; perResidentMax: number }[], appliedFixes: [] as (FlexApplied & { year: number })[] };
  if (!residents.length) {
    failures.push('No residents with a PGY-1, PGY-2 or PGY-3 job role were found — add residents with PGY job roles first.');
    return empty;
  }
  const groups = await loadClinicGroups(companyId);
  const groupOf = (userId: string): ClinicGroup | null => clinicGroupForResident(groups, userId);
  const shiftTypeNames = await companyShiftTypeNames(companyId);
  const clinicName = shiftTypeNames.find((n) => isClinicRotation(n)) || 'Clinic';
  const knownShiftTypes = new Set(shiftTypeNames.map((s) => s.toLowerCase()));
  let runStart: Date;
  try {
    runStart = mondayOf(opts.startDate);
  } catch {
    failures.push('Pick a valid start date for the autofill.');
    return empty;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.endDate || '')) {
    failures.push('Pick a valid end date for the autofill.');
    return empty;
  }
  if (opts.endDate < opts.startDate) {
    failures.push('The end date is before the start date.');
    return empty;
  }
  const years = [...new Set((opts.years || []).map(Number))].filter((y) => y >= 1 && y <= 3).sort();
  if (!years.length) {
    failures.push('Pick at least one academic year (1, 2 or 3) to build.');
    return empty;
  }
  // The schedule is made YEAR BY YEAR (Deepika, 2026-12-10): each year
  // stands on its own and can be rebuilt without touching the others.
  // Fill and draft covers exactly the date range picked first: a year
  // is built only when its whole 52 weeks fall inside the range.
  const yearStartOf = (y: number): Date => addDays(runStart, (y - 1) * 364);
  const yearsSkipped: { year: number; reason: string }[] = [];
  const yearsToBuild: number[] = [];
  for (const y of years) {
    const ys = yearStartOf(y);
    const ye = addDays(ys, 363);
    if (isoDate(ye) > opts.endDate) {
      yearsSkipped.push({ year: y, reason: `Year ${y} runs ${isoDate(ys)} to ${isoDate(ye)} — past the end date ${opts.endDate}, so it was not built. Widen the end date to build it.` });
      notices.push({ kind: 'year-skipped', message: `Year ${y} was not built — its 52 weeks run past the end date ${opts.endDate}. Widen the end date to build it.`, year: y });
    } else yearsToBuild.push(y);
  }
  if (!yearsToBuild.length) {
    failures.push('The date range is too short for a whole academic year (52 weeks) — widen the start or end date.');
    return { ...empty, residentCounts, yearsSkipped, notices };
  }
  // One year picked = that year ONLY (Deepika, 2026-12-28: "it asks
  // for second and third year despite choosing only 1st year"). A
  // single-year run builds only that PGY's residents; unselected
  // years never block it and produce no notices or warnings.
  // All-years mode keeps the empty-year skip notices.
  const singleYear = yearsToBuild.length === 1 ? yearsToBuild[0] : null;
  if (singleYear) residentCounts = countResidentsByPgy(residents.filter((r: any) => pgyOfJobRole(r.jobRoleName) === `PGY-${singleYear}`));
  const runResidents = singleYear
    ? residents.filter((r: any) => pgyOfJobRole(r.jobRoleName) === `PGY-${singleYear}`)
    : residents;
  if (singleYear && !runResidents.length) {
    failures.push(`No PGY-${singleYear} residents were found — add residents with the PGY-${singleYear} job role first.`);
    return { ...empty, residentCounts, yearsSkipped, notices };
  }
  // Only picked rotations are scheduled (Deepika, 2026-12-10 — the
  // director selects rotations FIRST; unselected rotations are never
  // scheduled by autofill).
  const selected = new Set((rules.selectedRotations || []).map((s) => s.toLowerCase()));
  if (!selected.size) {
    failures.push('No rotations are selected in the rules box — pick the rotations for these rules first.');
    return { ...empty, residentCounts, yearsSkipped, notices };
  }
  if (opts.mode === 'rotations') {
    const ticked = (opts.rotations || []).map(String);
    if (!ticked.length) {
      failures.push('Tick at least one rotation to fill — only ticked rotations are filled.');
      return { ...empty, residentCounts, yearsSkipped, notices };
    }
    for (const t of ticked) {
      if (!knownShiftTypes.has(t.toLowerCase())) failures.push(`"${t}" is not a shift type in this company — it cannot be filled.`);
      else if (!selected.has(t.toLowerCase())) failures.push(`"${t}" is not selected in the rules box — pick it in the rotations for these rules first.`);
    }
    if (failures.length) return { ...empty, residentCounts, yearsSkipped, notices };
  }
  // A rule needing more residents than the year has must be said
  // BEFORE autofill runs: a clinic group covering residents who are
  // no longer active residents fails here, naming the group.
  failures.push(...clinicGroupWarnings(
    singleYear
      ? groups.filter((g) => g.memberIds.some((id) => runResidents.some((r: any) => String(r.id) === String(id))))
          .map((g) => ({ ...g, memberIds: g.memberIds.filter((id) => runResidents.some((r: any) => String(r.id) === String(id))) }))
      : groups,
    runResidents,
  ));
  // Min/max range violations notify right away and block Filling the
  // blocks for the year until fixed (Deepika, 2026-12-10): a
  // violation blocks only the years that need its PGY (a run-total
  // violation blocks every year). Clinic weeks come only from group
  // cadences, so the clinic weeks already spoken for by cadence count
  // against the 52. Filling rotations is a separate option and never
  // requires min/max or Filling the blocks (Deepika, 2026-12-26 —
  // clinic-only rotations fill was blocked by "maximums add up to 10
  // weeks"), so range errors never block a rotations run.
  const yearPgyOf = (r: any, academicYear: number): string =>
    // Single-year run uses that year's table for that PGY cohort
    // (Year 2 = PGY-2 residents on the Year 2 table), never the
    // next PGY's table.
    singleYear ? `PGY-${singleYear}` : nextPgy(pgyOfJobRole(r.jobRoleName)!, academicYear - 1);
  // Real clinic count per PGY (Deepika, 2026-12-26): groups staggered
  // by start date get 10 or 11 cadence weeks in a year, so the range
  // check uses the actual maximum count among that PGY's groups in
  // the years being built — never floor(52/cadence).
  const clinicPerPgy: Record<string, number> = {};
  for (const g of groups) {
    if (g.cadenceWeeks == null) continue;
    for (const y of yearsToBuild) {
      const count = clinicPositionsForResident(g, yearStartOf(y)).positions.length;
      for (const id of g.memberIds) {
        const r = runResidents.find((x: any) => String(x.id) === String(id));
        if (!r) continue;
        const p = yearPgyOf(r, y);
        clinicPerPgy[p] = Math.max(clinicPerPgy[p] || 0, count);
      }
    }
  }
  const neededPgys = new Set<string>();
  for (const y of yearsToBuild) for (const r of runResidents) neededPgys.add(yearPgyOf(r, y));
  // Empty year/PGY never blocks drafting (Deepika, 2026-12-27: "if i
  // dont choose for pgy2 i cant draft the schedule"). A PGY with no
  // min/max set is simply skipped in Filling the blocks — its
  // residents get nothing this run, with a plain notice — while the
  // chosen years draft normally.
  const pgyHasValues = (pgy: string): boolean => {
    for (const [rot, cell] of Object.entries(rules.weeks[pgy] || {})) {
      if (!selected.has(rot.toLowerCase())) continue;
      const r = asRange(cell);
      // An ACGME-prefilled max alone is not a chosen year.
      if (r.min > 0 || (r.max < 52 && r.max !== acgmePerYearCap(rot))) return true;
    }
    return false;
  };
  const emptyPgys = new Set<string>();
  if (opts.mode === 'blocks') {
    for (const pgy of neededPgys) if (!pgyHasValues(pgy)) emptyPgys.add(pgy);
    for (const pgy of [...emptyPgys].sort()) {
      notices.push({
        kind: 'year-skipped', year: yearsToBuild[0],
        message: `${pgy} has no min or max set, so nothing was drafted for ${pgy} — set its minimums in Year ${pgy.slice(-1)} when you are ready. The other years draft normally.`,
      });
    }
    if (emptyPgys.size === neededPgys.size) {
      failures.push('No min or max is set for any year — set a year\'s minimums first (Year 1, Year 2 or Year 3 in the rules box).');
    }
    for (const re of validateMinMaxRanges(rules.weeks, clinicPerPgy)) {
      // Single-year run: run-total (pgy null) errors span unselected
      // years too — they must not block the selected year.
      if (singleYear ? (re.pgy !== null && neededPgys.has(re.pgy) && !emptyPgys.has(re.pgy))
                     : (re.pgy === null || (neededPgys.has(re.pgy) && !emptyPgys.has(re.pgy)))) failures.push(re.message);
    }
  }
  // A maximum above an ACGME maximum is a notification, not a block
  // (Deepika, 2026-12-10): the run still proceeds, and the warnings
  // ride along with the preview so she sees them right away.
  for (const w of validateMinMaxWarnings(rules.weeks)) {
    if (singleYear ? (w.pgy !== null && neededPgys.has(w.pgy))
                   : (w.pgy === null || neededPgys.has(w.pgy))) warnings.push(w.message);
  }
  if (failures.length) return { ...empty, residentCounts, yearsSkipped, notices };

  // Drafts already saved for years NOT in this run (this resident's own
  // totals — caps and cumulative minimums are judged per resident
  // against saved drafts + this preview). Years in this run are built
  // in order and feed each other the same way.
  const savedByResidentYear = new Map<string, Map<number, { counts: Record<string, number>; weekList: string[] }>>();
  {
    const { rows: savedRows } = await query(
      `SELECT user_id AS "userId", rotation_name AS rotation, weeks, academic_year AS "academicYear",
              start_date::text AS "startDate"
       FROM residency_draft_blocks
       WHERE company_id = $1 AND status = 'draft' AND NOT (academic_year = ANY($2::int[]))
       ORDER BY user_id, academic_year, start_date`,
      [companyId, yearsToBuild],
    );
    for (const row of savedRows) {
      const uid = String(row.userId);
      let byYear = savedByResidentYear.get(uid);
      if (!byYear) { byYear = new Map(); savedByResidentYear.set(uid, byYear); }
      const y = Number(row.academicYear);
      let entry = byYear.get(y);
      if (!entry) { entry = { counts: {}, weekList: [] }; byYear.set(y, entry); }
      entry.counts[String(row.rotation)] = (entry.counts[String(row.rotation)] || 0) + Number(row.weeks);
      for (let i = 0; i < Number(row.weeks); i++) entry.weekList.push(String(row.rotation));
    }
  }
  const savedOtherCounts = (uid: string): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const entry of (savedByResidentYear.get(uid) || new Map<number, { counts: Record<string, number>; weekList: string[] }>()).values()) {
      for (const [rot, n] of Object.entries(entry.counts)) out[rot] = (out[rot] || 0) + n;
    }
    return out;
  };
  const noteSavedYear = (uid: string, academicYear: number, counts: Record<string, number>, weekList: string[]): void => {
    let byYear = savedByResidentYear.get(uid);
    if (!byYear) { byYear = new Map(); savedByResidentYear.set(uid, byYear); }
    byYear.set(academicYear, { counts: { ...counts }, weekList: [...weekList] });
  };

  const plans: ResidentPlan[] = [];
  // Extra weeks she chose in Preview, grouped for one short
  // notice per rotation/extra/clinic-count (Deepika, 2026-12-28).
  const overflowGroups = new Map<string, { year: number; rotation: string; extra: number; max: number; clinicCount: number; names: string[] }>();
  const extraQuestionGroups = new Map<string, { year: number; weeks: number; names: string[];
    options: Map<string, { rotation: string; disabled: boolean; reason?: string }> }>();
  const planByResident = new Map<string, ResidentPlan>();
  const getPlan = (r: any): ResidentPlan => {
    const uid = String(r.id);
    let p = planByResident.get(uid);
    if (!p) {
      p = {
        userId: uid, name: String(r.name), startPgy: pgyOfJobRole(r.jobRoleName)!,
        clinicGroup: (() => { const g = groupOf(uid); return g ? { id: g.id, name: g.name, cadenceWeeks: g.cadenceWeeks ?? null,
          // Clinic weeks from the group's cadence in this run's
          // first year — shown on Preview cards even before a
          // resident is built (extra-week question pending), never
          // "No clinic weeks" for a full-year group (2026-12-28).
          clinicWeeks: clinicPositionsForResident(g, yearStartOf(yearsToBuild[0])).positions.length } : null; })(),
        years: [], totalCounts: {},
      };
      planByResident.set(uid, p);
      plans.push(p);
    }
    return p;
  };

  const capacityQuestions: (FlexQuestion & { year: number; pgy: string })[] = [];
  const weeklyCounts: { year: number; rotation: string; min: number; max: number; capacity: number }[] = [];
  const rotationTotals: { year: number; rotation: string; total: number; perResidentMin: number; perResidentMax: number }[] = [];
  const appliedFixes: (FlexApplied & { year: number })[] = [];
  type BlockJob = { plan: ResidentPlan; uid: string; pgy: string; filled: Awaited<ReturnType<typeof fillYearRanges>>;
    clinicPositions: number[]; locked: Awaited<ReturnType<typeof loadLockedYear>>;
    applied: RuleOverride[]; myGroup: ClinicGroup | null; yearStart: Date;
    mins: Record<string, number>; maxes: Record<string, number>; hardMax: Record<string, number> };
  let blockJobs: BlockJob[] = [];
  const finalizeBlockJobs = (academicYear: number): void => {
    if (!blockJobs.length) return;
    const jobs = blockJobs; blockJobs = [];
    const rotations = [...new Set(jobs.flatMap((j) => [...Object.keys(j.filled.counts), ...Object.keys(j.locked.counts)]
      .filter((r) => (j.filled.counts[r] || 0) + (j.locked.counts[r] || 0) > 0)))];
    let capacities: Record<string, number> = {};
    for (const rot of rotations) {
      let cap = Infinity;
      for (const pgy of [...new Set(jobs.map((j) => j.pgy))]) {
        const cohort = jobs.filter((j) => j.pgy === pgy);
        const weeksEach = Math.max(...cohort.map((j) => (j.filled.counts[rot] || 0) + (j.locked.counts[rot] || 0)), 0);
        cap = Math.min(cap, capacityOf(rules.capacities, pgy, rot, residentCounts[pgy] || cohort.length, weeksEach));
      }
      capacities[rot] = cap;
    }
    // Flexible inside her rules first (Deepika, 2026-12-29): weeks
    // vary inside min–max to fit residents/week. Only when the
    // range itself cannot fit does Preview ask A/B/C — her choice
    // applies to this Preview/draft only, saved rules unchanged.
    const flex = flexibleCohort(
      jobs.map((j) => ({
        key: j.uid, counts: j.filled.counts, lockedCounts: j.locked.counts,
        mins: j.mins, maxes: j.maxes, hardMax: j.hardMax,
        pendingExtra: j.filled.pendingExtra?.weeks || 0,
      })),
      capacities, rotations,
      Object.fromEntries(Object.entries(opts.fixChoices || {})
        .filter(([k]) => k.startsWith(`${academicYear}|`))
        .map(([k, v]) => [k.slice(String(academicYear).length + 1), v])),
    );
    capacities = flex.capacities;
    for (const j of jobs) {
      j.filled.counts = flex.counts.get(j.uid)!;
      const left = flex.pendingExtra.get(j.uid) || 0;
      if (!left) j.filled.pendingExtra = undefined;
      // Fill lines follow the flexible counts.
      for (const f of j.filled.fill) {
        if (f.rotation === clinicName) continue;
        f.final = (j.filled.counts[f.rotation] || 0) + (j.locked.counts[f.rotation] || 0);
        f.added = f.final - f.min;
      }
    }
    for (const a of flex.applied) {
      appliedFixes.push({ ...a, year: academicYear });
      notices.push({ kind: 'over-max', rotation: a.rotation, year: academicYear,
        message: a.option === 'raise'
          ? `${a.rotation}: ${a.capacity} residents/week for this Preview only — saved rules unchanged.`
          : `${a.rotation}: ${a.option === 'lower' ? `${a.lowerTo} weeks each` : `widened to ${a.lowerTo}–${Math.max(...jobs.map((j) => j.maxes[a.rotation] ?? a.lowerTo!))} weeks each`} at ${capacities[a.rotation]} residents/week; ${a.freedWeeks} freed weeks to ${(a.receivers || []).join(', ')} — you chose it in Preview, saved rules unchanged.` });
    }
    if (flex.rebalanced > 0 && !flex.applied.length) {
      notices.push({ kind: 'uneven-block', year: academicYear,
        message: `Weeks varied inside your min–max ranges to fit residents/week (Year ${academicYear}).` });
    }
    if (flex.questions.length) {
      for (const q of flex.questions) {
        capacityQuestions.push({ ...q, year: academicYear, pgy: jobs[0].pgy });
        notices.push({ kind: 'unmet-minimum', rotation: q.rotation, year: academicYear,
          message: `${q.rotation}: ${q.residents} residents × ${q.weeksEach} weeks = ${q.demand} weeks; ${q.current}/week fits ${q.slots}. Choose a fix in Preview.` });
      }
      return;
    }
    // Extra weeks still unchosen: those residents wait for her
    // choice (existing Preview question); the rest build.
    const buildJobs = jobs.filter((j) => !j.filled.pendingExtra);
    for (const j of jobs) {
      if (!j.filled.pendingExtra) continue;
      const key = `${academicYear}|${j.filled.pendingExtra.weeks}`;
      let g = extraQuestionGroups.get(key);
      if (!g) { g = { year: academicYear, weeks: j.filled.pendingExtra.weeks, names: [], options: new Map() }; extraQuestionGroups.set(key, g); }
      g.names.push(j.plan.name);
      for (const o of j.filled.pendingExtra.options) {
        const prev = g.options.get(o.rotation);
        if (!prev) g.options.set(o.rotation, { ...o });
        else if (o.disabled && !prev.disabled) { prev.disabled = true; prev.reason = o.reason; }
      }
    }
    if (!buildJobs.length) return;
    const assigned = assignStaggered(
      // Locked rotation counts are placed too, re-staggered: their
      // old positions (everyone at once) are not fixed.
      buildJobs.map((j) => {
        const counts: Record<string, number> = { ...j.filled.counts };
        for (const [rot, n] of Object.entries(j.locked.counts)) counts[rot] = (counts[rot] || 0) + n;
        return { key: j.uid, counts, clinicPositions: j.clinicPositions, locked: new Map<number, string>(), pgy: j.pgy };
      }),
      capacities, clinicName, rules.blockLengths || {});
    if ('failedRotation' in assigned) {
      const rot = assigned.failedRotation;
      const demand = buildJobs.reduce((t, j) => t + (j.filled.counts[rot] || 0) + (j.locked.counts[rot] || 0), 0);
      capacityQuestions.push({
        year: academicYear, rotation: rot, pgy: jobs[0].pgy,
        current: capacities[rot] ?? 1, suggested: assigned.suggested,
        residents: buildJobs.length,
        weeksEach: Math.max(...buildJobs.map((j) => (j.filled.counts[rot] || 0) + (j.locked.counts[rot] || 0)), 0),
        demand, slots: (capacities[rot] ?? 1) * 52,
        lowerTo: Math.floor(((capacities[rot] ?? 1) * 52) / Math.max(1, buildJobs.length)),
        widenMin: Math.floor(((capacities[rot] ?? 1) * 52) / Math.max(1, buildJobs.length)),
        widenMax: Math.max(...buildJobs.map((j) => j.maxes[rot] ?? 0), 0),
        freedWeeks: 0, receivers: [],
      });
      notices.push({ kind: 'unmet-minimum', rotation: rot, year: academicYear,
        message: `${rot}: ${capacities[rot]} residents/week is too few to fit everyone — raise it to ${assigned.suggested} or more.` });
      return;
    }
    for (const rot of rotations) {
      const perWeek = new Array(52).fill(0);
      for (const j of buildJobs) assigned.weeks.get(j.uid)!.forEach((w, i) => { if (w === rot) perWeek[i]++; });
      weeklyCounts.push({ year: academicYear, rotation: rot, min: Math.min(...perWeek), max: Math.max(...perWeek), capacity: capacities[rot] });
      const each = buildJobs.map((j) => (j.filled.counts[rot] || 0) + (j.locked.counts[rot] || 0));
      rotationTotals.push({ year: academicYear, rotation: rot,
        total: each.reduce((a, n) => a + n, 0),
        perResidentMin: Math.min(...each), perResidentMax: Math.max(...each) });
    }
    {
      const each = buildJobs.map((j) => j.clinicPositions.length);
      if (each.some((n) => n > 0)) rotationTotals.push({ year: academicYear, rotation: clinicName,
        total: each.reduce((a, n) => a + n, 0),
        perResidentMin: Math.min(...each), perResidentMax: Math.max(...each) });
    }
    for (const j of buildJobs) {
      const weekList = assigned.weeks.get(j.uid)!;
      for (const flag of assigned.flags.get(j.uid) || []) {
        notices.push({ kind: 'interrupted-block', residentName: j.plan.name, year: academicYear, message: `${j.plan.name} (${j.pgy}, Year ${academicYear}): ${flag}` });
      }
      const counts: Record<string, number> = {};
      for (const w of weekList) counts[w] = (counts[w] || 0) + 1;
      for (const [rot, n] of Object.entries(counts)) j.plan.totalCounts[rot] = (j.plan.totalCounts[rot] || 0) + n;
      const blocks: ResidentPlan['years'][number]['blocks'] = [];
      const clinicWeeksOut: ResidentPlan['years'][number]['clinicWeeks'] = [];
      for (let st = 0; st < 52;) {
        const rot = weekList[st]; let en = st;
        while (en + 1 < 52 && weekList[en + 1] === rot) en++;
        const source = j.locked.weekMap.get(st) === rot ? 'rotation' as const
          : rot === clinicName ? 'clinic' as const : 'block' as const;
        const b = { rotation: rot, startDate: isoDate(addDays(j.yearStart, st * 7)),
          endDate: isoDate(addDays(j.yearStart, (en + 1) * 7 - 1)), weeks: en - st + 1, source };
        blocks.push(b);
        if (rot === clinicName) clinicWeeksOut.push({ startDate: b.startDate, endDate: b.endDate, weeks: b.weeks, days: j.myGroup?.days || undefined });
        st = en + 1;
      }
      j.plan.years.push({ academicYear, pgy: j.pgy, startDate: isoDate(j.yearStart), counts, blocks,
        clinicWeeks: clinicWeeksOut, overridesApplied: j.applied, fill: j.filled.fill });
      for (const flag of j.filled.flags) {
        notices.push({ kind: 'uneven-block', residentName: j.plan.name, year: academicYear, message: `${j.plan.name} (${j.pgy}, Year ${academicYear}): ${flag}` });
      }
      const yearFailures = validateYearAgainstHardRules(counts, weekList);
      if (yearFailures.length) {
        j.plan.years.pop();
        for (const [rot, n] of Object.entries(counts)) j.plan.totalCounts[rot] = (j.plan.totalCounts[rot] || 0) - n;
        notices.push({ kind: 'hard-rule', residentName: j.plan.name, year: academicYear,
          message: `${j.plan.name} (${j.pgy}, Year ${academicYear}) was not drafted — a hard rule would break: ${yearFailures.join(' ')}` });
        continue;
      }
      for (const o of j.filled.overflow) {
        const key = [academicYear, o.rotation, o.extra, o.max, o.clinicCount].join('|');
        let g = overflowGroups.get(key);
        if (!g) { g = { year: academicYear, rotation: o.rotation, extra: o.extra, max: o.max, clinicCount: o.clinicCount, names: [] }; overflowGroups.set(key, g); }
        g.names.push(j.plan.name);
      }
      noteSavedYear(j.uid, academicYear, counts, weekList);
    }
  };
  // Filling rotations cohort (Deepika, 2026-12-29: "still it fills
  // all residents in each rotation at once" — rotations mode placed
  // every resident earliest-first and ignored residents/week).
  // Same staggered solver as blocks: collect every resident first,
  // then assign inside residents/week, clinic cadence fixed, saved
  // block drafts locked. Exact ticked totals; empty weeks stay
  // empty (extra-week choice is blocks mode only).
  type RotationJob = { plan: ResidentPlan; uid: string; pgy: string;
    counts: Record<string, number>; clinicPositions: number[];
    clinicNameUsed: string; locked: LockedYear;
    allowed: Record<string, Set<number>>;
    wants: Record<string, number>; ranges: Record<string, { min: number; max: number }>;
    myGroup: ClinicGroup | null; yearStart: Date };
  let rotationJobs: RotationJob[] = [];
  const finalizeRotationJobs = (academicYear: number): void => {
    if (!rotationJobs.length) return;
    const jobs = rotationJobs; rotationJobs = [];
    const rotations = [...new Set(jobs.flatMap((j) => [
      ...Object.keys(j.counts).filter((r) => j.counts[r] > 0),
      ...Object.keys(j.locked.counts),
    ]))].filter((r) => !isClinicRotation(r));
    const capacities: Record<string, number> = {};
    for (const rot of rotations) {
      let cap = Infinity;
      for (const pgy of [...new Set(jobs.map((j) => j.pgy))]) {
        const cohort = jobs.filter((j) => j.pgy === pgy);
        const weeksEach = Math.max(...cohort.map((j) => (j.counts[rot] || 0) + (j.locked.counts[rot] || 0)), 0);
        cap = Math.min(cap, capacityOf(rules.capacities, pgy, rot, residentCounts[pgy] || cohort.length, weeksEach));
      }
      capacities[rot] = cap;
    }
    // Her Preview raise choice applies to this Preview/draft only.
    for (const rot of rotations) {
      const choice = (opts.fixChoices || {})[`${academicYear}|${rot}`];
      if (choice?.option === 'raise' && Number.isInteger(choice.capacity) && (choice.capacity as number) >= 1 && (choice.capacity as number) <= 200) {
        capacities[rot] = choice.capacity as number;
        appliedFixes.push({ year: academicYear, rotation: rot, option: 'raise', capacity: capacities[rot] });
      }
    }
    // Clinic cadence is fixed by the groups — never capacity-moved.
    const clinicCapName = jobs.find((j) => j.clinicNameUsed)?.clinicNameUsed || clinicName;
    capacities[clinicCapName] = Math.max(jobs.length, 1);
    const assigned = assignStaggered(
      jobs.map((j) => ({ key: j.uid, counts: j.counts, clinicPositions: j.clinicPositions,
        locked: j.locked.weekMap, pgy: j.pgy, allowed: j.allowed })),
      capacities, clinicCapName, rules.blockLengths || {});
    if ('failedRotation' in assigned) {
      const rot = assigned.failedRotation;
      const demand = jobs.reduce((t, j) => t + (j.counts[rot] || 0) + (j.locked.counts[rot] || 0), 0);
      capacityQuestions.push({ year: academicYear, rotation: rot, pgy: jobs[0].pgy,
        current: capacities[rot] ?? 1, suggested: assigned.suggested,
        residents: jobs.length,
        weeksEach: Math.max(...jobs.map((j) => (j.counts[rot] || 0) + (j.locked.counts[rot] || 0)), 0),
        demand, slots: (capacities[rot] ?? 1) * 52,
        lowerTo: Math.floor(((capacities[rot] ?? 1) * 52) / Math.max(1, jobs.length)),
        widenMin: Math.floor(((capacities[rot] ?? 1) * 52) / Math.max(1, jobs.length)),
        widenMax: Math.max(...jobs.map((j) => j.ranges[rot]?.max ?? 0), 0),
        freedWeeks: 0, receivers: [] });
      notices.push({ kind: 'unmet-minimum', rotation: rot, year: academicYear,
        message: `${rot}: ${capacities[rot]} residents/week is too few to fit everyone — raise it to ${assigned.suggested} or more.` });
      return;
    }
    for (const rot of rotations) {
      const perWeek = new Array(52).fill(0);
      for (const j of jobs) assigned.weeks.get(j.uid)!.forEach((w, i) => { if (w === rot) perWeek[i]++; });
      weeklyCounts.push({ year: academicYear, rotation: rot, min: Math.min(...perWeek), max: Math.max(...perWeek), capacity: capacities[rot] });
    }
    for (const j of jobs) {
      const weekList = assigned.weeks.get(j.uid)!;
      for (const flag of assigned.flags.get(j.uid) || []) {
        notices.push({ kind: 'interrupted-block', residentName: j.plan.name, year: academicYear, message: `${j.plan.name} (${j.pgy}, Year ${academicYear}): ${flag}` });
      }
      const counts: Record<string, number> = {};
      const blocks: ResidentPlan['years'][number]['blocks'] = [];
      const clinicWeeksOut: ResidentPlan['years'][number]['clinicWeeks'] = [];
      for (let st = 0; st < 52;) {
        const rot = weekList[st];
        // Locked block-draft weeks and empty weeks are not this
        // run's blocks (locked drafts stay untouched on apply).
        if (!rot || j.locked.weekMap.has(st)) { st++; continue; }
        let en = st;
        while (en + 1 < 52 && weekList[en + 1] === rot && !j.locked.weekMap.has(en + 1)) en++;
        const source = isClinicRotation(rot) ? 'clinic' as const : 'rotation' as const;
        const b = { rotation: rot, startDate: isoDate(addDays(j.yearStart, st * 7)),
          endDate: isoDate(addDays(j.yearStart, (en + 1) * 7 - 1)), weeks: en - st + 1, source };
        blocks.push(b);
        counts[rot] = (counts[rot] || 0) + b.weeks;
        if (source === 'clinic') clinicWeeksOut.push({ startDate: b.startDate, endDate: b.endDate, weeks: b.weeks, days: j.myGroup?.days || undefined });
        st = en + 1;
      }
      for (const [rot, want] of Object.entries(j.wants)) {
        const placed = counts[rot] || 0;
        if (placed < want) {
          notices.push({ kind: 'missed-rotation', residentName: j.plan.name, rotation: rot, year: academicYear,
            message: `${j.plan.name} did not get all of ${rot} — only ${placed} of ${want} weeks could be placed; the other weeks are already filled.` });
        }
        const range = j.ranges[rot];
        if (range && placed > range.max) {
          notices.push({ kind: 'over-max', residentName: j.plan.name, rotation: rot, year: academicYear,
            message: `${j.plan.name}: "${rot}" was filled for ${placed} weeks — above its maximum of ${range.max} weeks. Lower the maximum or fill fewer weeks.` });
        }
      }
      if (!blocks.length) {
        notices.push({ kind: 'missed-rotation', residentName: j.plan.name, year: academicYear,
          message: `${j.plan.name} got no rotations filled in Year ${academicYear} — every week was already filled or nothing could be placed.` });
        continue;
      }
      for (const [rot, n] of Object.entries(counts)) j.plan.totalCounts[rot] = (j.plan.totalCounts[rot] || 0) + n;
      j.plan.years.push({ academicYear, pgy: j.pgy, startDate: isoDate(j.yearStart), counts,
        blocks, clinicWeeks: clinicWeeksOut, overridesApplied: [], fill: [] });
      noteSavedYear(j.uid, academicYear, counts,
        weekList.map((w, i) => (j.locked.weekMap.has(i) ? '' : w)));
    }
  };
  for (const academicYear of yearsToBuild) {
    const yearStart = yearStartOf(academicYear);
    for (const r of runResidents) {
      const startPgy = pgyOfJobRole(r.jobRoleName)!;
      const pgy = yearPgyOf(r, academicYear);
      const plan = getPlan(r);
      const myGroup = groupOf(String(r.id));
      const myOverrides = rules.overrides.filter((o) => String(o.userId) === String(r.id));
      const uid = String(r.id);

      if (opts.mode === 'rotations') {
        // Filling rotations: locked weeks are the 'block' drafts
        // already saved for this year (this run replaces the
        // 'rotation' and 'clinic' drafts). Only ticked rotations
        // are filled, exact totals, staggered inside
        // residents/week by finalizeRotationJobs (2026-12-29).
        const locked = await loadLockedYear(companyId, uid, academicYear, yearStart, ['block']);
        const ticked = (opts.rotations || []).map(String);
        const specOf = (rot: string): RotationFillSpec | undefined =>
          (opts.rotationSpecs || []).find((s) => s.rotation.toLowerCase() === rot.toLowerCase());
        const counts: Record<string, number> = {};
        const wants: Record<string, number> = {};
        const ranges: Record<string, { min: number; max: number }> = {};
        const allowed: Record<string, Set<number>> = {};
        let clinicPositions: number[] = [];
        let clinicNameUsed = '';
        // Clinic first: cadence positions are fixed.
        for (const rot of [...ticked.filter(isClinicRotation), ...ticked.filter((t) => !isClinicRotation(t))]) {
          const spec = specOf(rot);
          const specTargetsMe =
            !spec || ((spec.pgy === undefined || spec.pgy === pgy) &&
              (spec.residentIds === undefined || spec.residentIds.includes(uid)));
          if (!specTargetsMe) continue;
          if (isClinicRotation(rot)) {
            clinicNameUsed = rot;
            if (!myGroup) {
              if (spec && spec.weeks) {
                // Ungrouped clinic by spec: exact weeks inside the
                // spec window, staggered like any rotation.
                wants[rot] = spec.weeks;
                counts[rot] = spec.weeks;
                const win = new Set<number>();
                for (let i = 0; i < 52; i++) {
                  if (locked.weekMap.has(i)) continue;
                  if (weekInGroupWindow(addDays(yearStart, i * 7), spec.startDate || null, spec.endDate || null, spec.days || null)) win.add(i);
                }
                allowed[rot] = win;
                if (counts[rot] > win.size) counts[rot] = win.size;
              }
              continue;
            }
            const { positions, skippedOutOfWindow } = clinicPositionsForResident(myGroup, yearStart);
            if (skippedOutOfWindow > 0) {
              notices.push({
                kind: 'skipped-clinic-week', residentName: plan.name, rotation: rot, year: academicYear,
                message: `${plan.name}: ${skippedOutOfWindow} clinic week${skippedOutOfWindow === 1 ? '' : 's'} of clinic group "${myGroup.name}" fall outside the group's dates or days, so they were not placed.`,
              });
            }
            for (const pos of positions) {
              if (locked.weekMap.has(pos)) {
                notices.push({
                  kind: 'skipped-clinic-week', residentName: plan.name, rotation: rot, year: academicYear,
                  message: `${plan.name}: clinic week ${pos + 1} of clinic group "${myGroup.name}" was skipped — that week is already filled with ${locked.weekMap.get(pos)}.`,
                });
                continue;
              }
              clinicPositions.push(pos);
            }
            wants[rot] = clinicPositions.length;
            continue;
          }
          const inRules = rules.weeks[pgy]?.[rot] || rules.weeks[pgy]?.[Object.keys(rules.weeks[pgy] || {}).find((k) => k.toLowerCase() === rot.toLowerCase()) || ''];
          const range = inRules ? asRange(inRules) : { min: 0, max: 52 };
          let want = spec?.weeks ?? range.min;
          // ACGME maximums are hard caps in every autofill door.
          const saved = { ...savedOtherCounts(uid) };
          for (const [n, c] of Object.entries(locked.counts)) saved[n] = (saved[n] || 0) + c;
          const capRemaining = isNightFloatRotation(rot)
            ? Math.min(8, 16 - Object.entries(saved).filter(([n]) => isNightFloatRotation(n)).reduce((t, [, n]) => t + n, 0))
            : isIcuRotation(rot)
              ? 24 - Object.entries(saved).filter(([n]) => isIcuRotation(n)).reduce((t, [, n]) => t + n, 0)
              : rot.trim().toLowerCase() === 'vacation' || rot.trim().toLowerCase() === 'elective'
                ? 12 - (saved[rot] || 0)
                : 52;
          if (want > Math.max(0, capRemaining)) {
            notices.push({
              kind: 'unmet-minimum', residentName: plan.name, rotation: rot, year: academicYear,
              message: `${plan.name}: "${rot}" ${want} weeks would go beyond the ACGME maximum — only ${Math.max(0, capRemaining)} weeks can be filled for this resident. Lower the minimum.`,
            });
            want = Math.max(0, capRemaining);
          }
          if (!spec && want <= 0) continue;
          wants[rot] = want;
          ranges[rot] = range;
          counts[rot] = want;
          if (spec?.startDate || spec?.endDate) {
            const win = new Set<number>();
            for (let i = 0; i < 52; i++) {
              if (locked.weekMap.has(i) || clinicPositions.includes(i)) continue;
              if (weekInGroupWindow(addDays(yearStart, i * 7), spec.startDate || null, spec.endDate || null, spec.days || null)) win.add(i);
            }
            allowed[rot] = win;
            if (counts[rot] > win.size) counts[rot] = win.size;
          }
        }
        // Trim to the weeks actually free (locked + clinic fixed),
        // ticked order first — shortfalls are noticed in finalize.
        let room = 52 - locked.weekMap.size - clinicPositions.length;
        for (const rot of ticked) {
          if (!counts[rot]) continue;
          if (counts[rot] > room) counts[rot] = Math.max(0, room);
          room -= counts[rot];
        }
        rotationJobs.push({ plan, uid, pgy, counts, clinicPositions, clinicNameUsed,
          locked, allowed, wants, ranges, myGroup, yearStart });
        continue;
      }

      if (emptyPgys.has(pgy)) continue; // no min/max chosen — nothing drafted for this PGY
      // Filling the blocks: the min/max rules fill the whole year.
      // Clinic weeks come from the clinic group's cadence ONLY —
      // regardless of any clinic draft or published clinic shifts
      // (Deepika, 2026-12-28: full-year groups every 5th week were
      // counted as 2-3 clinic weeks because an earlier Filling
      // rotations draft locked most weeks, so Preview asked for
      // 8-9 extra weeks and cards said "No clinic weeks").
      // Rotation drafts already saved still COUNT toward min/max,
      // but their positions are not fixed: blocks re-staggers the
      // whole year inside residents/week (the rotations draft had
      // everyone on the same rotation the same weeks). Blocks
      // apply replaces that year's rotation/clinic/block drafts.
      const lockedRaw = await loadLockedYear(companyId, uid, academicYear, yearStart, ['rotation', 'clinic']);
      const lockedCounts: Record<string, number> = {};
      for (const [rot, n] of Object.entries(lockedRaw.counts)) {
        if (rot === clinicName || isClinicRotation(rot)) continue; // clinic from group, never draft
        lockedCounts[rot] = n;
      }
      const locked: LockedYear = {
        weekMap: new Map(), counts: lockedCounts,
        total: Object.values(lockedCounts).reduce((sum, n) => sum + n, 0),
      };
      const yearRanges: Record<string, Range> = {};
      for (const [rot, cell] of Object.entries(rules.weeks[pgy] || {})) {
        if (selected.has(rot.toLowerCase())) yearRanges[rot] = asRange(cell);
      }
      const { mins, maxes, applied } = effectiveYearRanges(yearRanges, myOverrides);
      // Clinic is its own pass, filled first; group members share one
      // cadence count. Clinic has NO min/max — its weeks come only
      // from the group's cadence.
      // No clinic group = no clinic weeks (clinic comes only from a
      // group's cadence) — never spread clinic to fill the year.
      let clinicFixed: number | undefined = myGroup ? undefined : 0;
      let clinicMin = 0;
      let clinicMax = myGroup ? 52 - locked.total : 0;
      let clinicPositions: number[] | null = myGroup ? null : [];
      let futureClinicMin = 0;
      if (myGroup) {
        if (!knownShiftTypes.has(clinicName.toLowerCase()) && !shiftTypeNames.some((n) => isClinicRotation(n))) {
          notices.push({
            kind: 'missed-rotation', residentName: plan.name, rotation: clinicName, year: academicYear,
            message: `${plan.name} is in clinic group "${myGroup.name}" but there is no Clinic shift type in this company — add a Clinic shift type first.`,
          });
          continue;
        }
        const { positions, skippedOutOfWindow } = clinicPositionsForResident(myGroup, yearStart);
        // Full cadence count from the group (10 or 11 for full-year
        // every-5th-week groups), whatever drafts/published shifts
        // exist. Extra weeks are then 52 - table - clinic: 1 for
        // clinic 10, 0 for clinic 11 (Deepika, 2026-12-28).
        clinicPositions = positions;
        clinicFixed = positions.length;
        clinicMin = clinicFixed;
        clinicMax = clinicFixed;
        if (skippedOutOfWindow > 0) {
          notices.push({
            kind: 'skipped-clinic-week', residentName: plan.name, rotation: clinicName, year: academicYear,
            message: `${plan.name}: ${skippedOutOfWindow} clinic week${skippedOutOfWindow === 1 ? '' : 's'} of clinic group "${myGroup.name}" fall outside the group's dates or days, so they were not placed.`,
          });
        }
        if (!singleYear) for (let y = academicYear + 1; y <= 3; y++) {
          futureClinicMin += clinicPositionsForResident(myGroup, yearStartOf(y)).positions.length;
        }
      }
      const futureMins: Record<string, number> = {};
      for (let y = singleYear ? 4 : academicYear + 1; y <= 3; y++) {
        const fpgy = nextPgy(pgy, y - academicYear);
        for (const [rot, cell] of Object.entries(rules.weeks[fpgy] || {})) {
          if (selected.has(rot.toLowerCase())) futureMins[rot] = (futureMins[rot] || 0) + asRange(cell).min;
        }
      }
      let filled: Awaited<ReturnType<typeof fillYearRanges>>;
      try {
        filled = fillYearRanges({
          mins, maxes,
          clinicMin, clinicMax, clinicFixed,
          academicYear,
          savedOther: singleYear ? {} : savedOtherCounts(uid),
          futureMins, futureClinicMin,
          lockedCounts: locked.counts, lockedTotal: locked.total,
          blockLengths: rules.blockLengths || {}, pgy,
          extraChoices: Object.fromEntries(Object.entries(opts.extraChoices || {})
            .filter(([k]) => k.startsWith(`${academicYear}|`))
            .map(([k, v]) => [k.slice(String(academicYear).length + 1), v])),
        });
      } catch (e: any) {
        const f = e as FillFailure & Error;
        const msg = f?.message || 'the year cannot be filled inside the min–max ranges.';
        notices.push({
          kind: 'unmet-minimum', residentName: plan.name, year: academicYear,
          message: `${plan.name} (${pgy}, Year ${academicYear}) could not be filled: ${msg}`,
        });
        if (f?.unmet) for (const u of f.unmet) notices.push({ kind: 'unmet-minimum', residentName: plan.name, year: academicYear, message: `${plan.name}: ${u}` });
        if (f?.emptyWeeks) notices.push({ kind: 'empty-weeks', residentName: plan.name, year: academicYear, message: `${plan.name}: ${f.emptyWeeks} week${f.emptyWeeks === 1 ? '' : 's'} were left empty — no rotation had room left to fill them.` });
        if (f?.overMax) for (const o of f.overMax) notices.push({ kind: 'over-max', residentName: plan.name, rotation: o.rotation, year: academicYear, message: `${plan.name}: "${o.rotation}" already has ${o.locked} filled weeks — above its maximum of ${o.max}. Lower the maximum or clear those filled weeks.` });
        continue;
      }
      // Pending extra weeks join the cohort (Deepika, 2026-12-29):
      // a B/C fix choice covers freed + extra weeks together; with
      // no fix needed the extra-week question is asked as before.
      const savedOther = singleYear ? {} : savedOtherCounts(uid);
      const hardMax: Record<string, number> = {};
      for (const rot of Object.keys(mins)) {
        const perYear = acgmePerYearCap(rot);
        let hard = perYear === null ? Infinity : perYear;
        if (isNightFloatRotation(rot)) hard = Math.min(hard, 16 - Object.entries(savedOther).filter(([n]) => isNightFloatRotation(n)).reduce((t, [, n]) => t + n, 0));
        if (isIcuRotation(rot)) hard = Math.min(hard, 24 - Object.entries(savedOther).filter(([n]) => isIcuRotation(n)).reduce((t, [, n]) => t + n, 0));
        if (/^vacation$/i.test(rot) || /^elective$/i.test(rot)) hard = Math.min(hard, 12 - (savedOther[rot] || 0));
        hardMax[rot] = Math.max(0, hard);
      }
      // Staggered cohort placement (Deepika, 2026-12-28): collect
      // every resident first, then assign blocks across the year
      // inside residents/week — never everyone at once.
      blockJobs.push({ plan, uid, pgy, filled, clinicPositions: clinicPositions || [],
        locked, applied, myGroup, yearStart, mins, maxes, hardMax });
    }
    finalizeBlockJobs(academicYear);
    finalizeRotationJobs(academicYear);
  }
  for (const g of overflowGroups.values()) {
    notices.push({
      kind: 'over-max', rotation: g.rotation, year: g.year,
      message: `${g.names.join(', ')} (${g.names.length} resident${g.names.length === 1 ? '' : 's'}, clinic ${g.clinicCount} weeks): ${g.rotation} +${g.extra} extra week${g.extra === 1 ? '' : 's'} above its maximum of ${g.max} — you chose it in Preview.`,
    });
  }

  // Collapse identical notice lines (the same split block flagged
  // once per chunk, the same clinic week skipped twice): the end
  // notification lists each impossible item once, with its reason.
  const dedupeNotices = (): void => {
    // Group identical uneven-block flags across residents into one
    // short line (the same 4+3 split flagged 17 times is spam).
    const flagGroups = new Map<string, { year: number; flag: string; names: string[] }>();
    for (let i = notices.length - 1; i >= 0; i--) {
      const n = notices[i];
      if ((n.kind !== 'uneven-block' && n.kind !== 'interrupted-block') || !n.residentName) continue;
      // Interrupted blocks differ only by starting week — group
      // them without the week number.
      const flag = n.message.slice(n.message.indexOf(': ') + 2).replace(/ starting week \d+/, '');
      const key = [n.kind, n.year, flag].join('|');
      let g = flagGroups.get(key);
      if (!g) { g = { year: n.year, flag, names: [] }; flagGroups.set(key, g); }
      if (!g.names.includes(n.residentName)) g.names.unshift(n.residentName);
      notices.splice(i, 1);
    }
    for (const g of flagGroups.values()) {
      notices.push({
        kind: 'uneven-block', year: g.year,
        message: g.names.length === 1
          ? `${g.names[0]} (Year ${g.year}): ${g.flag}`
          : `${g.names.length} residents (Year ${g.year}): ${g.flag}`,
      });
    }
    const seen = new Set<string>();
    for (let i = notices.length - 1; i >= 0; i--) {
      const n = notices[i];
      const key = [n.kind, n.residentName || '', n.year || '', n.rotation || '', n.message].join('|');
      if (seen.has(key)) notices.splice(i, 1);
      else seen.add(key);
    }
  };
  dedupeNotices();
  const extraQuestions = [...extraQuestionGroups.values()]
    .sort((a, b) => a.year - b.year || a.weeks - b.weeks)
    .map((g) => ({ year: g.year, weeks: g.weeks, residentCount: g.names.length, names: g.names,
      options: [...g.options.values()] }));
  const yearsBuilt = [...new Set(plans.flatMap((p) => p.years.map((y) => y.academicYear)))].sort();
  if (!plans.some((p) => p.years.length) && (extraQuestions.length || capacityQuestions.length) && !failures.length) {
    // Nothing built yet only because Preview must ask first.
    return { ok: true, failures: [], plans: [], allResidents: plans.map((p) => ({ userId: p.userId, name: p.name, startPgy: p.startPgy, clinicGroup: p.clinicGroup, yearsBuiltFor: [] as number[] })), notices, warnings, residents, residentCounts, yearsBuilt: [...new Set([...extraQuestions.map((q) => q.year), ...capacityQuestions.map((q) => q.year)])], yearsSkipped, extraQuestions, capacityQuestions, weeklyCounts, rotationTotals, appliedFixes };
  }
  if (!plans.some((p) => p.years.length)) {
    // Nothing could be built at all — the run failed, not just
    // flagged. The notices already name what was not possible.
    return { ok: false, failures: failures.length ? failures : ['Nothing could be built — see the notices for what was not possible.'], plans: [], allResidents: plans.map((p) => ({ userId: p.userId, name: p.name, startPgy: p.startPgy, clinicGroup: p.clinicGroup, yearsBuiltFor: p.years.map((y) => y.academicYear) })), notices, warnings, residents, residentCounts, yearsBuilt: [], yearsSkipped, extraQuestions, capacityQuestions, weeklyCounts, rotationTotals, appliedFixes };
  }
  // The 3-year picture (Deepika, 2026-12-10 — the three yearly
  // schedules together): caps (ICU 6 months, night float 4 months
  // total) are judged whenever they can be seen — this run's years
  // plus the drafts already saved for the other years. The cumulative
  // MINIMUMS (30 months clinical, 10 months outpatient, ...) are
  // judged only when the whole picture exists (all three years have
  // drafts or this run) — one year alone can legitimately have
  // 0 elective weeks. Caps and minimums are per resident, so they
  // are judged per resident against that resident's own totals. A
  // failure blocks only that resident's LAST built year and names it.
  for (const p of singleYear ? [] : plans) {
    if (!p.years.length) continue;
    const byYear = savedByResidentYear.get(p.userId) || new Map<number, { counts: Record<string, number>; weekList: string[] }>();
    const totals: Record<string, number> = { ...p.totalCounts };
    const perYearWeeks: string[][] = [];
    for (let y = 1; y <= 3; y++) {
      const entry = byYear.get(y);
      perYearWeeks.push(entry ? entry.weekList : []);
    }
    const allYearsHaveData = [1, 2, 3].every((y) => (byYear.get(y)?.weekList.length || 0) > 0);
    const icuTotal = Object.entries(totals).filter(([rot]) => isIcuRotation(rot)).reduce((s, [, w]) => s + w, 0);
    const nfTotal = Object.entries(totals).filter(([rot]) => isNightFloatRotation(rot)).reduce((s, [, w]) => s + w, 0);
    const dropLastYear = (reason: string): void => {
      const last = p.years[p.years.length - 1];
      if (!last) return;
      for (const [rot, n] of Object.entries(last.counts)) p.totalCounts[rot] = (p.totalCounts[rot] || 0) - n;
      const byYearMap = savedByResidentYear.get(p.userId);
      if (byYearMap) byYearMap.delete(last.academicYear);
      p.years.pop();
      notices.push({ kind: 'hard-rule', residentName: p.name, year: last.academicYear, message: `${p.name}: ${reason} Year ${last.academicYear} was not drafted.` });
    };
    if (icuTotal > 24) dropLastYear(`Critical care is ${icuTotal} weeks across the 3 years — at most 6 months (24 weeks) is allowed.`);
    else if (nfTotal > 16) dropLastYear(`Night float is ${nfTotal} weeks across the 3 years — at most 4 months (16 weeks) in total.`);
    else if (allYearsHaveData) {
      const cum = validatePlanAgainstHardRules(totals, 3, perYearWeeks);
      if (cum.length) dropLastYear(`The 3-year picture breaks a hard rule: ${cum.join(' ')}`);
    }
  }
  dedupeNotices();
  const finalYearsBuilt = [...new Set(plans.flatMap((p) => p.years.map((y) => y.academicYear)))].sort();
  const keptPlans = plans.filter((p) => p.years.length);
  return { ok: true, failures: [], plans: keptPlans, allResidents: plans.map((p) => ({ userId: p.userId, name: p.name, startPgy: p.startPgy, clinicGroup: p.clinicGroup, yearsBuiltFor: p.years.map((y) => y.academicYear) })), notices, warnings, residents, residentCounts, yearsBuilt: finalYearsBuilt, yearsSkipped, extraQuestions, capacityQuestions, weeklyCounts, rotationTotals, appliedFixes };
}

/** Clinic weeks already spoken for by each PGY's groups' cadences
 * (Deepika, 2026-12-10 — clinic has NO min/max, so the range check
 * judges the regular minimums against the weeks actually left). */
async function clinicPerPgy(companyId: string): Promise<Record<string, number>> {
  const groups = await loadClinicGroups(companyId);
  const residents = await companyResidents(companyId);
  const out: Record<string, number> = {};
  for (const g of groups) {
    if (g.cadenceWeeks == null) continue;
    const count = cadenceMaxClinicCount(g);
    for (const id of g.memberIds) {
      const r = residents.find((x: any) => String(x.id) === String(id));
      if (!r) continue;
      const p = pgyOfJobRole(r.jobRoleName)!;
      out[p] = Math.max(out[p] || 0, count);
    }
  }
  return out;
}

/** Weeks left per PGY after clinic (Deepika, 2026-12-27): 52 −
 * clinic cadence weeks = weeks left for Filling the blocks. */
async function weeksLeftPerPgy(companyId: string): Promise<Record<string, { clinic: number; left: number }>> {
  const clinic = await clinicPerPgy(companyId);
  const out: Record<string, { clinic: number; left: number }> = {};
  for (const pgy of PGYS) {
    const c = Math.max(0, Math.floor(Number(clinic[pgy]) || 0));
    out[pgy] = { clinic: c, left: 52 - c };
  }
  return out;
}

async function loadStoredNotices(companyId: string, academicYear?: number): Promise<{ academicYear: number; items: NoticeItem[] }[]> {
  const { rows } = await query(
    `SELECT academic_year AS "academicYear", items_json AS items
     FROM residency_draft_notices
     WHERE company_id = $1 AND ($2::int = 0 OR academic_year = $2)
     ORDER BY academic_year`,
    [companyId, academicYear || 0],
  );
  return rows.map((r: any) => ({ academicYear: Number(r.academicYear), items: Array.isArray(r.items) ? (r.items as NoticeItem[]) : [] }));
}

// GET /api/residency-rules — read rules + hard rules + shift types + residents (owner/scheduler).
router.get('/', requireRole('owner', 'scheduler'), async (req: Request, res: Response) => {
  try {
    const companyId = req.session.companyId!;
    const rules = await loadProgramRules(companyId);
    const shiftTypes = await companyShiftTypeNames(companyId);
    const residents = await companyResidents(companyId);
    const clinicGroups = await loadClinicGroups(companyId);
    const { rows: compRows } = await query('SELECT residency_program FROM companies WHERE id = $1', [companyId]);
    const residencyProgram = !!(compRows.length && compRows[0].residency_program);
    const { rows: draftYearRows } = await query(
      'SELECT DISTINCT academic_year AS "academicYear" FROM residency_draft_blocks WHERE company_id = $1 AND status = \'draft\' ORDER BY academic_year',
      [companyId],
    );
    res.json({
      hardRules: HARD_RULES,
      plainRules: rules.plainRules,
      conflicts: detectPlainRuleConflicts(rules.plainRules),
      // Min/max range violations (Deepika, 2026-12-10): notified
      // right away in the box and block autofill for the year until
      // fixed — they do not reject the save.
      rangeErrors: validateMinMaxRanges(rules.weeks, await clinicPerPgy(companyId)).map((r) => r.message),
      // Maximum-above-ACGME-maximum notifications (do not block).
      rangeWarnings: validateMinMaxWarnings(rules.weeks).map((r) => r.message),
      weeksLeft: await weeksLeftPerPgy(companyId),
      weeks: rules.weeks,
      // Block length per rotation (1, 2 or 4 weeks per block). Clinic
      // has NO min/max and NO block length here: clinic weeks come
      // only from a clinic group's cadence.
      blockLengths: rules.blockLengths || {},
      capacities: rules.capacities || {},
      selectedRotations: rules.selectedRotations || [],
      overrides: rules.overrides,
      clinicGroups,
      residencyProgram,
      draftYears: draftYearRows.map((r: any) => Number(r.academicYear)),
      // The end notification stays visible with the draft until the
      // draft is approved or discarded (Deepika, 2026-12-10).
      notices: await loadStoredNotices(companyId),
      // Residents per year, read live from the roster (Deepika,
      // 2026-12-10): adding or end-dating a resident moves these
      // counts at once — autofill builds one equal schedule per
      // resident in each year.
      residentCounts: countResidentsByPgy(residents),
      // Rules that need more residents than the year has, said
      // before autofill runs (e.g. a clinic group covering residents
      // who are no longer active).
      groupWarnings: clinicGroupWarnings(clinicGroups, residents),
      shiftTypes,
      residents: residents.map((r: any) => ({ id: String(r.id), name: String(r.name), pgy: pgyOfJobRole(r.jobRoleName) })),
      updatedAt: rules.updatedAt || null,
    });
  } catch (err) {
    console.error('[residency-rules] read failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// PUT /api/residency-rules — save rules (owner/scheduler; employees
// are rejected by requireRole).
router.put('/', requireRole('owner', 'scheduler'), async (req: Request, res: Response) => {
  try {
    const companyId = req.session.companyId!;
    const plainRules = String(req.body?.plainRules ?? '').slice(0, 20000);
    const weeks = (req.body?.weeks || {}) as WeeksTable;
    const blockLengths = (req.body?.blockLengths || {}) as Record<string, number>;
    const capacities = (req.body?.capacities || {}) as Record<string, number>;
    const selectedRotations: string[] = Array.isArray(req.body?.selectedRotations) ? req.body.selectedRotations.map(String) : [];
    const overrides = (req.body?.overrides || []) as RuleOverride[];
    if (typeof weeks !== 'object' || Array.isArray(weeks)) {
      res.status(400).json({ error: 'The weeks table was not sent correctly.' });
      return;
    }
    if (typeof blockLengths !== 'object' || Array.isArray(blockLengths)) {
      res.status(400).json({ error: 'The block lengths were not sent correctly.' });
      return;
    }
    // Clinic has NO min/max (Deepika, 2026-12-10): clinic weeks come
    // only from a clinic group's cadence. An old client sending clinic
    // weeks is told so plainly instead of silently storing them.
    const sentClinicWeeks = req.body?.clinicWeeks;
    if (sentClinicWeeks && typeof sentClinicWeeks === 'object') {
      const anySet = Object.values(sentClinicWeeks).some((v: any) => {
        const r = asRange(v as any);
        return r.min > 0 || r.max < 52;
      });
      if (anySet) {
        res.status(400).json({ error: 'Clinic has no min or max — clinic weeks come only from a clinic group\'s cadence. Set the cadence on the clinic group instead.' });
        return;
      }
    }
    const shiftTypes = await companyShiftTypeNames(companyId);
    const known = new Set(shiftTypes.map((s) => s.toLowerCase()));
    const errors = validateWeeksTable(weeks, shiftTypes);
    // Rotations are picked FIRST (Deepika, 2026-12-10): every selected
    // rotation must be a shift type of this company, and the weeks
    // table may only hold selected rotations.
    for (const sel of selectedRotations) {
      if (!known.has(sel.toLowerCase())) errors.push(`"${sel}" is not a shift type in this company — it cannot be selected.`);
    }
    const selectedSet = new Set(selectedRotations.map((s) => s.toLowerCase()));
    // Block lengths: 1, 2 or 4 weeks per block, only for selected rotations.
    const keptBlockLengths: Record<string, number> = {};
    for (const [key, len] of Object.entries(blockLengths)) {
      const n = Number(len);
      // Per-year keys "PGY-N|Rotation" (2026-12-28); plain legacy
      // rotation keys still accepted.
      const [maybePgy, ...rest] = key.split('|');
      const rot = rest.length ? rest.join('|') : key;
      if (rest.length && !PGYS.includes(maybePgy as any)) { errors.push(`"${key}" block length year must be PGY-1, PGY-2 or PGY-3.`); continue; }
      if (n !== 1 && n !== 2 && n !== 4) { errors.push(`"${rot}" block length must be 1, 2 or 4 weeks.`); continue; }
      if (!selectedSet.has(rot.toLowerCase())) { errors.push(`"${rot}" has a block length but is not selected — select it in the rotations for these rules.`); continue; }
      keptBlockLengths[key] = n;
    }
    const keptCapacities: Record<string, number> = {};
    for (const [key, val] of Object.entries(capacities)) {
      const n = Number(val);
      const [maybePgy, ...rest] = key.split('|');
      const rot = rest.length ? rest.join('|') : key;
      if (rest.length && !PGYS.includes(maybePgy as any)) { errors.push(`"${key}" residents/week year must be PGY-1, PGY-2 or PGY-3.`); continue; }
      if (!Number.isInteger(n) || n < 1 || n > 200) { errors.push(`"${rot}" residents/week must be a whole number from 1 to 200.`); continue; }
      if (!selectedSet.has(rot.toLowerCase())) continue;
      keptCapacities[key] = n;
    }
    if (!Array.isArray(overrides)) {
      errors.push('Overrides were not sent correctly.');
    } else {
      const residents = await companyResidents(companyId);
      const byId = new Map(residents.map((r: any) => [String(r.id), r]));
      const seen = new Set<string>();
      for (const o of overrides) {
        const key = `${o.userId}|${o.rotation}`;
        if (seen.has(key)) errors.push(`Two overrides for the same resident and rotation ("${o.rotation}") — keep one.`);
        seen.add(key);
        const resident = byId.get(String(o.userId));
        if (!resident) {
          errors.push(`An override names a resident who is not a PGY resident in this company.`);
          continue;
        }
        if (!shiftTypes.some((s) => s.toLowerCase() === String(o.rotation || '').toLowerCase())) {
          errors.push(`Override rotation "${o.rotation}" is not a shift type in this company.`);
          continue;
        }
        errors.push(...validateOverride(o, weeks, pgyOfJobRole(resident.jobRoleName)));
      }
    }
    if (errors.length) {
      res.status(400).json({ error: errors.join(' ') });
      return;
    }
    // Removing a rotation takes it out of THESE RULES only: its weeks
    // rows and overrides are cleared from the rules box (reported
    // back so the UI can say so) — the shift type itself and every
    // past schedule are untouched.
    const removedRotations: string[] = [];
    const keptWeeks: WeeksTable = {};
    for (const pgy of PGYS) {
      keptWeeks[pgy] = {};
      for (const [rot, cell] of Object.entries(weeks[pgy] || {})) {
        if (selectedSet.has(rot.toLowerCase())) keptWeeks[pgy][rot] = asRange(cell);
        else {
          const r = asRange(cell);
          if ((r.min > 0 || r.max < 52) && !removedRotations.includes(rot)) removedRotations.push(rot);
        }
      }
    }
    const keptOverrides = overrides.filter((o) => {
      if (selectedSet.has(String(o.rotation || '').toLowerCase())) return true;
      if (!removedRotations.includes(o.rotation)) removedRotations.push(o.rotation);
      return false;
    });
    await query(
      `INSERT INTO program_rules (company_id, plain_rules, weeks_json, block_lengths_json, selected_rotations_json, overrides_json, capacities_json, updated_by, updated_at)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8, now())
       ON CONFLICT (company_id) DO UPDATE
       SET plain_rules = EXCLUDED.plain_rules, weeks_json = EXCLUDED.weeks_json,
           block_lengths_json = EXCLUDED.block_lengths_json,
           selected_rotations_json = EXCLUDED.selected_rotations_json,
           overrides_json = EXCLUDED.overrides_json, capacities_json = EXCLUDED.capacities_json, updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
      [companyId, plainRules, JSON.stringify(keptWeeks), JSON.stringify(keptBlockLengths), JSON.stringify(selectedRotations), JSON.stringify(keptOverrides), JSON.stringify(keptCapacities), req.session.userId],
    );
    // Conflicting plain-words rules do NOT become active: they are saved
    // flagged as conflicting and autofill ignores them (autofill reads
    // only the validated weeks table). The save still succeeds so the
    // director can see and fix the flag — only weeks-table errors reject.
    // Range violations are flagged the same way.
    const conflicts = detectPlainRuleConflicts(plainRules);
    const rangeErrors = validateMinMaxRanges(keptWeeks, await clinicPerPgy(companyId)).map((r) => r.message);
    const rangeWarnings = validateMinMaxWarnings(keptWeeks).map((r) => r.message);
    res.json({ ok: true, conflicts, removedRotations, rangeErrors, rangeWarnings });
  } catch (err) {
    console.error('[residency-rules] save failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/residency-rules/check-conflicts — live check while typing
// (owner/scheduler). Same detector the save path runs server-side.
router.post('/check-conflicts', requireRole('owner', 'scheduler'), async (req: Request, res: Response) => {
  try {
    const companyId = req.session.companyId!;
    const plainRules = String(req.body?.plainRules ?? '').slice(0, 20000);
    const weeks = (req.body?.weeks || {}) as WeeksTable;
    const blockLengths = (req.body?.blockLengths || {}) as Record<string, number>;
    const selectedRotations: string[] = Array.isArray(req.body?.selectedRotations) ? req.body.selectedRotations.map(String) : [];
    const shiftTypes = await companyShiftTypeNames(companyId);
    const residents = await companyResidents(companyId);
    const clinicGroups = await loadClinicGroups(companyId);
    const selectedSet = new Set(selectedRotations.map((s) => s.toLowerCase()));
    const weeksErrors = [...validateWeeksTable(weeks, shiftTypes)];
    for (const [key, len] of Object.entries(blockLengths)) {
      const n = Number(len);
      const [maybePgy, ...rest] = key.split('|');
      const rot = rest.length ? rest.join('|') : key;
      if (rest.length && !PGYS.includes(maybePgy as any)) weeksErrors.push(`"${key}" block length year must be PGY-1, PGY-2 or PGY-3.`);
      else if (n !== 1 && n !== 2 && n !== 4) weeksErrors.push(`"${rot}" block length must be 1, 2 or 4 weeks.`);
      else if (!selectedSet.has(rot.toLowerCase())) weeksErrors.push(`"${rot}" has a block length but is not selected — select it in the rotations for these rules.`);
    }
    for (const pgy of PGYS) {
      for (const [rot, cell] of Object.entries(weeks[pgy] || {})) {
        const r = asRange(cell);
        if ((r.min > 0 || r.max < 52) && !selectedSet.has(rot.toLowerCase())) {
          weeksErrors.push(`"${rot}" has weeks set for ${pgy} but is not selected — select it in the rotations for these rules.`);
        }
      }
    }
    res.json({
      conflicts: detectPlainRuleConflicts(plainRules),
      weeksErrors,
      rangeErrors: validateMinMaxRanges(weeks, await clinicPerPgy(companyId)).map((r) => r.message),
      rangeWarnings: validateMinMaxWarnings(weeks).map((r) => r.message),
      weeksLeft: await weeksLeftPerPgy(companyId),
      groupWarnings: clinicGroupWarnings(clinicGroups, residents),
      residentCounts: countResidentsByPgy(residents),
    });
  } catch (err) {
    console.error('[residency-rules] check-conflicts failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

function parseAutofillBody(req: Request): { ok: boolean; error?: string; opts?: {
  startDate: string; endDate: string; mode: 'rotations' | 'blocks';
  years: number[]; rotations: string[]; rotationSpecs: RotationFillSpec[];
  extraChoices: Record<string, string>;
  fixChoices: Record<string, FlexFixChoice>;
} } {
  const startDate = String(req.body?.startDate || '');
  const endDate = String(req.body?.endDate || '');
  const mode = req.body?.mode === 'rotations' ? 'rotations' : 'blocks';
  const years = Array.isArray(req.body?.years)
    ? req.body.years.map((y: any) => Number(y)).filter((y: number) => Number.isInteger(y))
    : [Number(req.body?.academicYear || 1)];
  const rotations = Array.isArray(req.body?.rotations) ? req.body.rotations.map((r: any) => String(r)) : [];
  const rotationSpecs: RotationFillSpec[] = [];
  if (Array.isArray(req.body?.rotationSpecs)) {
    for (const s of req.body.rotationSpecs) {
      if (!s || typeof s.rotation !== 'string' || !s.rotation.trim()) return { ok: false, error: 'A rotation to fill needs a rotation name.' };
      const spec: RotationFillSpec = { rotation: String(s.rotation) };
      if (Array.isArray(s.residentIds)) spec.residentIds = s.residentIds.map((x: any) => String(x));
      if (typeof s.pgy === 'string' && PGYS.includes(s.pgy)) spec.pgy = s.pgy;
      if (typeof s.startDate === 'string' && s.startDate) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(s.startDate)) return { ok: false, error: `Rotation "${spec.rotation}": the start date must be a date like 2026-07-01.` };
        spec.startDate = s.startDate;
      }
      if (typeof s.endDate === 'string' && s.endDate) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(s.endDate)) return { ok: false, error: `Rotation "${spec.rotation}": the end date must be a date like 2027-06-30.` };
        spec.endDate = s.endDate;
      }
      if (spec.startDate && spec.endDate && spec.endDate < spec.startDate) return { ok: false, error: `Rotation "${spec.rotation}": the end date is before its start date.` };
      if (Array.isArray(s.days)) {
        if (s.days.some((d: any) => !Number.isInteger(d) || d < 0 || d > 6)) return { ok: false, error: `Rotation "${spec.rotation}": days must be days of the week (Sunday to Saturday).` };
        spec.days = s.days;
      }
      if (s.weeks !== undefined && s.weeks !== null) {
        const w = Number(s.weeks);
        if (!Number.isInteger(w) || w < 1 || w > 52) return { ok: false, error: `Rotation "${spec.rotation}": weeks must be a whole number from 1 to 52.` };
        spec.weeks = w;
      }
      rotationSpecs.push(spec);
    }
  }
  const extraChoices: Record<string, string> = {};
  if (req.body?.extraChoices && typeof req.body.extraChoices === 'object') {
    for (const [k, v] of Object.entries(req.body.extraChoices)) {
      if (/^[123]\|\d{1,2}$/.test(k) && typeof v === 'string' && v.trim()) extraChoices[k] = v.trim();
    }
  }
  const fixChoices: Record<string, FlexFixChoice> = {};
  if (req.body?.fixChoices && typeof req.body.fixChoices === 'object') {
    for (const [k, v] of Object.entries(req.body.fixChoices)) {
      if (!/^[123]\|.{1,120}$/.test(k) || !v || typeof v !== 'object') continue;
      const c = v as any;
      if (!['raise', 'lower', 'widen'].includes(c.option)) continue;
      const choice: FlexFixChoice = { option: c.option };
      if (c.capacity !== undefined) {
        const n = Number(c.capacity);
        if (!Number.isInteger(n) || n < 1 || n > 200) return { ok: false, error: 'Residents/week must be a whole number from 1 to 200.' };
        choice.capacity = n;
      }
      if (c.receivers !== undefined) {
        if (!Array.isArray(c.receivers) || c.receivers.length > 20
          || c.receivers.some((x: any) => typeof x !== 'string' || !x.trim())) {
          return { ok: false, error: 'Pick rotations for the freed weeks.' };
        }
        choice.receivers = c.receivers.map((x: string) => x.trim());
      }
      fixChoices[k] = choice;
    }
  }
  return { ok: true, opts: { startDate, endDate, mode, years, rotations, rotationSpecs, extraChoices, fixChoices } };
}

function previewResponse(result: Awaited<ReturnType<typeof buildPreview>>) {
  return {
    ok: true,
    academicYears: result.yearsBuilt,
    yearsBuilt: result.yearsBuilt,
    yearsSkipped: result.yearsSkipped,
    residentsBuilt: result.plans.length,
    allResidents: result.allResidents,
    residentCounts: result.residentCounts,
    notices: result.notices,
    extraQuestions: result.extraQuestions,
    capacityQuestions: result.capacityQuestions,
    weeklyCounts: result.weeklyCounts,
    rotationTotals: result.rotationTotals,
    appliedFixes: result.appliedFixes,
    // Maximum-above-ACGME-maximum notifications ride along with the
    // preview (they do not block the run).
    warnings: result.warnings,
    residents: result.plans.map((p) => ({
      userId: p.userId, name: p.name, startPgy: p.startPgy,
      clinicGroup: p.clinicGroup,
      totalCounts: p.totalCounts,
      years: p.years.map((y) => ({
        academicYear: y.academicYear, pgy: y.pgy, startDate: y.startDate,
        counts: y.counts, blocks: y.blocks, clinicWeeks: y.clinicWeeks, overridesApplied: y.overridesApplied,
        fill: y.fill,
      })),
    })),
  };
}

// POST /api/residency-rules/autofill/preview — draft preview, writes nothing.
// Body: startDate + endDate FIRST (the range the fill covers), mode
// ('rotations' | 'blocks'), years [1,2,3] or all three at once,
// rotations (ticked, rotations mode) + rotationSpecs.
router.post('/autofill/preview', requireRole('owner', 'scheduler'), async (req: Request, res: Response) => {
  try {
    const companyId = req.session.companyId!;
    const parsed = parseAutofillBody(req);
    if (!parsed.ok || !parsed.opts) { res.status(400).json({ error: parsed.error || 'The autofill request was not sent correctly.' }); return; }
    const result = await buildPreview(companyId, parsed.opts);
    if (!result.ok) {
      res.status(400).json({ ok: false, failures: result.failures, notices: result.notices, warnings: result.warnings, yearsSkipped: result.yearsSkipped });
      return;
    }
    // Conflicting plain-words rules are flagged inactive and ignored by
    // autofill — the preview runs on the validated weeks table only.
    const savedRules = await loadProgramRules(companyId);
    res.json({ ...previewResponse(result), ignoredConflicts: detectPlainRuleConflicts(savedRules.plainRules) });
  } catch (err) {
    console.error('[residency-rules] autofill preview failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/residency-rules/autofill/apply — write DRAFT blocks; never publishes.
// Rebuilding one year deletes and rewrites only that year's drafts of the
// same kind — the other years' drafts, and the other option's drafts in
// the same year (locked weeks), are untouched. The end notification is
// saved with the draft and stays visible until the draft is approved
// or discarded.
router.post('/autofill/apply', requireRole('owner', 'scheduler'), async (req: Request, res: Response) => {
  try {
    const companyId = req.session.companyId!;
    const parsed = parseAutofillBody(req);
    if (!parsed.ok || !parsed.opts) { res.status(400).json({ error: parsed.error || 'The autofill request was not sent correctly.' }); return; }
    const result = await buildPreview(companyId, parsed.opts);
    if (!result.ok) {
      res.status(400).json({ ok: false, failures: result.failures, notices: result.notices, warnings: result.warnings, yearsSkipped: result.yearsSkipped });
      return;
    }
    if (result.capacityQuestions.length) {
      res.status(400).json({ ok: false, failures: ['Raise residents/week or choose a fix in Preview first.'], notices: result.notices, warnings: result.warnings, yearsSkipped: result.yearsSkipped, capacityQuestions: result.capacityQuestions });
      return;
    }
    if (result.extraQuestions.length) {
      // She chooses extra weeks in Preview first (Deepika, 2026-12-28).
      res.status(400).json({ ok: false, failures: ['Choose where the extra weeks go in Preview first.'], notices: result.notices, warnings: result.warnings, yearsSkipped: result.yearsSkipped, extraQuestions: result.extraQuestions });
      return;
    }
    const mode = parsed.opts.mode;
    await withTransaction(async (tx) => {
      for (const year of result.yearsBuilt) {
        if (mode === 'rotations') {
          await tx.query(
            `DELETE FROM residency_draft_blocks WHERE company_id = $1 AND academic_year = $2 AND status = 'draft' AND source IN ('rotation','clinic')`,
            [companyId, year],
          );
        } else {
          // Blocks rebuilds the whole year staggered, clinic from
          // the group cadence: it replaces that year's rotation,
          // clinic and block drafts (never published shifts).
          await tx.query(
            `DELETE FROM residency_draft_blocks WHERE company_id = $1 AND academic_year = $2 AND status = 'draft' AND source IN ('block','rotation','clinic')`,
            [companyId, year],
          );
        }
        await tx.query(`DELETE FROM residency_draft_notices WHERE company_id = $1 AND academic_year = $2`, [companyId, year]);
      }
      for (const p of result.plans) {
        for (const y of p.years) {
          for (const b of y.blocks) {
            // Blocks apply replaced the year's drafts above, so
            // every preview block is written fresh (source block or
            // clinic); nothing is skipped or duplicated.
            await tx.query(
              `INSERT INTO residency_draft_blocks
               (company_id, user_id, rotation_name, pgy, start_date, end_date, weeks, academic_year, source, status)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'draft')`,
              [companyId, p.userId, b.rotation, y.pgy, b.startDate, b.endDate, b.weeks, y.academicYear, b.source],
            );
          }
        }
      }
      for (const year of result.yearsBuilt) {
        const items = result.notices.filter((n) => n.year === year);
        await tx.query(
          `INSERT INTO residency_draft_notices (company_id, academic_year, items_json)
           VALUES ($1, $2, $3::jsonb)
           ON CONFLICT (company_id, academic_year) DO UPDATE SET items_json = EXCLUDED.items_json, created_at = now()`,
          [companyId, year, JSON.stringify(items)],
        );
      }
    });
    const blockCount = result.plans.reduce((s, p) => s + p.years.reduce((a, y) => a + y.blocks.length, 0), 0);
    res.json({ ok: true, residents: result.plans.length, blocks: blockCount, academicYears: result.yearsBuilt, yearsBuilt: result.yearsBuilt, yearsSkipped: result.yearsSkipped, notices: result.notices, warnings: result.warnings, residentCounts: result.residentCounts });
  } catch (err) {
    console.error('[residency-rules] autofill apply failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// GET /api/residency-rules/autofill/notices — the saved end notifications
// (what was NOT possible), per year. ?academicYear= filters to one year.
router.get('/autofill/notices', requireRole('owner', 'scheduler'), async (req: Request, res: Response) => {
  try {
    const companyId = req.session.companyId!;
    const academicYear = Number(req.query?.academicYear || 0);
    res.json({ notices: await loadStoredNotices(companyId, academicYear || undefined) });
  } catch (err) {
    console.error('[residency-rules] notices failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// GET /api/residency-rules/clinic-groups — list clinic groups with members (owner/scheduler).
router.get('/clinic-groups', requireRole('owner', 'scheduler'), async (req: Request, res: Response) => {
  try {
    const companyId = req.session.companyId!;
    res.json({ clinicGroups: await loadClinicGroups(companyId) });
  } catch (err) {
    console.error('[residency-rules] clinic groups failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/residency-rules/clinic-groups — create a whole group in one
// go: pick the group name and several residents at once, with the
// group's cadence (every Nth week), dates (from-to) and days of the week.
// The AI Task/Email door creates groups through the same shared
// createClinicGroup() via the plan executor — one owner, one rule.
router.post('/clinic-groups', requireRole('owner', 'scheduler'), async (req: Request, res: Response) => {
  try {
    const companyId = req.session.companyId!;
    const name = String(req.body?.name || '');
    const memberIds = Array.isArray(req.body?.memberIds) ? req.body.memberIds.map(String) : [];
    const cadenceWeeks = req.body?.cadenceWeeks === undefined || req.body?.cadenceWeeks === null ? null : Number(req.body.cadenceWeeks);
    const startDate = typeof req.body?.startDate === 'string' && req.body.startDate ? req.body.startDate : null;
    const endDate = typeof req.body?.endDate === 'string' && req.body.endDate ? req.body.endDate : null;
    const days = Array.isArray(req.body?.days) ? req.body.days.map((d: any) => Number(d)) : null;
    const cadenceError = validateCadence(cadenceWeeks);
    if (cadenceError) { res.status(400).json({ error: cadenceError }); return; }
    const datesDaysError = validateGroupDatesDays({ startDate, endDate, days });
    if (datesDaysError) { res.status(400).json({ error: datesDaysError }); return; }
    try {
      const group = await createClinicGroup(companyId, name, memberIds, req.session.userId || null, cadenceWeeks, { startDate, endDate, days });
      res.json({ ok: true, clinicGroup: group });
    } catch (e: any) {
      res.status(400).json({ error: e?.message || 'Could not create the clinic group.' });
    }
  } catch (err) {
    console.error('[residency-rules] create clinic group failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// DELETE /api/residency-rules/clinic-groups/:id — remove a group.
router.delete('/clinic-groups/:id', requireRole('owner', 'scheduler'), async (req: Request, res: Response) => {
  try {
    const companyId = req.session.companyId!;
    const { rowCount } = await query(
      'DELETE FROM clinic_groups WHERE company_id = $1 AND id = $2',
      [companyId, req.params.id],
    );
    if (!rowCount) { res.status(404).json({ error: 'That clinic group was not found.' }); return; }
    res.json({ ok: true });
  } catch (err) {
    console.error('[residency-rules] delete clinic group failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// PUT /api/residency-rules/clinic-groups/:id — replace a group's
// members in one save: ticking adds, unticking removes. Cadence,
// dates and days can be changed in the same save.
router.put('/clinic-groups/:id', requireRole('owner', 'scheduler'), async (req: Request, res: Response) => {
  try {
    const companyId = req.session.companyId!;
    // No member list given (only cadence/dates/days changing): keep
    // the members the group already has (null = keep, in the util).
    const memberIds = Array.isArray(req.body?.memberIds) ? req.body.memberIds.map(String) : null;
    const hasCadence = req.body?.cadenceWeeks !== undefined;
    const cadenceWeeks = hasCadence ? (req.body.cadenceWeeks === null ? null : Number(req.body.cadenceWeeks)) : undefined;
    const opts: { startDate?: string | null; endDate?: string | null; days?: number[] | null } = {};
    if (req.body?.startDate !== undefined) opts.startDate = typeof req.body.startDate === 'string' && req.body.startDate ? req.body.startDate : null;
    if (req.body?.endDate !== undefined) opts.endDate = typeof req.body.endDate === 'string' && req.body.endDate ? req.body.endDate : null;
    if (req.body?.days !== undefined) opts.days = Array.isArray(req.body.days) ? req.body.days.map((d: any) => Number(d)) : null;
    try {
      const group = await updateClinicGroupMembers(companyId, req.params.id, memberIds, cadenceWeeks, Object.keys(opts).length ? opts : undefined);
      res.json({ ok: true, clinicGroup: group });
    } catch (e: any) {
      res.status(400).json({ error: e?.message || 'Could not save the clinic group.' });
    }
  } catch (err) {
    console.error('[residency-rules] update clinic group failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// GET /api/residency-rules/drafts — list draft blocks (owner/scheduler). ?academicYear= filters to one year.
router.get('/drafts', requireRole('owner', 'scheduler'), async (req: Request, res: Response) => {
  try {
    const companyId = req.session.companyId!;
    const academicYear = Number(req.query?.academicYear || 0);
    const { rows } = await query(
      `SELECT b.id, b.user_id AS "userId",
              TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')) AS "residentName",
              b.rotation_name AS "rotation", b.pgy, b.start_date::text AS "startDate",
              b.end_date::text AS "endDate", b.weeks, b.academic_year AS "academicYear", b.source, b.status
       FROM residency_draft_blocks b JOIN users u ON u.id = b.user_id
       WHERE b.company_id = $1 AND b.status = 'draft'
         AND ($2::int = 0 OR b.academic_year = $2)
       ORDER BY b.academic_year, "residentName", b.start_date`,
      [companyId, academicYear],
    );
    res.json({ drafts: rows });
  } catch (err) {
    console.error('[residency-rules] drafts failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// DELETE /api/residency-rules/drafts — clear draft blocks. ?academicYear= clears one year only.
// Clearing a year's drafts clears its end notification too (the notice
// stays visible with the draft until approved or discarded).
router.delete('/drafts', requireRole('owner', 'scheduler'), async (req: Request, res: Response) => {
  try {
    const companyId = req.session.companyId!;
    const academicYear = Number(req.query?.academicYear || 0);
    if (academicYear) {
      await query(`DELETE FROM residency_draft_blocks WHERE company_id = $1 AND academic_year = $2 AND status = 'draft'`, [companyId, academicYear]);
      await query(`DELETE FROM residency_draft_notices WHERE company_id = $1 AND academic_year = $2`, [companyId, academicYear]);
    } else {
      await query(`DELETE FROM residency_draft_blocks WHERE company_id = $1 AND status = 'draft'`, [companyId]);
      await query(`DELETE FROM residency_draft_notices WHERE company_id = $1`, [companyId]);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[residency-rules] clear drafts failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ---- Resident schedule page (Deepika, 2026-12-26) ----
// Separate page inside Quick Scheduling ("seperate pages for now"),
// connected to the main schedule on publish: draft blocks show marked
// draft on the Resident schedule page only (never in main views), and
// Approve & publish turns one academic year's draft blocks into real
// published shifts residents can see. Main rotations/targets/draft
// logic are untouched.

async function residencyProgramOn(companyId: string): Promise<boolean> {
  const { rows } = await query('SELECT residency_program FROM companies WHERE id = $1', [companyId]);
  return !!(rows.length && rows[0].residency_program);
}

// GET /api/residency-rules/schedule-page?from=&to= — everything the
// Resident schedule page renders (owner/scheduler, residency only).
// ?probe=1 answers only whether the page exists for this company
// (nav entry visibility). Published entries are the residents' real
// published shifts, so the page and the main schedule agree.
router.get('/schedule-page', requireRole('owner', 'scheduler'), async (req: Request, res: Response) => {
  try {
    const companyId = req.session.companyId!;
    const residencyProgram = await residencyProgramOn(companyId);
    if (String(req.query?.probe || '') === '1' || !residencyProgram) {
      res.json({ residencyProgram, shiftTypes: [], departments: [], residents: [], drafts: [], published: [], draftSummary: [] });
      return;
    }
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const from = dateRe.test(String(req.query?.from || '')) ? String(req.query!.from) : isoDate(new Date());
    const to = dateRe.test(String(req.query?.to || '')) ? String(req.query!.to) : isoDate(addDays(new Date(from + 'T12:00:00Z'), 370));
    const [types, depts, residents, drafts, published, summary] = await Promise.all([
      query(
        `SELECT st.id, st.name, st.start_time AS "startTime", st.end_time AS "endTime", st.color,
                COALESCE((SELECT json_agg(std.department_id) FROM shift_type_departments std WHERE std.shift_type_id = st.id), '[]') AS "departmentIds"
         FROM shift_types st WHERE st.company_id = $1 AND st.is_active = true ORDER BY st.sort_order, st.name`,
        [companyId],
      ),
      query('SELECT id, name FROM departments WHERE company_id = $1 ORDER BY name', [companyId]),
      companyResidents(companyId),
      query(
        `SELECT b.id, b.user_id AS "userId",
                TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')) AS "residentName",
                b.rotation_name AS "rotation", b.pgy, b.start_date::text AS "startDate",
                b.end_date::text AS "endDate", b.weeks, b.academic_year AS "academicYear", b.source
         FROM residency_draft_blocks b JOIN users u ON u.id = b.user_id
         WHERE b.company_id = $1 AND b.status = 'draft' AND b.start_date <= $3 AND b.end_date >= $2
         ORDER BY b.start_date, "residentName"`,
        [companyId, from, to],
      ),
      query(
        `SELECT s.user_id AS "userId",
                TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')) AS "residentName",
                st.name AS "rotation", s.date::text AS "date"
         FROM shifts s
         JOIN users u ON u.id = s.user_id
         JOIN shift_types st ON st.id = s.shift_type_id
         LEFT JOIN job_roles jr ON jr.id = u.job_role_id
         WHERE s.company_id = $1 AND s.published = true AND s.date BETWEEN $2 AND $3
           AND COALESCE(jr.name, u.job_role) ~* '^PGY-[123]$'
         ORDER BY s.date, "residentName"`,
        [companyId, from, to],
      ),
      query(
        `SELECT academic_year AS "academicYear", COUNT(*)::int AS blocks,
                COUNT(DISTINCT user_id)::int AS residents,
                COUNT(*) FILTER (WHERE source = 'clinic')::int AS "clinicBlocks",
                MIN(start_date)::text AS "firstDate", MAX(end_date)::text AS "lastDate"
         FROM residency_draft_blocks
         WHERE company_id = $1 AND status = 'draft'
         GROUP BY academic_year ORDER BY academic_year`,
        [companyId],
      ),
    ]);
    const deptRows = await query(
      'SELECT id, department_id AS "departmentId" FROM users WHERE company_id = $1',
      [companyId],
    );
    const deptByUser = new Map(deptRows.rows.map((r: any) => [r.id, r.departmentId]));
    res.json({
      residencyProgram,
      from, to,
      shiftTypes: types.rows,
      departments: depts.rows,
      residents: residents.map((u: any) => ({
        id: u.id, name: u.name, pgy: pgyOfJobRole(u.jobRoleName), departmentId: deptByUser.get(u.id) || null,
      })),
      drafts: drafts.rows,
      published: published.rows,
      draftSummary: summary.rows,
    });
  } catch (err) {
    console.error('[residency-rules] schedule-page failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/residency-rules/drafts/publish — Approve & publish one
// academic year's draft blocks (owner/scheduler, residency only).
// Each block becomes one published shift per day it covers; a clinic
// block covers only its clinic group's days of the week (all days
// when the group has none set). Existing shifts on the same
// person/date/type are published, never duplicated. The year's
// blocks are marked published and its end-of-fill notices cleared;
// other years' drafts are untouched. Publishing a year with no draft
// blocks left is refused, so a double tap cannot duplicate.
router.post('/drafts/publish', requireRole('owner', 'scheduler'), async (req: Request, res: Response) => {
  try {
    const companyId = req.session.companyId!;
    if (!(await residencyProgramOn(companyId))) {
      res.status(403).json({ error: 'The Resident schedule page is for residency programs only.' });
      return;
    }
    const academicYear = Number(req.body?.academicYear || 0);
    if (![1, 2, 3].includes(academicYear)) {
      res.status(400).json({ error: 'Pick which year to approve and publish (Year 1, 2 or 3).' });
      return;
    }
    const outcome = await withTransaction(async (tx) => {
      const { rows: blocks } = await tx.query(
        `SELECT id, user_id AS "userId", rotation_name AS "rotation", source,
                start_date::text AS "startDate", end_date::text AS "endDate"
         FROM residency_draft_blocks
         WHERE company_id = $1 AND academic_year = $2 AND status = 'draft'
         ORDER BY start_date FOR UPDATE`,
        [companyId, academicYear],
      );
      if (!blocks.length) return { error: `Year ${academicYear} has no draft blocks to publish.` };
      const { rows: typeRows } = await tx.query(
        'SELECT id, name FROM shift_types WHERE company_id = $1 AND is_active = true',
        [companyId],
      );
      const typeByName = new Map(typeRows.map((t: any) => [String(t.name).toLowerCase(), t.id]));
      const missing = [...new Set(blocks.map((b: any) => b.rotation).filter((n: string) => !typeByName.has(n.toLowerCase())))];
      if (missing.length) {
        return { error: `Nothing was published — these rotations have no shift type on the schedule: ${missing.join(', ')}.` };
      }
      // Clinic days of week per resident, from their clinic group.
      const { rows: dayRows } = await tx.query(
        `SELECT m.user_id AS "userId", g.days_json AS days
         FROM clinic_group_members m JOIN clinic_groups g ON g.id = m.group_id
         WHERE g.company_id = $1`,
        [companyId],
      );
      const clinicDays = new Map<string, number[] | null>();
      for (const r of dayRows) {
        if (!clinicDays.has(r.userId)) clinicDays.set(r.userId, Array.isArray(r.days) && r.days.length ? r.days : null);
      }
      let created = 0, alreadyThere = 0;
      const residentIds = new Set<string>();
      for (const b of blocks) {
        residentIds.add(b.userId);
        const typeId = typeByName.get(String(b.rotation).toLowerCase());
        const days = b.source === 'clinic' ? clinicDays.get(b.userId) : null;
        let d = new Date(b.startDate + 'T12:00:00Z');
        const end = new Date(b.endDate + 'T12:00:00Z');
        while (d <= end) {
          if (!days || days.includes(d.getUTCDay())) {
            const date = isoDate(d);
            const ins = await tx.query(
              `INSERT INTO shifts (id, company_id, user_id, shift_type_id, date, published, created_by)
               VALUES (gen_random_uuid(), $1, $2, $3, $4, true, $5)
               ON CONFLICT (company_id, user_id, date, shift_type_id) DO NOTHING
               RETURNING id`,
              [companyId, b.userId, typeId, date, req.session.userId || null],
            );
            if (ins.rows.length) created++;
            else {
              alreadyThere++;
              await tx.query(
                `UPDATE shifts SET published = true
                 WHERE company_id = $1 AND user_id = $2 AND date = $3 AND shift_type_id = $4`,
                [companyId, b.userId, date, typeId],
              );
            }
          }
          d = addDays(d, 1);
        }
      }
      await tx.query(
        `UPDATE residency_draft_blocks SET status = 'published', published_at = now(), published_by = $3
         WHERE company_id = $1 AND academic_year = $2 AND status = 'draft'`,
        [companyId, academicYear, req.session.userId || null],
      );
      await tx.query(
        'DELETE FROM residency_draft_notices WHERE company_id = $1 AND academic_year = $2',
        [companyId, academicYear],
      );
      return { blocks: blocks.length, residents: residentIds.size, shiftsCreated: created, shiftsAlreadyThere: alreadyThere };
    });
    if ((outcome as any).error) { res.status(400).json({ error: (outcome as any).error }); return; }
    res.json({ ok: true, academicYear, ...(outcome as any) });
  } catch (err) {
    console.error('[residency-rules] publish drafts failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

export { loadProgramRules, programRulesSummary };
export default router;
