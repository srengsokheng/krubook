export type ComponentKind = 'manual' | 'attendance';

export type Half = 'midterm' | 'final';

export interface GradeComponent {
  id: number;
  key: string;
  name: string;
  max: number;
  kind: ComponentKind;
  position: number;
  /** Which half of the course the column counts towards; empty means it is worked out from the name. */
  half?: Half | null;
}

/**
 * The half a column belongs to: the one set in the grading setup, else from its name. LAB 1–2,
 * Midterm and Attendance (midterm) are the midterm half; LAB 3–4, Final and the attendance column
 * calculated from roll calls are the final half.
 */
export function halfOf(c: { key?: string; name: string; kind?: string; half?: Half | null }): Half | null {
  if (c.half === 'midterm' || c.half === 'final') return c.half;
  const s = `${c.key ?? ''} ${c.name}`.toLowerCase();
  if (/mid-?term/.test(s)) return 'midterm';
  if (/final/.test(s)) return 'final';
  const lab = s.match(/lab\s*_?(\d+)/);
  if (lab) return Number(lab[1]) <= 2 ? 'midterm' : 'final';
  if (c.kind === 'attendance') return 'final';
  return null;
}

export interface HalfTotals { midterm: { total: number; max: number }; final: { total: number; max: number } }

/** Midterm-half and final-half subtotals of one student's values (missing marks count as 0). */
export function halfTotals(components: GradeComponent[], values: Record<number, number | null | undefined>): HalfTotals {
  const out: HalfTotals = { midterm: { total: 0, max: 0 }, final: { total: 0, max: 0 } };
  for (const c of components) {
    const h = halfOf(c);
    if (!h) continue;
    out[h].max += c.max;
    out[h].total += values[c.id] ?? 0;
  }
  out.midterm.total = round2(out.midterm.total); out.final.total = round2(out.final.total);
  out.midterm.max = round2(out.midterm.max); out.final.max = round2(out.final.max);
  return out;
}

/** The columns in display order: the midterm half, then the final half, then any other column. */
export function columnsByHalf<T extends { key?: string; name: string; kind?: string; half?: Half | null; position: number }>(components: T[]): { midterm: T[]; final: T[]; other: T[] } {
  const sorted = [...components].sort((a, b) => a.position - b.position);
  return { midterm: sorted.filter((c) => halfOf(c) === 'midterm'), final: sorted.filter((c) => halfOf(c) === 'final'), other: sorted.filter((c) => !halfOf(c)) };
}

export interface AttendanceRule {
  /** Share of a present mark that a late arrival earns (0–1). */
  lateCredit: number;
  /** How excused absences count: removed from the count, counted as present, or as absent. */
  excused: 'exclude' | 'present' | 'absent';
}

export const DEFAULT_ATTENDANCE_RULE: AttendanceRule = { lateCredit: 0.5, excused: 'exclude' };

export interface GradeConfig {
  targetTotal: number;
  passMark: number;
  labelPass: string;
  labelFail: string;
  components: GradeComponent[];
  attendanceRule: AttendanceRule;
}

export const DEFAULT_COMPONENTS: Array<Omit<GradeComponent, 'id'>> = [
  { key: 'lab1', name: 'LAB 1', max: 5, kind: 'manual', position: 1 },
  { key: 'lab2', name: 'LAB 2', max: 5, kind: 'manual', position: 2 },
  { key: 'lab3', name: 'LAB 3', max: 5, kind: 'manual', position: 3 },
  { key: 'lab4', name: 'LAB 4', max: 5, kind: 'manual', position: 4 },
  { key: 'midterm', name: 'Midterm', max: 20, kind: 'manual', position: 5 },
  { key: 'final', name: 'Final project', max: 40, kind: 'manual', position: 6 },
  { key: 'attendance', name: 'Attendance & activity', max: 20, kind: 'attendance', position: 7 },
];

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface ConfigCheck {
  total: number;
  valid: boolean;
  errors: string[];
}

export function checkConfig(cfg: Pick<GradeConfig, 'targetTotal' | 'passMark' | 'components'>): ConfigCheck {
  const errors: string[] = [];
  const total = round2(cfg.components.reduce((s, c) => s + c.max, 0));
  if (!cfg.components.length) errors.push('Add at least one grade component.');
  for (const c of cfg.components) {
    if (!(c.max > 0)) errors.push(`${c.name}: maximum must be greater than 0.`);
    if (!c.name.trim()) errors.push('Every component needs a name.');
  }
  const keys = cfg.components.map((c) => c.key);
  if (new Set(keys).size !== keys.length) errors.push('Component keys must be unique.');
  // One column calculated from roll calls per half (midterm / final), or just one in all.
  const calc = cfg.components.filter((c) => c.kind === 'attendance');
  if (new Set(calc.map((c) => halfOf(c) ?? 'all')).size !== calc.length) errors.push('Only one component per half can be calculated from attendance.');
  if (total !== cfg.targetTotal) errors.push(`Maximum scores add up to ${total}, but the target total is ${cfg.targetTotal}. Adjust the maximums so they add up to ${cfg.targetTotal}.`);
  if (!(cfg.passMark > 0 && cfg.passMark <= cfg.targetTotal)) errors.push(`Pass mark must be between 0 and ${cfg.targetTotal}.`);
  return { total, valid: errors.length === 0, errors };
}

const KHMER_DIGITS = '០១២៣៤៥៦៧៨៩';

/**
 * Parses what a teacher types or pastes into a score cell.
 * Returns `null` for an empty cell (missing score), which is different from 0.
 */
export function parseScoreInput(raw: string): { ok: true; value: number | null } | { ok: false; error: string } {
  let s = raw.trim();
  if (s === '' || s === '-') return { ok: true, value: null };
  s = s.replace(/[០-៩]/g, (d) => String(KHMER_DIGITS.indexOf(d))).replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(s)) return { ok: false, error: `"${raw.trim()}" is not a number.` };
  return { ok: true, value: Number(s) };
}

/**
 * The highest mark a column accepts. Attendance & activity may go over its own maximum, so the
 * teacher can add activity points to help a student pass; the student's total still stops at the
 * class's target (normally 100). Every other column stops at its maximum.
 */
export function scoreLimit(kind: string | undefined | null, max: number, targetTotal: number, half?: Half | null): number {
  return kind === 'attendance' && half !== 'midterm' ? Math.max(max, targetTotal) : max;
}

export function validateScore(value: number, max: number): string | null {
  if (!Number.isFinite(value)) return 'Score must be a number.';
  if (value < 0) return 'Score cannot be negative.';
  if (value > max) return `Score ${value} is above the maximum of ${max}.`;
  if (Math.round(value * 100) !== value * 100) return 'Use at most two decimal places.';
  return null;
}

export type AttendanceMark = 'present' | 'late' | 'absent' | 'excused';

export interface AttendanceScore {
  score: number | null;
  counted: number;
  present: number;
  late: number;
  absent: number;
  excused: number;
  percent: number | null;
}

/**
 * Attendance points from marks on sessions that actually took place. Sessions without a mark are
 * not counted at all, so a forgotten roll call is never treated as an absence.
 */
export function attendanceScore(marks: AttendanceMark[], max: number, rule: AttendanceRule): AttendanceScore {
  const c = { present: 0, late: 0, absent: 0, excused: 0 };
  for (const m of marks) c[m]++;
  let earned = c.present + c.late * rule.lateCredit;
  let counted = c.present + c.late + c.absent;
  if (rule.excused === 'present') { earned += c.excused; counted += c.excused; }
  if (rule.excused === 'absent') counted += c.excused;
  const ratio = counted ? earned / counted : null;
  return { ...c, counted, score: ratio === null ? null : round2(ratio * max), percent: ratio === null ? null : round2(ratio * 100) };
}

export interface StudentResult {
  values: Record<number, number | null>;
  total: number;
  gradedMax: number;
  missing: number[];
  complete: boolean;
  result: 'pass' | 'fail' | 'incomplete';
  label: string;
  atRisk: boolean;
  riskReason: string | null;
}

/**
 * `scores` holds entered values per component id. For the attendance component, an entered value is
 * a manual override; otherwise the calculated attendance score is used. `attendance` is one score
 * for every calculated column, or one per column id (midterm and final halves counted separately).
 */
export function computeStudent(cfg: GradeConfig, scores: Record<number, number | null | undefined>, attendance: number | null | Record<number, number | null>): StudentResult {
  const values: Record<number, number | null> = {};
  const missing: number[] = [];
  let total = 0, gradedMax = 0;
  for (const c of cfg.components) {
    let v = scores[c.id];
    if ((v === undefined || v === null) && c.kind === 'attendance') v = attendance !== null && typeof attendance === 'object' ? attendance[c.id] ?? null : attendance;
    values[c.id] = v ?? null;
    if (v === undefined || v === null) missing.push(c.id);
    else { total += v; gradedMax += c.max; }
  }
  total = round2(Math.min(total, cfg.targetTotal));
  const complete = missing.length === 0;
  const remaining = cfg.components.filter((c) => missing.includes(c.id)).reduce((s, c) => s + c.max, 0);
  let result: StudentResult['result'] = 'incomplete';
  if (complete) result = total >= cfg.passMark ? 'pass' : 'fail';
  else if (total + remaining < cfg.passMark) result = 'fail';

  let atRisk = false, riskReason: string | null = null;
  if (result === 'fail') {
    atRisk = true;
    riskReason = complete ? `Total ${total} is below the pass mark of ${cfg.passMark}.` : `Cannot reach ${cfg.passMark} even with full marks on the remaining components.`;
  } else if (!complete && gradedMax > 0 && total / gradedMax < cfg.passMark / cfg.targetTotal) {
    atRisk = true;
    riskReason = `Scoring ${Math.floor((total / gradedMax) * 100)}% so far; the pass mark needs ${Math.round((cfg.passMark / cfg.targetTotal) * 100)}%.`;
  }
  const label = result === 'pass' ? cfg.labelPass : result === 'fail' ? cfg.labelFail : '';
  return { values, total, gradedMax, missing, complete, result, label, atRisk, riskReason };
}

export interface ClassStats {
  students: number;
  complete: number;
  average: number | null;
  passRate: number | null;
  highest: number | null;
  lowest: number | null;
  atRisk: number;
  missingCells: number;
}

export function classStats(results: StudentResult[]): ClassStats {
  const done = results.filter((r) => r.complete);
  const totals = done.map((r) => r.total);
  return {
    students: results.length,
    complete: done.length,
    average: totals.length ? round2(totals.reduce((a, b) => a + b, 0) / totals.length) : null,
    passRate: done.length ? round2((done.filter((r) => r.result === 'pass').length / done.length) * 100) : null,
    highest: totals.length ? Math.max(...totals) : null,
    lowest: totals.length ? Math.min(...totals) : null,
    atRisk: results.filter((r) => r.atRisk).length,
    missingCells: results.reduce((s, r) => s + r.missing.length, 0),
  };
}
