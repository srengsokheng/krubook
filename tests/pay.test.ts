import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { DB } from '../server/db.ts';
import { createApp, createHolder } from '../server/app.ts';
import { addAccount, type User } from '../server/auth.ts';
import { approveMonth, markPaid, payLines, payOverview, unapprove } from '../server/services/pay.ts';
import { DEFAULT_LATE_RULE, lateCutPercent, lateDeduction, lateMinutes, payMonthOf, payPeriod, validLateRule } from '../shared/pay.ts';
import { cancelSession, completeSession, reopenSession } from '../server/services/plan.ts';
import { autoRecordTaught } from '../server/services/checkin.ts';
import { buildCheckinReminders } from '../server/services/reports.ts';

// Deterministic fixtures: sessions on fixed dates with known durations and rates.
process.env.KRUBOOK_TODAY = '2026-10-24';

let db: DB, u: User, dir: string, server: Server, base: string, cookie = '';
let classA: number, classB: number;

function session(cls: number, date: string, start: string, end: string, makeup = false) {
  return db.run(
    "INSERT INTO sessions (class_id, week, date, start_time, end_time, kind, status, original_date, is_makeup) VALUES (?, 1, ?, ?, ?, 'lecture', 'planned', ?, ?)",
    cls, date, start, end, date, makeup ? 1 : 0,
  ).id;
}
const taught = (id: number) => completeSession(db, u, id, { parts: [] });
const hourly = (amount: number, extra = '') => db.run(`INSERT INTO rates (owner_id, mode, amount, effective_from${extra ? ', class_id' : ''}) VALUES (?, 'hourly', ?, '2026-01-01'${extra ? `, ${extra}` : ''})`, u.id, amount).id;
async function call(method: string, path: string, body?: unknown) {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'krubook-pay-'));
  const holder = createHolder(join(dir, 'pay.sqlite'));
  db = holder.db;
  const id = addAccount(db, 'teacher@example.test', 'Teacher', 'teacher-pass-1');
  u = { id, email: 'teacher@example.test', name: 'Teacher', role: 'admin' };
  const course = db.run("INSERT INTO courses (owner_id, code, name) VALUES (?, 'C1', 'Course 1')", id).id;
  const term = db.run("INSERT INTO terms (owner_id, name, start_date, end_date) VALUES (?, 'T', '2026-09-01', '2027-01-31')", id).id;
  classA = db.run("INSERT INTO classes (term_id, course_id, teacher_id, code, start_date, status) VALUES (?, ?, ?, 'A1', '2026-09-01', 'active')", term, course, id).id;
  classB = db.run("INSERT INTO classes (term_id, course_id, teacher_id, code, start_date, status) VALUES (?, ?, ?, 'B1', '2026-09-01', 'active')", term, course, id).id;
  server = createApp(holder).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const r = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'teacher@example.test', password: 'teacher-pass-1' }) });
  cookie = r.headers.get('set-cookie')!.split(';')[0];
});
afterEach(() => { server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });

describe('teaching pay', () => {
  it('a 2-hour taught session at $10/hour earns $20', async () => {
    expect((await call('POST', '/rates', { mode: 'hourly', amount: 10, effectiveFrom: '2026-01-01' })).status).toBe(200);
    taught(session(classA, '2026-09-07', '13:00', '15:00'));
    const p = payOverview(db, u, '2026');
    expect(p.months).toHaveLength(1);
    expect(p.months[0]).toMatchObject({ month: '2026-09', taughtSessions: 1, taughtMinutes: 120, estimated: 20, approved: 0, paid: 0, total: 20 });
  });

  it('cancelled and unrecorded sessions earn nothing; make-up sessions are paid', () => {
    hourly(10);
    cancelSession(db, u, session(classA, '2026-09-08', '13:00', '15:00'), 'Rain');
    session(classA, '2026-09-09', '13:00', '15:00'); // in the past, never recorded
    taught(session(classA, '2026-09-10', '13:00', '14:00', true));
    const p = payOverview(db, u, '2026');
    expect(p.months.find((x) => x.month === '2026-09')).toMatchObject({ taughtSessions: 1, makeupSessions: 1, estimated: 10 });
    expect(p.unrecorded).toBe(1);
  });

  it('a class with a per-session rate uses it instead of the hourly default', () => {
    hourly(10);
    db.run("INSERT INTO rates (owner_id, class_id, mode, amount, effective_from) VALUES (?, ?, 'per_session', 25, '2026-01-01')", u.id, classB);
    taught(session(classA, '2026-09-07', '13:00', '15:00'));
    taught(session(classB, '2026-09-07', '16:00', '17:30'));
    expect(payLines(db, u, '2026-09-01', '2026-09-30').map((l) => l.amount)).toEqual([20, 25]);
    expect(payOverview(db, u, '2026').months[0].estimated).toBe(45);
  });

  it('monthly totals equal the sum of the underlying sessions and adjustments', () => {
    hourly(12.5);
    for (const [d, s, e] of [['2026-10-01', '13:00', '13:50'], ['2026-10-02', '13:00', '14:30'], ['2026-10-05', '08:00', '09:10']]) taught(session(classA, d, s, e));
    db.run("INSERT INTO pay_adjustments (owner_id, month, amount, note) VALUES (?, '2026-10', -2.5, 'late')", u.id);
    const lines = payLines(db, u, '2026-10-01', '2026-10-31');
    expect(lines.map((l) => l.amount)).toEqual([10.42, 18.75, 14.58]);
    expect(payOverview(db, u, '2026').months[0].estimated).toBe(Math.round((10.42 + 18.75 + 14.58 - 2.5) * 100) / 100);
  });

  it('approving freezes amounts: a later rate change does not alter approved earnings', async () => {
    const rate = hourly(10);
    taught(session(classA, '2026-09-07', '13:00', '15:00'));
    const st = (await call('POST', '/pay/statements', { month: '2026-09' })).body;
    expect(st).toMatchObject({ status: 'approved', sessions: 1, total: 20 });
    expect((await call('PUT', `/rates/${rate}`, { amount: 50 })).status).toBe(200);
    taught(session(classA, '2026-09-14', '13:00', '15:00'));
    expect(payOverview(db, u, '2026').months[0]).toMatchObject({ approved: 20, estimated: 100, total: 120 });
    expect(payLines(db, u, '2026-09-01', '2026-09-30').map((l) => [l.amount, l.statementStatus])).toEqual([[20, 'approved'], [100, null]]);
  });

  it('a session can be paid only once, and approving twice adds nothing', async () => {
    hourly(10);
    const s = session(classA, '2026-09-07', '13:00', '15:00');
    taught(s);
    expect((await call('POST', '/pay/statements', { month: '2026-09' })).status).toBe(200);
    expect((await call('POST', '/pay/statements', { month: '2026-09' })).status).toBe(409);
    expect(() => db.run('INSERT INTO pay_statement_lines (statement_id, session_id, minutes, amount) VALUES ((SELECT id FROM pay_statements), ?, 120, 20)', s)).toThrow(/UNIQUE/);
    expect(db.get('SELECT COUNT(*) AS n FROM pay_statement_lines')!.n).toBe(1);
  });

  it('approved records are protected and paid statements cannot be undone', async () => {
    hourly(10);
    const s = session(classA, '2026-09-07', '13:00', '15:00');
    taught(s);
    const adj = (await call('POST', '/pay/adjustments', { month: '2026-09', amount: 5, note: 'Invigilation' })).body.id;
    const st = approveMonth(db, u, '2026-09');
    expect(st.total).toBe(25);
    expect(() => reopenSession(db, u, s)).toThrow(/PAY_LOCKED/);
    expect(await call('POST', `/sessions/${s}/reopen`)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/approved pay statement/) } });
    expect((await call('PUT', `/pay/adjustments/${adj}`, { amount: 50 })).status).toBe(409);
    expect((await call('DELETE', `/pay/adjustments/${adj}`)).status).toBe(409);
    expect(markPaid(db, u, st.id, { paidOn: '2026-10-05' })).toMatchObject({ status: 'paid', paidAmount: 25 });
    expect((await call('POST', `/pay/statements/${st.id}/paid`, {})).status).toBe(409);
    expect(() => unapprove(db, u, st.id)).toThrow(/paid statement/);
    expect(() => db.run('DELETE FROM pay_statements WHERE id = ?', st.id)).toThrow(/PAY_PAID/);
    expect(payOverview(db, u, '2026').months[0]).toMatchObject({ paid: 25, approved: 0, estimated: 0, total: 25 });
  });

  it('undoing an unpaid approval returns its sessions and adjustments to estimates', () => {
    hourly(10);
    taught(session(classA, '2026-09-07', '13:00', '15:00'));
    db.run("INSERT INTO pay_adjustments (owner_id, month, amount, note) VALUES (?, '2026-09', 5, 'x')", u.id);
    unapprove(db, u, approveMonth(db, u, '2026-09').id);
    expect(payOverview(db, u, '2026').months[0]).toMatchObject({ estimated: 25, approved: 0 });
    expect(db.get('SELECT statement_id FROM pay_adjustments')!.statement_id).toBeNull();
  });

  it('refuses to approve unrated sessions, a future month or an invalid month', async () => {
    taught(session(classA, '2026-09-07', '13:00', '15:00'));
    expect((await call('POST', '/pay/statements', { month: '2026-09' })).status).toBe(422);
    expect((await call('POST', '/pay/statements', { month: '2026-12' })).status).toBe(422);
    expect((await call('POST', '/pay/statements', { month: '2026-13' })).status).toBe(422);
    expect(db.get('SELECT COUNT(*) AS n FROM pay_statements')!.n).toBe(0);
  });

  it('deactivated rates stop applying to estimates', async () => {
    const r = (await call('POST', '/rates', { mode: 'hourly', amount: 10, effectiveFrom: '2026-01-01' })).body.id;
    taught(session(classA, '2026-09-07', '13:00', '15:00'));
    expect((await call('PUT', `/rates/${r}`, { active: false })).status).toBe(200);
    expect(payOverview(db, u, '2026').months[0]).toMatchObject({ estimated: 0, unratedSessions: 1 });
  });

  it('validates rates and adjustments without saving partial records', async () => {
    const badRates = [
      { mode: 'hourly', amount: -1, effectiveFrom: '2026-01-01' },
      { mode: 'hourly', amount: '', effectiveFrom: '2026-01-01' },
      { mode: 'weekly', amount: 5, effectiveFrom: '2026-01-01' },
      { mode: 'hourly', amount: 5 },
      { mode: 'hourly', amount: 5, effectiveFrom: '2026-01-01', classId: classA, courseId: 1 },
    ];
    for (const bad of badRates) expect((await call('POST', '/rates', bad)).status).toBe(422);
    const badAdj = [
      { month: '2026-09', amount: 0, note: 'x' },
      { month: '2026-09', amount: 5, note: ' ' },
      { month: '2026-9', amount: 5, note: 'x' },
      { month: '2026-09', amount: 'abc', note: 'x' },
    ];
    for (const bad of badAdj) expect((await call('POST', '/pay/adjustments', bad)).status).toBe(422);
    expect(db.get('SELECT COUNT(*) AS n FROM rates')!.n).toBe(0);
    expect(db.get('SELECT COUNT(*) AS n FROM pay_adjustments')!.n).toBe(0);
    expect((await call('PUT', '/rates/999', { amount: 1 })).status).toBe(404);
    expect((await call('DELETE', '/pay/adjustments/999')).status).toBe(404);
  });

  it("pays only the teacher's own classes, even for an administrator", () => {
    hourly(10);
    const other = addAccount(db, 'other@example.test', 'Other', 'other-pass-12');
    const c = db.run("INSERT INTO classes (term_id, course_id, teacher_id, code, start_date) VALUES ((SELECT id FROM terms), (SELECT id FROM courses), ?, 'O1', '2026-09-01')", other).id;
    const s = session(c, '2026-09-07', '13:00', '15:00');
    db.run("INSERT INTO teaching_records (session_id, taught_on, minutes) VALUES (?, '2026-09-07', 120)", s);
    db.run("UPDATE sessions SET status = 'completed' WHERE id = ?", s);
    expect(payOverview(db, u, '2026').months).toHaveLength(0);
  });

  it('paginates the session lines with metadata', async () => {
    hourly(10);
    for (let d = 1; d <= 12; d++) taught(session(classA, `2026-09-${String(d).padStart(2, '0')}`, '13:00', '14:00'));
    const r = (await call('GET', '/pay/lines?year=2026&page=2&pageSize=10')).body;
    expect(r).toMatchObject({ total: 12, page: 2, pageSize: 10, pages: 2 });
    expect(r.items).toHaveLength(2);
    expect((await call('GET', '/pay/lines?pageSize=7')).status).toBe(400);
  });
});

describe('pay periods (16th of last month to 15th of this month by default)', () => {
  it('maps dates to pay months and pay months to date ranges, across the year end', () => {
    expect(payMonthOf('2026-08-15')).toBe('2026-08');
    expect(payMonthOf('2026-08-16')).toBe('2026-09');
    expect(payMonthOf('2026-09-15')).toBe('2026-09');
    expect(payMonthOf('2026-12-20')).toBe('2027-01');
    expect(payPeriod('2026-09')).toEqual({ from: '2026-08-16', to: '2026-09-15' });
    expect(payPeriod('2027-01')).toEqual({ from: '2026-12-16', to: '2027-01-15' });
    expect(payMonthOf('2026-08-16', 1)).toBe('2026-08');
    expect(payPeriod('2026-02', 1)).toEqual({ from: '2026-02-01', to: '2026-02-28' });
  });

  it('16 Aug – 15 Sep is September pay; 16 Sep starts October', () => {
    hourly(10);
    taught(session(classA, '2026-08-16', '13:00', '14:00'));
    taught(session(classA, '2026-09-15', '13:00', '15:00'));
    taught(session(classA, '2026-09-16', '13:00', '16:00'));
    const p = payOverview(db, u, '2026');
    expect(p.months.find((m) => m.month === '2026-09')).toMatchObject({ from: '2026-08-16', to: '2026-09-15', taughtSessions: 2, estimated: 30 });
    expect(p.months.find((m) => m.month === '2026-10')).toMatchObject({ from: '2026-09-16', to: '2026-10-15', taughtSessions: 1, estimated: 30 });
    expect(p.months.find((m) => m.month === '2026-08')).toBeUndefined();
  });

  it('approving September freezes exactly 16 Aug – 15 Sep, and each session only once', () => {
    hourly(10);
    taught(session(classA, '2026-08-20', '13:00', '14:00'));
    taught(session(classA, '2026-09-10', '13:00', '14:00'));
    const oct = session(classA, '2026-09-20', '13:00', '14:00');
    taught(oct);
    const st = approveMonth(db, u, '2026-09');
    expect(st).toMatchObject({ month: '2026-09', sessions: 2, total: 20 });
    expect(payLines(db, u, '2026-09-16', '2026-10-15').find((l) => l.sessionId === oct)?.statementId).toBeNull();
    expect(() => approveMonth(db, u, '2026-09')).toThrow(/Nothing new to approve/);
  });

  it('December teaching after the 15th is January pay of the next year', () => {
    hourly(10);
    process.env.KRUBOOK_TODAY = '2026-12-20';
    try {
      taught(session(classA, '2026-12-18', '13:00', '14:00'));
      expect(payOverview(db, u, '2026').months.find((m) => m.month === '2026-12')).toBeUndefined();
      expect(payOverview(db, u, '2027').months[0]).toMatchObject({ month: '2027-01', taughtSessions: 1, estimated: 10 });
      expect(approveMonth(db, u, '2027-01')).toMatchObject({ sessions: 1, total: 10 });
    } finally { process.env.KRUBOOK_TODAY = '2026-10-24'; }
  });

  it('a future pay month cannot be approved', () => {
    hourly(10);
    // Today is 24 Oct 2026, inside November pay (16 Oct – 15 Nov); December has not started.
    expect(() => approveMonth(db, u, '2026-12')).toThrow(/pay period has started/);
  });

  it('the start day is a setting; 1 means calendar months; it cannot change once months are approved', async () => {
    hourly(10);
    taught(session(classA, '2026-09-20', '13:00', '14:00'));
    expect((await call('GET', '/settings')).body.payPeriodStart).toBe(16);
    expect(payOverview(db, u, '2026').months[0].month).toBe('2026-10');
    expect((await call('PUT', '/settings', { payPeriodStart: 1 })).status).toBe(200);
    expect(payOverview(db, u, '2026').months[0]).toMatchObject({ month: '2026-09', from: '2026-09-01', to: '2026-09-30' });
    expect((await call('PUT', '/settings', { payPeriodStart: 29 })).status).toBe(422);
    approveMonth(db, u, '2026-09');
    expect((await call('PUT', '/settings', { payPeriodStart: 16 })).status).toBe(409);
    expect((await call('PUT', '/settings', { payPeriodStart: 1 })).status).toBe(200);
  });

  it('the session list for a pay month uses its period', async () => {
    hourly(10);
    taught(session(classA, '2026-08-31', '13:00', '14:00'));
    taught(session(classA, '2026-09-01', '13:00', '14:00'));
    taught(session(classA, '2026-09-30', '13:00', '14:00'));
    const r = await call('GET', '/pay/lines?month=2026-09');
    expect(r.body.items.map((l: any) => l.date).sort()).toEqual(['2026-08-31', '2026-09-01']);
  });
});

describe('teacher check-in and late arrivals', () => {
  it('lateness is minutes after the start; up to 10 min costs nothing, 11–29 cuts half, 30 or more cuts everything', () => {
    expect(lateMinutes('13:00', '13:12')).toBe(12);
    expect(lateMinutes('13:00', '12:55')).toBe(0);
    expect(lateMinutes('13:00', null)).toBe(0);
    const rule = DEFAULT_LATE_RULE;
    expect([0, 5, 10, 11, 29, 30, 90].map((m) => lateCutPercent(m, rule))).toEqual([0, 0, 0, 50, 50, 100, 100]);
    expect(lateDeduction(24, 15, rule)).toEqual({ percent: 50, amount: 12 });
    expect(lateDeduction(24, 45, rule)).toEqual({ percent: 100, amount: 24 });
    expect(lateDeduction(24, 45, { steps: [] })).toEqual({ percent: 0, amount: 0 });
    expect(validLateRule({ steps: [{ afterMinutes: 29, cutPercent: 100 }, { afterMinutes: 10, cutPercent: 50 }] })).toEqual(rule);
    expect(validLateRule({ steps: [{ afterMinutes: 10, cutPercent: 0 }] })).toBeNull();
    expect(validLateRule({ steps: [{ afterMinutes: 10, cutPercent: 50 }, { afterMinutes: 10, cutPercent: 60 }] })).toBeNull();
  });

  it('a check-in counts the session as worked; arriving late cuts it; an approved statement keeps the cut', async () => {
    hourly(12);
    const id = session(classA, '2026-10-20', '13:00', '15:00'); // $24 in full; no teaching record
    expect(payLines(db, u, '2026-10-01', '2026-10-31')).toHaveLength(0);
    expect((await call('POST', `/sessions/${id}/checkin`, { time: '13:15' })).body).toMatchObject({ time: '13:15', source: 'manual', late: 15, cutPercent: 50 });
    const [line] = payLines(db, u, '2026-10-01', '2026-10-31');
    expect(line).toMatchObject({ recorded: false, checkin: '13:15', late: 15, minutes: 120, deduction: 12, amount: 12 });
    expect(payOverview(db, u, '2026').unrecorded).toBe(0);
    expect(payOverview(db, u, '2026').months.find((m) => m.month === '2026-11')).toMatchObject({ lateSessions: 1, deductions: 12, estimated: 12 });

    approveMonth(db, u, '2026-11'); // 20 Oct falls in the November pay period (16 Oct – 15 Nov)
    // Changing the rule later does not touch the approved month, and the check-in is locked.
    expect((await call('PUT', '/settings', { lateRule: { steps: [] } })).status).toBe(200);
    expect(payLines(db, u, '2026-10-01', '2026-10-31')[0]).toMatchObject({ late: 15, deduction: 12, amount: 12, statementStatus: 'approved' });
    expect((await call('POST', `/sessions/${id}/checkin`, { time: '13:00' })).status).toBe(409);
    expect((await call('DELETE', `/sessions/${id}/checkin`)).status).toBe(409);
  });

  it('up to 10 minutes late is not cut; 30 or more leaves the session unpaid; the rule can be changed', async () => {
    hourly(12);
    const a = session(classA, '2026-10-19', '13:00', '15:00'), b = session(classA, '2026-10-20', '13:00', '15:00');
    taught(a); taught(b);
    await call('POST', `/sessions/${a}/checkin`, { time: '13:10' });
    await call('POST', `/sessions/${b}/checkin`, { time: '13:30' });
    expect(payLines(db, u, '2026-10-01', '2026-10-31').map((l) => [l.late, l.deduction, l.amount])).toEqual([[10, 0, 24], [30, 24, 0]]);
    expect((await call('PUT', '/settings', { lateRule: { steps: [{ afterMinutes: 5, cutPercent: 25 }] } })).status).toBe(200);
    expect(payLines(db, u, '2026-10-01', '2026-10-31').map((l) => l.amount)).toEqual([18, 18]);
    expect((await call('PUT', '/settings', { lateRule: { steps: [{ afterMinutes: 5, cutPercent: 150 }] } })).status).toBe(422);
  });

  it('expected pay is every scheduled session at full rate; holidays and cancellations are left out', () => {
    hourly(12);
    taught(session(classA, '2026-10-19', '13:00', '15:00'));        // worked
    session(classA, '2026-10-21', '13:00', '15:00');                 // past, not decided
    session(classA, '2026-10-26', '13:00', '14:00');                 // ahead
    cancelSession(db, u, session(classB, '2026-10-22', '13:00', '15:00'), 'holiday');
    const m = payOverview(db, u, '2026').months.find((x) => x.month === '2026-11')!;
    expect(m).toMatchObject({ scheduledSessions: 3, scheduledMinutes: 300, scheduledPay: 60, expectedTotal: 60, total: 24, expected: 12, plannedSessions: 1, forecast: 36 });
    db.run("INSERT INTO pay_adjustments (owner_id, month, amount, note) VALUES (?, '2026-11', 15, 'Invigilation')", u.id);
    expect(payOverview(db, u, '2026').months.find((x) => x.month === '2026-11')).toMatchObject({ scheduledPay: 60, adjustments: 15, expectedTotal: 75, total: 39, forecast: 51 });
  });

  it('a class checked in to but not yet marked taught counts as worked, not as still to come', async () => {
    hourly(12);
    const s = session(classA, '2026-10-24', '13:00', '14:00');      // today, not marked taught yet
    expect(payOverview(db, u, '2026').months.find((x) => x.month === '2026-11')).toMatchObject({ expected: 12, forecast: 12 });
    await call('POST', `/sessions/${s}/checkin`, { time: '13:45' });  // 45 minutes late: no pay
    expect(payOverview(db, u, '2026').months.find((x) => x.month === '2026-11')).toMatchObject({ expected: 0, total: 0, forecast: 0 });
  });

  it('tapping check-in works only on the day; typed times work for past sessions; future and cancelled sessions refuse', async () => {
    const todayId = session(classA, '2026-10-24', '13:00', '15:00');
    process.env.KRUBOOK_NOW_TIME = '13:03';
    try {
      expect((await call('POST', `/sessions/${todayId}/checkin`, {})).body).toMatchObject({ time: '13:03', source: 'tap', late: 3 });
    } finally { delete process.env.KRUBOOK_NOW_TIME; }
    const past = session(classA, '2026-10-20', '13:00', '15:00');
    expect((await call('POST', `/sessions/${past}/checkin`, {})).status).toBe(422);
    expect((await call('POST', `/sessions/${past}/checkin`, { time: '12:58' })).body).toMatchObject({ late: 0 });
    expect((await call('POST', `/sessions/${past}/checkin`, { time: '1pm' })).status).toBe(422);
    const future = session(classA, '2026-10-27', '13:00', '15:00');
    expect((await call('POST', `/sessions/${future}/checkin`, { time: '13:00' })).status).toBe(422);
    const cancelled = session(classB, '2026-10-21', '13:00', '15:00');
    cancelSession(db, u, cancelled, 'sick');
    expect((await call('POST', `/sessions/${cancelled}/checkin`, { time: '13:00' })).status).toBe(422);
    // A session you checked in to cannot be cancelled until the check-in is removed.
    expect((await call('POST', `/sessions/${past}/cancel`, { reason: 'x' })).status).toBe(409);
    expect((await call('DELETE', `/sessions/${past}/checkin`)).body).toMatchObject({ time: null });
  });
});

describe('check-in reminders, links, automatic records and payslips', () => {
  const enrol = (cls: number) => {
    const st = db.run("INSERT INTO students (owner_id, student_code, name_latin) VALUES (?, ?, 'Student')", u.id, `S${cls}-${Math.random()}`).id;
    return db.run("INSERT INTO enrollments (student_id, class_id, enrolled_on) VALUES (?, ?, '2026-09-01')", st, cls).id;
  };

  it('a reminder goes out shortly before an unchecked class, with a link that checks in only when pressed', async () => {
    process.env.KRUBOOK_PUBLIC_URL = 'https://kru.example';
    try {
      const id = session(classA, '2026-10-24', '13:00', '15:00');
      expect(buildCheckinReminders(db, u, '2026-10-24', '12:30')).toHaveLength(0);
      const [r] = buildCheckinReminders(db, u, '2026-10-24', '12:50');
      expect(r.text).toMatch(/^A1 starts at 13:00 — lecture[^.]*\. Tap to check in:\nhttps:\/\/kru\.example\/api\/checkin-link\//);
      const path = r.text.split('\n')[1].replace('https://kru.example/api', '');

      // Opening the link (or a link preview fetching it) only shows a button.
      const page = await fetch(base + path);
      expect(await page.text()).toContain('Check in now');
      expect(db.get('SELECT 1 FROM checkins WHERE session_id = ?', id)).toBeUndefined();
      // A wrong token is refused.
      expect((await fetch(base + path.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')), { method: 'POST' })).status).toBe(404);

      process.env.KRUBOOK_NOW_TIME = '12:58';
      const done = await fetch(base + path, { method: 'POST' });
      expect(await done.text()).toContain('Checked in at 12:58');
      expect(db.get('SELECT time, source FROM checkins WHERE session_id = ?', id)).toMatchObject({ time: '12:58', source: 'tap' });
      expect(buildCheckinReminders(db, u, '2026-10-24', '12:55')).toHaveLength(0); // already checked in
    } finally { delete process.env.KRUBOOK_PUBLIC_URL; delete process.env.KRUBOOK_NOW_TIME; }
  });

  it('a class you checked in to and took the roll call for is recorded as taught once it ends', async () => {
    const e = enrol(classA);
    const both = session(classA, '2026-10-24', '08:00', '09:30');
    const noRoll = session(classA, '2026-10-23', '08:00', '09:30');
    await call('POST', `/sessions/${both}/checkin`, { time: '08:00' });
    await call('POST', `/sessions/${noRoll}/checkin`, { time: '08:00' });
    await call('POST', '/sync', { ops: [{ opId: 'a', type: 'attendance', sessionId: both, enrollmentId: e, status: 'present', baseVersion: null }] });

    process.env.KRUBOOK_NOW_TIME = '09:00';
    try { expect(autoRecordTaught(db, u)).toEqual([]); } finally { delete process.env.KRUBOOK_NOW_TIME; }
    process.env.KRUBOOK_NOW_TIME = '09:30';
    try { expect(autoRecordTaught(db, u)).toEqual([both]); } finally { delete process.env.KRUBOOK_NOW_TIME; }
    expect(db.get('SELECT status FROM sessions WHERE id = ?', both)!.status).toBe('completed');
    expect(db.get('SELECT minutes, notes FROM teaching_records WHERE session_id = ?', both)).toMatchObject({ minutes: 90, notes: expect.stringContaining('automatically') });
    expect(db.get('SELECT status FROM sessions WHERE id = ?', noRoll)!.status).toBe('planned');

    expect((await call('PUT', '/settings', { autoRecordTaught: false })).status).toBe(200);
    await call('POST', '/sync', { ops: [{ opId: 'b', type: 'attendance', sessionId: noRoll, enrollmentId: e, status: 'present', baseVersion: null }] });
    expect(autoRecordTaught(db, u)).toEqual([]);
  });

  it('the payslip lists every session, holidays earn nothing, and a short payment shows the difference', async () => {
    hourly(12);
    const worked = session(classA, '2026-10-19', '13:00', '15:00');
    await call('POST', `/sessions/${worked}/checkin`, { time: '13:12' });          // 50% cut
    cancelSession(db, u, session(classA, '2026-10-29', '13:00', '15:00'), 'Coronation Day');
    session(classA, '2026-10-21', '13:00', '15:00');                               // past, not recorded
    db.run("INSERT INTO pay_adjustments (owner_id, month, amount, note) VALUES (?, '2026-11', 5, 'Invigilation')", u.id);
    const p = (await call('GET', '/pay/payslip/2026-11')).body;
    expect(p.rows.map((r: any) => [r.date, r.state, r.amount])).toEqual([['2026-10-19', 'worked', 12], ['2026-10-21', 'not recorded', 0], ['2026-10-29', 'not held', 0]]);
    expect(p.rows[2].reason).toBe('Coronation Day');
    expect(p.totals).toMatchObject({ expected: 53, lateCuts: 12, actual: 17, notHeld: 1, notRecorded: 1, paid: null, difference: null });

    const st = approveMonth(db, u, '2026-11');
    markPaid(db, u, st.id, { amount: 15 });
    expect((await call('GET', '/pay/payslip/2026-11')).body.totals).toMatchObject({ paid: 15, difference: -2 });
  });
});

describe('leave', () => {
  it('takes the chosen classes off: cancelled as leave, not expected or paid, listed as On leave', async () => {
    hourly(10);
    const a = session(classA, '2026-10-30', '13:00', '14:30');
    const b = session(classB, '2026-10-30', '14:45', '16:15');
    const c = session(classA, '2026-10-31', '13:00', '14:30');
    const before = payOverview(db, u, '2026').months.find((m: any) => m.month === '2026-11')!;
    const r = await call('POST', '/leave', { sessionIds: [a, b], reason: 'ខ្ញុំមានការប្រឡងថ្នាក់អនុបណ្ឌិត (Master)។ ' });
    expect(r.status).toBe(200);
    expect(r.body.marked.map((m: any) => m.code)).toEqual(['A1', 'B1']);
    expect(db.get('SELECT status, note FROM sessions WHERE id = ?', a)).toEqual({ status: 'cancelled', note: 'Leave: ខ្ញុំមានការប្រឡងថ្នាក់អនុបណ្ឌិត (Master)' });
    expect(db.get('SELECT status FROM sessions WHERE id = ?', c)!.status).toBe('planned');

    const after = payOverview(db, u, '2026').months.find((m: any) => m.month === '2026-11')!;
    expect(after.expectedTotal).toBe(before.expectedTotal - 30); // two 1.5 h classes at $10/h
    expect(after.breakdown.leave).toEqual({ sessions: 2, minutes: 180, pay: 30 });
    expect(after.breakdown.cancelled.sessions).toBe(0);

    // Already off: reported, not changed again. Restoring a class undoes the leave.
    expect((await call('POST', '/leave', { sessionIds: [a], reason: 'x' })).body).toMatchObject({ marked: [], skipped: [{ code: 'A1', reason: 'already off' }] });
    expect((await call('POST', `/sessions/${a}/restore`, {})).status).toBe(200);
    expect(payOverview(db, u, '2026').months.find((m: any) => m.month === '2026-11')!.breakdown.leave).toEqual({ sessions: 1, minutes: 90, pay: 15 });
    expect((await call('POST', '/leave', { sessionIds: [] })).status).toBe(422);
  });
});
