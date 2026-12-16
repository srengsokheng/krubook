import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { DB } from '../server/db.ts';
import { createApp, createHolder } from '../server/app.ts';
import { addAccount } from '../server/auth.ts';

let db: DB, dir: string, server: Server, base: string, cookie = '', term = 0, cpp = 0, web = 0;
const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const newClass = async (code: string, course: number) => (await call('POST', '/classes', { termId: term, courseId: course, code, startDate: '2026-11-16' })).body.id as number;
const setup = async (id: number) => (await call('GET', `/classes/${id}/gradebook`)).body.config;
const maxes = async (id: number) => Object.fromEntries((await setup(id)).components.map((c: any) => [c.key, c.max]));
/** The class's setup with midterm and attendance set to the given maximums. */
const withMidterm = async (id: number, mid: number, att: number) => {
  const c = await setup(id);
  return { targetTotal: c.targetTotal, passMark: c.passMark, labelPass: c.labelPass, labelFail: c.labelFail, attendanceRule: c.attendanceRule,
    components: c.components.map((x: any) => ({ ...x, max: x.key === 'midterm' ? mid : x.kind === 'attendance' ? att : x.max })) };
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'krubook-grading-'));
  const holder = createHolder(join(dir, 'g.sqlite'));
  db = holder.db;
  const me = addAccount(db, 'me@example.test', 'Me', 'me-pass-123');
  cpp = db.run("INSERT INTO courses (owner_id, code, name) VALUES (?, 'CPP', 'C++ Programming')", me).id;
  web = db.run("INSERT INTO courses (owner_id, code, name) VALUES (?, 'WBD1', 'Web Development I')", me).id;
  term = db.run("INSERT INTO terms (owner_id, name, start_date, end_date) VALUES (?, 'T', '2026-09-01', '2027-03-31')", me).id;
  server = createApp(holder).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const r = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'me@example.test', password: 'me-pass-123' }) });
  cookie = r.headers.get('set-cookie')!.split(';')[0]!;
});
afterEach(() => { server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });

describe('grading setup per course', () => {
  it('applies one class’s setup to the other classes of the same course only', async () => {
    const [a, b, c] = [await newClass('SY9', cpp), await newClass('SY11', cpp), await newClass('SY20', cpp)];
    const w = await newClass('SW33', web);
    db.run("UPDATE grade_configs SET status = 'finalized' WHERE class_id = ?", c);
    expect((await call('PUT', `/classes/${a}/grade-config`, await withMidterm(a, 25, 15))).status).toBe(200);
    const r = await call('POST', `/classes/${a}/grade-config/apply-to-course`, {});
    expect(r.body).toEqual({ updated: ['SY11'], skipped: [{ code: 'SY20', reason: 'gradebook is finalized' }] });
    expect(await maxes(b)).toMatchObject({ midterm: 25, attendance: 15 });
    expect((await setup(b)).status).toBe('active');
    expect(await maxes(c)).toMatchObject({ midterm: 20, attendance: 20 });
    expect(await maxes(w)).toMatchObject({ midterm: 20, attendance: 20 }); // another course
  });

  it('starts a new class with its course’s setup', async () => {
    const a = await newClass('SY9', cpp);
    await call('PUT', `/classes/${a}/grade-config`, await withMidterm(a, 25, 15));
    const b = await newClass('SY11', cpp);
    expect(await maxes(b)).toMatchObject({ midterm: 25, attendance: 15 });
    expect((await setup(b)).status).toBe('active');
    expect(await maxes(await newClass('SW33', web))).toMatchObject({ midterm: 20, attendance: 20 });
  });

  it('refuses a maximum below a mark already given, and keeps a total other than 100 as a draft', async () => {
    const a = await newClass('SW43', web);
    const st = db.run("INSERT INTO students (owner_id, student_code, name_latin) VALUES (1, 'S1', 'One')").id;
    const e = db.run("INSERT INTO enrollments (student_id, class_id, enrolled_on) VALUES (?, ?, '2026-11-16')", st, a).id;
    const mid = (await setup(a)).components.find((c: any) => c.key === 'midterm');
    db.run('INSERT INTO scores (enrollment_id, component_id, value) VALUES (?, ?, 18)', e, mid.id);
    const low = await call('PUT', `/classes/${a}/grade-config`, await withMidterm(a, 15, 25));
    expect(low.status).toBe(422);
    expect(low.body.error).toMatch(/Midterm cannot be out of 15: S1 already has 18/);
    const off = await call('PUT', `/classes/${a}/grade-config`, await withMidterm(a, 20, 15));
    expect(off.status).toBe(200);
    expect(off.body.check).toMatchObject({ valid: false, total: 95 });
    expect(off.body.config.status).toBe('draft');
  });

  it('with an attendance column in each half, each counts only its own half of the roll calls', async () => {
    db.run("UPDATE terms SET midterm_start = '2026-12-14', midterm_end = '2026-12-19' WHERE id = ?", term);
    const a = await newClass('SX30', web);
    const st = db.run("INSERT INTO students (owner_id, student_code, name_latin) VALUES (1, 'S1', 'One')").id;
    const e = db.run("INSERT INTO enrollments (student_id, class_id, enrolled_on) VALUES (?, ?, '2026-11-16')", st, a).id;
    const c = await setup(a);
    const att = c.components.find((x: any) => x.kind === 'attendance');
    const body = { targetTotal: c.targetTotal, passMark: c.passMark, labelPass: c.labelPass, labelFail: c.labelFail, attendanceRule: c.attendanceRule,
      components: [
        ...c.components.filter((x: any) => x.kind !== 'attendance' && x.name !== 'Final project'),
        { ...c.components.find((x: any) => x.name === 'Final project'), max: 40 },
        { ...att, name: 'Attendance (midterm)', key: 'attendance_midterm', max: 10 },
        { name: 'Attendance & activity', key: 'attendance_activity', max: 10, kind: 'attendance' },
      ] };
    const saved = await call('PUT', `/classes/${a}/grade-config`, body);
    expect(saved.status).toBe(200);
    expect(saved.body.check).toMatchObject({ valid: true, total: 100 });
    // Two roll calls before the midterm ends (present, absent), one after it (present).
    const roll = (date: string, status: string) => {
      const s = db.run("INSERT INTO sessions (class_id, week, date, start_time, end_time, kind, activity, status, original_date) VALUES (?, 1, ?, '17:45', '18:45', 'lecture', 'lesson', 'completed', ?)", a, date, date).id;
      db.run('INSERT INTO attendance (session_id, enrollment_id, status) VALUES (?, ?, ?)', s, e, status);
    };
    roll('2026-11-30', 'present'); roll('2026-12-01', 'absent'); roll('2026-12-21', 'present');
    const gb = (await call('GET', `/classes/${a}/gradebook`)).body;
    const comps = gb.config.components;
    const mid = comps.find((x: any) => x.name === 'Attendance (midterm)').id, fin = comps.find((x: any) => x.name === 'Attendance & activity').id;
    expect(gb.rows[0].values[mid]).toBe(5);    // 1 of 2 → half of 10
    expect(gb.rows[0].values[fin]).toBe(10);   // 1 of 1
    // The midterm one is capped at its maximum; the final one may go over.
    const r = await call('POST', '/sync', { ops: [
      { opId: 'm', type: 'score', enrollmentId: e, componentId: mid, value: 11, baseVersion: null },
      { opId: 'f', type: 'score', enrollmentId: e, componentId: fin, value: 12, baseVersion: null },
    ] });
    expect(r.body.results.map((x: any) => x.status)).toEqual(['error', 'applied']);
  });

  it('keeps the half a column was set to count towards', async () => {
    const a = await newClass('SW33', web);
    const c = await setup(a);
    const body = { targetTotal: c.targetTotal, passMark: c.passMark, labelPass: c.labelPass, labelFail: c.labelFail, attendanceRule: c.attendanceRule,
      components: c.components.map((x: any) => ({ ...x, half: x.key === 'lab_3' || x.key === 'lab3' ? 'midterm' : x.half })) };
    expect((await call('PUT', `/classes/${a}/grade-config`, body)).status).toBe(200);
    const saved = (await setup(a)).components;
    expect(saved.find((x: any) => x.key === 'lab_3' || x.key === 'lab3').half).toBe('midterm');
    expect(saved.find((x: any) => x.key === 'midterm').half).toBeNull();
  });

  it('accepts attendance & activity above its maximum (extra activity points), but no other column', async () => {
    const a = await newClass('SW33', web);
    const st = db.run("INSERT INTO students (owner_id, student_code, name_latin) VALUES (1, 'S1', 'One')").id;
    const e = db.run("INSERT INTO enrollments (student_id, class_id, enrolled_on) VALUES (?, ?, '2026-11-16')", st, a).id;
    const comps = (await setup(a)).components;
    const att = comps.find((c: any) => c.kind === 'attendance');
    const lab = comps.find((c: any) => c.key === 'lab_1' || c.key === 'lab1');
    const r = await call('POST', '/sync', { ops: [
      { opId: 'a', type: 'score', enrollmentId: e, componentId: att.id, value: 26, baseVersion: null },
      { opId: 'b', type: 'score', enrollmentId: e, componentId: lab.id, value: 6, baseVersion: null },
    ] });
    expect(r.body.results.map((x: any) => x.status)).toEqual(['applied', 'error']);
    expect(r.body.results[1].message).toMatch(/above the maximum of 5/);
    const row = (await call('GET', `/classes/${a}/gradebook`)).body.rows[0];
    expect(row.values[att.id]).toBe(26);
    // The grading setup can still be saved although one attendance mark is over its maximum.
    expect((await call('PUT', `/classes/${a}/grade-config`, await withMidterm(a, 20, 20))).status).toBe(200);
  });
});
