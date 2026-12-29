import { timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  Headers,
  Injectable,
  Module,
  OnModuleDestroy,
  Post,
  Put,
  Param,
  Body,
  Query,
  UnauthorizedException,
} from '@nestjs/common';

interface AttendanceInput {
  id?: number;
  employee_id: number;
  date: string;
  check_in?: string | null;
  check_out?: string | null;
  note?: string;
  source?: string;
  ip?: string | null;
  ip_status?: 'in_office' | 'outside' | 'exempt' | 'unchecked';
}

interface EmployeeForSummary {
  id: number;
  start_date?: string;
}

interface ApprovedLeave {
  employee_id: number;
  from_date: string;
  to_date: string;
  half: number;
  paid: number;
  tname: string;
}

interface AttendanceRow {
  id: number;
  employee_id: number;
  date: string;
  check_in: string | null;
  check_out: string | null;
  note: string;
  source: string;
  ip: string | null;
  ip_status: string;
  shift_id?: number | null;
  ot_hours?: number;
  worked_minutes?: number | null;
  review_status?: string;
  reviewed_by?: string | null;
  review_note?: string;
  reviewed_at?: string | null;
}

export interface ShiftRow {
  id: number;
  code: string;
  name: string;
  start_time: string;
  end_time: string;
  ot_end_time: string;
  early_minutes: number;
  enabled: number;
}

function parseHHMM(value: string, allow24 = false): number | null {
  if (allow24 && value === '24:00') return 1440;
  if (!validTime(value)) return null;
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
}

/** Offsets in minutes from work_date 00:00 for start, end and OT cutoff. */
export function shiftOffsets(shift: Pick<ShiftRow, 'start_time' | 'end_time' | 'ot_end_time'>) {
  const startOffset = parseHHMM(shift.start_time) ?? 0;
  const endRaw = parseHHMM(shift.end_time) ?? 0;
  const endOffset = endRaw <= startOffset ? endRaw + 1440 : endRaw;
  const dayOffset = Math.floor(endOffset / 1440);
  const otEndOffset = shift.ot_end_time === '24:00'
    ? (dayOffset + 1) * 1440
    : dayOffset * 1440 + (parseHHMM(shift.ot_end_time) ?? 0);
  return { startOffset, endOffset, otEndOffset };
}

export function validateShiftTimes(input: { start_time?: string; end_time?: string; ot_end_time?: string; early_minutes?: number }) {
  const startOffset = parseHHMM(String(input?.start_time || ''));
  const endRaw = parseHHMM(String(input?.end_time || ''));
  const otRaw = parseHHMM(String(input?.ot_end_time || ''), true);
  const early = input?.early_minutes == null ? 120 : Number(input.early_minutes);
  if (startOffset == null || endRaw == null || otRaw == null) throw new BadRequestException('Giờ ca không hợp lệ (HH:MM)');
  if (endRaw === startOffset) throw new BadRequestException('Giờ kết ca không được trùng giờ vào ca');
  if (!Number.isFinite(early) || early < 0 || early > 240) throw new BadRequestException('Biên quét sớm phải từ 0 đến 240 phút');
  const offsets = shiftOffsets({ start_time: input.start_time!, end_time: input.end_time!, ot_end_time: input.ot_end_time! });
  if (offsets.otEndOffset < offsets.endOffset || offsets.otEndOffset - offsets.endOffset > 720) {
    throw new BadRequestException('Giờ kết thúc tăng ca phải nằm sau giờ hết ca và cách không quá 12 giờ');
  }
  if (offsets.otEndOffset > startOffset + 1440 - early) {
    throw new BadRequestException('Khung nhận tăng ca vượt qua mốc mở quét của ca hôm sau');
  }
  return true;
}

/** Parse local 'YYYY-MM-DD HH:MM' into UTC epoch minutes (deterministic, timezone-independent). */
function epochMinutesLocal(value: string) {
  const [y, m, d] = value.slice(0, 10).split('-').map(Number);
  const [hh, mm] = value.slice(11, 16).split(':').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d, hh, mm) / 60000);
}

function validOccurredAt(value: string) {
  if (!/^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d$/.test(value)) return false;
  return validDate(value.slice(0, 10));
}

function addDaysISO(date: string, delta: number) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

interface ManualAttendanceRequest {
  id: number;
  employee_id: number;
  date: string;
  check_in: string | null;
  check_out: string | null;
  reason: string;
  status: string;
  decided_by: string | null;
  decision_note: string;
  created_at: string;
  updated_at: string;
}

interface ValidatedAttendance {
  employee_id: number;
  date: string;
  check_in: string | null;
  check_out: string | null;
  note: string;
  source: string;
  ip: string | null;
  ip_status: 'in_office' | 'outside' | 'exempt' | 'unchecked';
}

interface ServiceCallOptions {
  method?: 'GET' | 'POST';
  baseUrl?: string;
  timeoutEnv?: string;
  serviceName?: string;
  passThrough4xx?: boolean;
  body?: unknown;
}

const { callService } = require('../service-client') as {
  callService(path: string, options: ServiceCallOptions): Promise<unknown>;
};

function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validTime(value: string) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function positiveId(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new BadRequestException('Employee ID is invalid');
  return id;
}

function parseIds(value: string | undefined) {
  if (!value) return [];
  const ids = value.split(',').map((part) => positiveId(part.trim()));
  return [...new Set(ids)];
}

function monthRange(month: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new BadRequestException('Month must use YYYY-MM format');
  const [year, monthNumber] = month.split('-').map(Number);
  const lastDay = new Date(year, monthNumber, 0).getDate();
  return { from: `${month}-01`, to: `${month}-${String(lastDay).padStart(2, '0')}` };
}

function eachDay(from: string, to: string) {
  const days: string[] = [];
  const date = new Date(`${from}T00:00:00`);
  const format = (value: Date) => `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  while (format(date) <= to) {
    days.push(format(date));
    date.setDate(date.getDate() + 1);
  }
  return days;
}

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

function hoursBetween(start: string | null, end: string | null) {
  if (!start || !end) return null;
  const startMinutes = Number(start.slice(0, 2)) * 60 + Number(start.slice(3, 5));
  const endMinutes = Number(end.slice(0, 2)) * 60 + Number(end.slice(3, 5));
  return (endMinutes - startMinutes) / 60;
}

export function summarizeEmployee(
  employee: EmployeeForSummary,
  month: string,
  settings: Record<string, string>,
  holidayDates: Set<string>,
  attendance: AttendanceRow[],
  approvedLeaves: ApprovedLeave[],
  shiftsById?: Map<number, ShiftRow>,
) {
  const { from, to } = monthRange(month);
  const days = eachDay(from, to);
  const workdays = days.filter((date) => {
    const weekday = new Date(`${date}T00:00:00`).getDay();
    return !holidayDates.has(date) && weekday !== 0 && (weekday !== 6 || settings.work_saturday === '1');
  });
  const workdaySet = new Set(workdays);
  const attendanceByDate = new Map(attendance.map((row) => [row.date, row]));
  const leaveByDate = new Map<string, { frac: number; paid: boolean; type: string }>();

  approvedLeaves
    .filter((leave) => leave.employee_id === employee.id && leave.from_date <= to && leave.to_date >= from)
    .forEach((leave) => {
      const start = leave.from_date > from ? leave.from_date : from;
      const end = leave.to_date < to ? leave.to_date : to;
      eachDay(start, end).filter((date) => workdaySet.has(date)).forEach((date) => {
        leaveByDate.set(date, { frac: leave.half ? 0.5 : 1, paid: Boolean(leave.paid), type: leave.tname });
      });
    });

  const today = new Date();
  const todayString = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const startDate = employee.start_date || '';
  const summary = { std_days: workdays.length, present: 0, paid_leave: 0, unpaid_leave: 0, absent: 0, late: 0, missing_checkout: 0, ot_hours: 0 };
  const detail = days.map((date) => {
    const record = attendanceByDate.get(date) || null;
    const leave = leaveByDate.get(date) || null;
    const shift = record?.shift_id && shiftsById ? shiftsById.get(Number(record.shift_id)) : undefined;
    const otHours = record ? Number(record.ot_hours || 0) : 0;
    summary.ot_hours = round2(summary.ot_hours + otHours);
    const row: Record<string, unknown> = {
      date,
      dow: new Date(`${date}T00:00:00`).getDay(),
      workday: workdaySet.has(date),
      holiday: holidayDates.has(date),
      check_in: record ? record.check_in : null,
      check_out: record ? record.check_out : null,
      note: record ? record.note : '',
      source: record ? record.source : null,
      shift_id: record?.shift_id ?? null,
      shift_name: shift ? shift.name : '',
      ot_hours: otHours,
      leave,
      hours: null,
      status: '',
    };
    if (record) {
      row.hours = record.worked_minutes != null
        ? round2(Number(record.worked_minutes) / 60)
        : hoursBetween(record.check_in || null, record.check_out || null);
    }
    if (!row.workday) {
      row.status = row.holiday ? 'Ngày lễ' : (record && record.check_in ? 'Làm ngày nghỉ' : 'Nghỉ cuối tuần');
      return row;
    }
    if (startDate && date < startDate) {
      row.status = 'Chưa vào làm';
      return row;
    }
    let credit = 0;
    if (record && record.check_in) {
      if (record.check_out) credit = Number(row.hours) >= 4 ? 1 : 0.5;
      else {
        credit = 1;
        summary.missing_checkout++;
        row.missing = true;
      }
    }
    const leaveFraction = leave ? leave.frac : 0;
    const present = Math.min(credit, 1 - leaveFraction);
    row.credited_days = round2(present + (leave && leave.paid ? leaveFraction : 0));
    summary.present += present;
    if (leave) {
      if (leave.paid) summary.paid_leave += leaveFraction;
      else summary.unpaid_leave += leaveFraction;
    }
    const lateAfter = shift ? shift.start_time : settings.work_start;
    const graceMinutes = Math.max(0, Math.min(30, Number(settings.late_grace_minutes ?? 2) || 0));
    const [lateHour, lateMinute] = String(lateAfter || '00:00').split(':').map(Number);
    const lateCutoff = (Number(lateHour) || 0) * 60 + (Number(lateMinute) || 0) + graceMinutes;
    if (record && record.check_in && present > 0 && validTime(record.check_in)) {
      const [inHour, inMinute] = record.check_in.split(':').map(Number);
      if (inHour * 60 + inMinute > lateCutoff) {
        summary.late++;
        row.late = true;
      }
    }
    if (date < todayString) summary.absent += Math.max(0, 1 - present - leaveFraction);
    if (date > todayString && !leave && !record) row.status = '';
    else if (leave && present === 0) row.status = leave.paid ? `Nghỉ phép (${leave.type})` : 'Nghỉ không lương';
    else if (present > 0) row.status = row.missing ? 'Thiếu check-out' : (row.late ? 'Đi muộn' : 'Đi làm');
    else if (date < todayString) row.status = 'Vắng';
    return row;
  });

  summary.present = round2(summary.present);
  summary.paid_leave = round2(summary.paid_leave);
  summary.unpaid_leave = round2(summary.unpaid_leave);
  summary.absent = round2(summary.absent);
  return { summary, days: detail };
}

@Injectable()
export class AttendanceService implements OnModuleDestroy {
  private readonly db: DatabaseSync;

  constructor() {
    const file = process.env.ATTENDANCE_DB_FILE || path.join(__dirname, '..', 'data', 'attendance.db');
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS attendances (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL,
        date TEXT NOT NULL,
        check_in TEXT,
        check_out TEXT,
        note TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'web',
        ip TEXT,
        ip_status TEXT NOT NULL DEFAULT 'unchecked',
        review_status TEXT NOT NULL DEFAULT 'not_required',
        reviewed_by TEXT,
        review_note TEXT NOT NULL DEFAULT '',
        reviewed_at TEXT,
        UNIQUE (employee_id, date)
      );
      CREATE INDEX IF NOT EXISTS idx_att_date ON attendances(date);
      CREATE INDEX IF NOT EXISTS idx_att_employee_date ON attendances(employee_id, date);
      CREATE TABLE IF NOT EXISTS attendance_manual_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL,
        date TEXT NOT NULL,
        check_in TEXT NOT NULL,
        check_out TEXT,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        decided_by TEXT,
        decision_note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_manual_att_req_status ON attendance_manual_requests(status, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_manual_att_pending ON attendance_manual_requests(employee_id, date) WHERE status = 'pending';
      CREATE TABLE IF NOT EXISTS attendance_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL,
        date TEXT NOT NULL,
        time TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'kiosk',
        ip TEXT,
        ip_status TEXT NOT NULL DEFAULT 'unchecked',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        outside_shift INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_att_events_employee_date ON attendance_events(employee_id, date);
      CREATE TABLE IF NOT EXISTS shifts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        start_time TEXT NOT NULL,
        end_time TEXT NOT NULL,
        ot_end_time TEXT NOT NULL,
        early_minutes INTEGER NOT NULL DEFAULT 120,
        enabled INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS employee_default_shifts (
        employee_id INTEGER PRIMARY KEY,
        shift_id INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS employee_shift_overrides (
        employee_id INTEGER NOT NULL,
        work_date TEXT NOT NULL,
        shift_id INTEGER NOT NULL,
        PRIMARY KEY (employee_id, work_date)
      );
    `);
    try { this.db.exec("ALTER TABLE attendances ADD COLUMN ip TEXT"); } catch { /* already exists */ }
    try { this.db.exec("ALTER TABLE attendances ADD COLUMN ip_status TEXT NOT NULL DEFAULT 'unchecked'"); } catch { /* already exists */ }
    try { this.db.exec("ALTER TABLE attendances ADD COLUMN review_status TEXT NOT NULL DEFAULT 'not_required'"); } catch { /* already exists */ }
    try { this.db.exec("ALTER TABLE attendances ADD COLUMN reviewed_by TEXT"); } catch { /* already exists */ }
    try { this.db.exec("ALTER TABLE attendances ADD COLUMN review_note TEXT NOT NULL DEFAULT ''"); } catch { /* already exists */ }
    try { this.db.exec("ALTER TABLE attendances ADD COLUMN reviewed_at TEXT"); } catch { /* already exists */ }
    try { this.db.exec("ALTER TABLE attendances ADD COLUMN shift_id INTEGER"); } catch { /* already exists */ }
    try { this.db.exec("ALTER TABLE attendances ADD COLUMN ot_hours REAL NOT NULL DEFAULT 0"); } catch { /* already exists */ }
    try { this.db.exec("ALTER TABLE attendances ADD COLUMN worked_minutes INTEGER"); } catch { /* already exists */ }
    try { this.db.exec("ALTER TABLE attendance_events ADD COLUMN occurred_at TEXT"); } catch { /* already exists */ }
    try { this.db.exec("ALTER TABLE attendance_events ADD COLUMN work_date TEXT"); } catch { /* already exists */ }
    try { this.db.exec("ALTER TABLE attendance_events ADD COLUMN shift_id INTEGER"); } catch { /* already exists */ }
    try { this.db.exec("ALTER TABLE attendance_events ADD COLUMN outside_shift INTEGER NOT NULL DEFAULT 0"); } catch { /* already exists */ }
    this.db.exec("UPDATE attendance_events SET occurred_at = date || ' ' || time WHERE occurred_at IS NULL");
    this.db.exec('UPDATE attendance_events SET work_date = date WHERE work_date IS NULL');
    this.db.exec(`INSERT OR IGNORE INTO shifts(code, name, start_time, end_time, ot_end_time, early_minutes)
      VALUES ('HC', 'Hành chính', '08:00', '17:00', '24:00', 120), ('DEM', 'Ca đêm', '19:00', '05:00', '08:00', 120)`);
    this.backfillKioskEvents();
  }

  /**
   * Seed attendance_events from legacy kiosk attendances that were created before
   * the event log existed. Idempotent: keyed on (employee_id, date, time).
   * Without this, the next scan on an existing kiosk day would recompute
   * check_in/check_out from only the newly inserted events and lose the old pair.
   */
  private backfillKioskEvents() {
    const legacy = this.db.prepare(
      `SELECT employee_id, date, check_in, check_out, ip, ip_status
       FROM attendances
       WHERE source = 'kiosk' AND (check_in IS NOT NULL OR check_out IS NOT NULL)`,
    ).all() as Array<{
      employee_id: number; date: string; check_in: string | null; check_out: string | null;
      ip: string | null; ip_status: string;
    }>;
    if (!legacy.length) return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      let added = 0;
      for (const row of legacy) added += this.seedEventsForRow(row);
      this.db.exec('COMMIT');
      if (added) console.log(`[AttendanceService] Backfilled ${added} kiosk scan event(s) from legacy attendances`);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Insert missing events for one kiosk attendance row's check_in/check_out pair. */
  private seedEventsForRow(row: {
    employee_id: number; date: string; check_in: string | null; check_out: string | null;
    ip: string | null; ip_status: string;
  }) {
    const hasEvent = this.db.prepare(
      'SELECT 1 FROM attendance_events WHERE employee_id = ? AND date = ? AND time = ? LIMIT 1',
    );
    const insert = this.db.prepare(
      `INSERT INTO attendance_events(employee_id, date, time, source, ip, ip_status, occurred_at, work_date)
       VALUES (?, ?, ?, 'kiosk', ?, ?, ?, ?)`,
    );
    let added = 0;
    const times = [...new Set([row.check_in, row.check_out].filter((time): time is string => Boolean(time)))];
    for (const time of times) {
      if (!validTime(time) || hasEvent.get(row.employee_id, row.date, time)) continue;
      insert.run(row.employee_id, row.date, time, row.ip, row.ip_status, `${row.date} ${time}`, row.date);
      added++;
    }
    return added;
  }

  onModuleDestroy() {
    this.db.close();
  }

  getAttendance(employeeId: number, date: string): AttendanceRow | undefined {
    return this.db.prepare('SELECT * FROM attendances WHERE employee_id = ? AND date = ?')
      .get(employeeId, date) as AttendanceRow | undefined;
  }

  listAttendance(filters: {
    ids?: string;
    employee_ids?: string;
    employee_id?: string;
    from?: string;
    to?: string;
  }) {
    let sql = 'SELECT * FROM attendances WHERE 1=1';
    const args: Array<string | number> = [];
    if (filters.ids) {
      const ids = parseIds(filters.ids);
      if (!ids.length) return [];
      sql += ` AND id IN (${ids.map(() => '?').join(',')})`;
      args.push(...ids);
    }
    if (filters.employee_id) {
      sql += ' AND employee_id = ?';
      args.push(positiveId(filters.employee_id));
    }
    if (filters.employee_ids) {
      const ids = parseIds(filters.employee_ids);
      if (!ids.length) return [];
      sql += ` AND employee_id IN (${ids.map(() => '?').join(',')})`;
      args.push(...ids);
    }
    if (Boolean(filters.from) !== Boolean(filters.to)
      || (filters.from && !validDate(filters.from)) || (filters.to && !validDate(filters.to))
      || (filters.from && filters.to && filters.from > filters.to)) {
      throw new BadRequestException('Attendance date range is invalid');
    }
    if (filters.from && filters.to) {
      sql += ' AND date BETWEEN ? AND ?';
      args.push(filters.from, filters.to);
    }
    return this.db.prepare(`${sql} ORDER BY date, employee_id`).all(...args) as unknown as AttendanceRow[];
  }

  hasEmployeeAttendance(employeeId: number) {
    return Boolean(this.db.prepare('SELECT 1 FROM attendances WHERE employee_id = ? LIMIT 1').get(employeeId));
  }

  createManualRequest(input: { employee_id: number; date: string; check_in: string; check_out?: string | null; reason: string }) {
    if (!validDate(input.date) || input.date > new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' })) throw new BadRequestException('Manual attendance date is invalid');
    if (!validTime(input.check_in) || (input.check_out && !validTime(input.check_out))) throw new BadRequestException('Manual attendance time is invalid');
    if (input.check_out && input.check_out < input.check_in) throw new BadRequestException('Check-out must be after check-in');
    const reason = String(input.reason || '').trim().slice(0, 500);
    if (reason.length < 3) throw new BadRequestException('A reason is required');
    try {
      const result = this.db.prepare(`INSERT INTO attendance_manual_requests(employee_id, date, check_in, check_out, reason)
        VALUES (?, ?, ?, ?, ?)`).run(input.employee_id, input.date, input.check_in, input.check_out || null, reason);
      return this.getManualRequest(Number(result.lastInsertRowid));
    } catch (error) {
      if (String(error).includes('UNIQUE')) throw new BadRequestException('A pending manual attendance request already exists for this date');
      throw error;
    }
  }

  getManualRequest(id: number): ManualAttendanceRequest | undefined {
    return this.db.prepare('SELECT * FROM attendance_manual_requests WHERE id = ?').get(id) as ManualAttendanceRequest | undefined;
  }

  listManualRequests(employeeIds?: number[], status?: string) {
    let sql = 'SELECT * FROM attendance_manual_requests WHERE 1=1';
    const args: Array<string | number> = [];
    if (employeeIds) {
      if (!employeeIds.length) return [];
      sql += ` AND employee_id IN (${employeeIds.map(() => '?').join(',')})`;
      args.push(...employeeIds);
    }
    if (status) { if (!['pending', 'approved', 'rejected'].includes(status)) throw new BadRequestException('Request status is invalid'); sql += ' AND status = ?'; args.push(status); }
    return this.db.prepare(`${sql} ORDER BY id DESC`).all(...args) as unknown as ManualAttendanceRequest[];
  }

  decideManualRequest(id: number, status: 'approved' | 'rejected', decidedBy: string, note: string) {
    const request = this.getManualRequest(id);
    if (!request) return undefined;
    if (request.status !== 'pending') throw new BadRequestException('This request has already been decided');
    this.db.prepare(`UPDATE attendance_manual_requests SET status = ?, decided_by = ?, decision_note = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(status, decidedBy, String(note || '').slice(0, 300), id);
    return this.getManualRequest(id);
  }

  upsertAttendance(input: AttendanceInput) {
    const record = this.validateAttendance(input);
    const reviewStatus = input.source === 'manual-emergency' ? 'pending' : 'not_required';
    this.db.prepare(`INSERT INTO attendances(employee_id, date, check_in, check_out, note, source, ip, ip_status, review_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(employee_id, date) DO UPDATE SET check_in = excluded.check_in,
        check_out = excluded.check_out, note = excluded.note, source = excluded.source,
        ip = excluded.ip, ip_status = excluded.ip_status,
        review_status = CASE WHEN excluded.source = 'manual-emergency' THEN 'pending' ELSE attendances.review_status END`)
      .run(record.employee_id, record.date, record.check_in, record.check_out, record.note, record.source, record.ip, record.ip_status, reviewStatus);
    return { ok: true, attendance: this.getAttendance(record.employee_id, record.date) };
  }

  private shiftForWorkDate(employeeId: number, workDate: string): ShiftRow | undefined {
    const override = this.db.prepare(
      'SELECT s.* FROM employee_shift_overrides o JOIN shifts s ON s.id = o.shift_id WHERE o.employee_id = ? AND o.work_date = ?',
    ).get(employeeId, workDate) as ShiftRow | undefined;
    if (override) return Number(override.enabled) === 1 ? override : undefined;
    const def = this.db.prepare(
      'SELECT s.* FROM employee_default_shifts d JOIN shifts s ON s.id = d.shift_id WHERE d.employee_id = ?',
    ).get(employeeId) as ShiftRow | undefined;
    if (def) return Number(def.enabled) === 1 ? def : undefined;
    return this.db.prepare("SELECT * FROM shifts WHERE code = 'HC' AND enabled = 1").get() as unknown as ShiftRow | undefined;
  }

  /** Find the shift window containing a scan timestamp; yesterday's shift covers post-midnight scans. */
  private matchShiftForTimestamp(employeeId: number, occurredAt: string) {
    const calendarDate = occurredAt.slice(0, 10);
    const occAbs = epochMinutesLocal(occurredAt);
    const matches: Array<{ shift: ShiftRow; workDate: string; isOverride: number; dist: number }> = [];
    for (const workDate of [calendarDate, addDaysISO(calendarDate, -1)]) {
      const isOverride = this.db.prepare(
        'SELECT 1 FROM employee_shift_overrides WHERE employee_id = ? AND work_date = ?',
      ).get(employeeId, workDate) ? 1 : 0;
      const shift = this.shiftForWorkDate(employeeId, workDate);
      if (!shift) continue;
      const { startOffset, otEndOffset } = shiftOffsets(shift);
      const dayStartAbs = epochMinutesLocal(`${workDate} 00:00`);
      const windowStart = dayStartAbs + startOffset - Math.max(0, Number(shift.early_minutes) || 0);
      const windowEnd = dayStartAbs + otEndOffset;
      if (occAbs >= windowStart && occAbs <= windowEnd) {
        matches.push({ shift, workDate, isOverride, dist: Math.abs(occAbs - (dayStartAbs + startOffset)) });
      }
    }
    matches.sort((a, b) => (b.isOverride - a.isOverride) || (a.dist - b.dist));
    return matches[0] || null;
  }

  recordScanEvent(input: {
    employee_id: number; date: string; time: string; occurred_at?: string;
    source?: string; ip?: string | null; ip_status?: string; ot_min_minutes?: number;
  }) {
    const employeeId = positiveId(input?.employee_id);
    const occurredAt = input?.occurred_at ? String(input.occurred_at) : `${String(input?.date || '')} ${String(input?.time || '')}`;
    const source = String(input?.source || 'kiosk');
    const ip = input?.ip == null ? null : String(input.ip).slice(0, 80);
    const ipStatus = String(input?.ip_status || 'unchecked');
    if (!validOccurredAt(occurredAt)) throw new BadRequestException('Attendance timestamp is invalid');
    if (!['in_office', 'outside', 'exempt', 'unchecked'].includes(ipStatus)) throw new BadRequestException('Attendance IP status is invalid');
    const date = occurredAt.slice(0, 10);
    const time = occurredAt.slice(11, 16);
    const otMinMinutes = Number.isFinite(Number(input?.ot_min_minutes)) ? Math.max(0, Number(input?.ot_min_minutes)) : 30;

    const match = this.matchShiftForTimestamp(employeeId, occurredAt);
    if (!match) {
      // Ngoài khung ca: kiosk chạy xuyên suốt nên vẫn ghi vết lượt quét vào attendance_events,
      // nhưng KHÔNG đụng vào bảng attendances -> không tính công, không tính OT, không ảnh hưởng lương.
      this.db.prepare(`INSERT INTO attendance_events(employee_id, date, time, source, ip, ip_status, occurred_at, work_date, shift_id, outside_shift)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 1)`)
        .run(employeeId, date, time, source, ip, ipStatus, occurredAt, date);
      const existing = this.db.prepare('SELECT * FROM attendances WHERE employee_id = ? AND date = ?')
        .get(employeeId, date) as AttendanceRow | undefined;
      const outsideMessage = `Đã ghi nhận lượt quét ${time} ngoài khung ca (chỉ lưu vết, không tính công).`;
      return {
        ok: true, outside_shift: true, event_only: true, code: 'SCAN_OUTSIDE_SHIFT', message: outsideMessage,
        attendance: existing || null, scans: 1,
        ot_hours: Number(existing?.ot_hours || 0), shift: null, time,
      };
    }

    const workDate = match.workDate;
    this.db.prepare(`INSERT INTO attendance_events(employee_id, date, time, source, ip, ip_status, occurred_at, work_date, shift_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(employeeId, occurredAt.slice(0, 10), occurredAt.slice(11, 16), source, ip, ipStatus, occurredAt, workDate, match.shift.id);

    const existing = this.db.prepare('SELECT * FROM attendances WHERE employee_id = ? AND date = ?')
      .get(employeeId, workDate) as AttendanceRow | undefined;
    // Seed legacy kiosk rows not yet migrated to shift-bound events so their hours survive.
    if (existing && existing.source === 'kiosk' && existing.shift_id == null) this.seedEventsForRow(existing);

    const rows = this.db.prepare(
      `SELECT occurred_at, ip, ip_status FROM attendance_events
       WHERE employee_id = ? AND work_date = ? AND (shift_id = ? OR shift_id IS NULL)
         AND COALESCE(outside_shift, 0) = 0
       ORDER BY occurred_at, id`,
    ).all(employeeId, workDate, match.shift.id) as Array<{ occurred_at: string; ip: string | null; ip_status: string }>;

    if (existing && existing.source !== 'kiosk') {
      return { ok: true, attendance: existing, event_only: true, scans: rows.length, ot_hours: Number(existing.ot_hours || 0), shift: match.shift };
    }

    const first = rows[0].occurred_at;
    const lastRow = rows[rows.length - 1];
    const last = lastRow.occurred_at;
    const checkIn = first.slice(11, 16);
    const checkOut = rows.length > 1 ? last.slice(11, 16) : null;
    const workedMinutes = checkOut ? Math.max(0, Math.round(epochMinutesLocal(last) - epochMinutesLocal(first))) : null;

    const { endOffset, otEndOffset } = shiftOffsets(match.shift);
    const dayStartAbs = epochMinutesLocal(`${workDate} 00:00`);
    const lastAbs = epochMinutesLocal(last);
    const otRaw = checkOut ? Math.max(0, Math.min(lastAbs, dayStartAbs + otEndOffset) - (dayStartAbs + endOffset)) : 0;
    const otMinutes = otRaw > 0 && otRaw >= otMinMinutes ? Math.floor(otRaw / 30) * 30 : 0;
    const otHours = otMinutes / 60;

    this.db.prepare(`INSERT INTO attendances(employee_id, date, check_in, check_out, note, source, ip, ip_status, review_status, shift_id, ot_hours, worked_minutes)
      VALUES (?, ?, ?, ?, '', 'kiosk', ?, ?, 'not_required', ?, ?, ?)
      ON CONFLICT(employee_id, date) DO UPDATE SET check_in = excluded.check_in,
        check_out = excluded.check_out, source = 'kiosk', ip = excluded.ip,
        ip_status = excluded.ip_status, shift_id = excluded.shift_id,
        ot_hours = excluded.ot_hours, worked_minutes = excluded.worked_minutes`)
      .run(employeeId, workDate, checkIn, checkOut, lastRow.ip, lastRow.ip_status, match.shift.id, otHours, workedMinutes);
    return { ok: true, attendance: this.getAttendance(employeeId, workDate), scans: rows.length, ot_hours: otHours, shift: match.shift };
  }

  listShifts(): ShiftRow[] {
    return this.db.prepare('SELECT * FROM shifts ORDER BY id').all() as unknown as ShiftRow[];
  }

  updateShift(id: number, input: { name?: string; start_time?: string; end_time?: string; ot_end_time?: string; early_minutes?: number; enabled?: number | boolean }) {
    const current = this.db.prepare('SELECT * FROM shifts WHERE id = ?').get(positiveId(id)) as ShiftRow | undefined;
    if (!current) throw new BadRequestException('Shift not found');
    const next = {
      name: String(input?.name ?? current.name).trim().slice(0, 80) || current.name,
      start_time: String(input?.start_time ?? current.start_time),
      end_time: String(input?.end_time ?? current.end_time),
      ot_end_time: String(input?.ot_end_time ?? current.ot_end_time),
      early_minutes: input?.early_minutes != null ? Number(input.early_minutes) : Number(current.early_minutes),
    };
    validateShiftTimes(next);
    const enabled = input?.enabled == null ? Number(current.enabled) : (input.enabled ? 1 : 0);
    this.db.prepare(`UPDATE shifts SET name = ?, start_time = ?, end_time = ?, ot_end_time = ?, early_minutes = ?, enabled = ? WHERE id = ?`)
      .run(next.name, next.start_time, next.end_time, next.ot_end_time, next.early_minutes, enabled, current.id);
    return this.db.prepare('SELECT * FROM shifts WHERE id = ?').get(current.id) as unknown as ShiftRow;
  }

  shiftAssignments(month?: string) {
    const defaults = this.db.prepare('SELECT employee_id, shift_id FROM employee_default_shifts ORDER BY employee_id')
      .all() as Array<{ employee_id: number; shift_id: number }>;
    let overridesSql = 'SELECT employee_id, work_date, shift_id FROM employee_shift_overrides';
    const args: string[] = [];
    if (month) { overridesSql += ' WHERE substr(work_date, 1, 7) = ?'; args.push(month); }
    const overrides = this.db.prepare(`${overridesSql} ORDER BY work_date, employee_id`).all(...args);
    return { defaults, overrides };
  }

  setDefaultShift(employeeId: number, shiftId: number) {
    const eid = positiveId(employeeId);
    const sid = positiveId(shiftId);
    if (!this.db.prepare('SELECT 1 FROM shifts WHERE id = ?').get(sid)) throw new BadRequestException('Shift not found');
    this.db.prepare(`INSERT INTO employee_default_shifts(employee_id, shift_id) VALUES (?, ?)
      ON CONFLICT(employee_id) DO UPDATE SET shift_id = excluded.shift_id`).run(eid, sid);
    return { ok: true, employee_id: eid, shift_id: sid };
  }

  setShiftOverride(employeeId: number, workDate: string, shiftId?: number | null) {
    const eid = positiveId(employeeId);
    if (!validDate(workDate)) throw new BadRequestException('Work date is invalid');
    if (shiftId == null) {
      this.db.prepare('DELETE FROM employee_shift_overrides WHERE employee_id = ? AND work_date = ?').run(eid, workDate);
      return { ok: true, removed: true };
    }
    const sid = positiveId(shiftId);
    if (!this.db.prepare('SELECT 1 FROM shifts WHERE id = ?').get(sid)) throw new BadRequestException('Shift not found');
    this.db.prepare(`INSERT INTO employee_shift_overrides(employee_id, work_date, shift_id) VALUES (?, ?, ?)
      ON CONFLICT(employee_id, work_date) DO UPDATE SET shift_id = excluded.shift_id`).run(eid, workDate, sid);
    return { ok: true, employee_id: eid, work_date: workDate, shift_id: sid };
  }

  setBulkShiftOverride(input: {
    employee_ids: number[];
    from_date: string;
    to_date: string;
    shift_id?: number | null;
  }) {
    const ids = Array.isArray(input?.employee_ids)
      ? [...new Set(input.employee_ids.map((v) => positiveId(v)))]
      : [];
    if (!ids.length) throw new BadRequestException('Employee list is empty');
    const from = String(input?.from_date || '');
    const to = String(input?.to_date || '');
    if (!validDate(from) || !validDate(to) || from > to) throw new BadRequestException('Date range is invalid');
    const dates: string[] = [];
    for (let date = from; date <= to; date = addDaysISO(date, 1)) dates.push(date);
    if (dates.length > 366) throw new BadRequestException('Date range is too long');
    const shiftId = input?.shift_id == null ? null : positiveId(input.shift_id);
    if (shiftId != null && !this.db.prepare('SELECT 1 FROM shifts WHERE id = ?').get(shiftId)) {
      throw new BadRequestException('Shift not found');
    }
    const insert = this.db.prepare(`INSERT INTO employee_shift_overrides(employee_id, work_date, shift_id) VALUES (?, ?, ?)
      ON CONFLICT(employee_id, work_date) DO UPDATE SET shift_id = excluded.shift_id`);
    const remove = this.db.prepare('DELETE FROM employee_shift_overrides WHERE employee_id = ? AND work_date = ?');
    let updated = 0;
    this.db.exec('BEGIN');
    try {
      for (const employeeId of ids) {
        for (const date of dates) {
          if (shiftId == null) remove.run(employeeId, date);
          else insert.run(employeeId, date, shiftId);
          updated += 1;
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { ok: true, employee_count: ids.length, day_count: dates.length, updated, shift_id: shiftId };
  }

  reviewEmergencyAttendance(id: number, reviewedBy: string, note: string) {
    const row = this.db.prepare('SELECT * FROM attendances WHERE id = ? AND source = ?').get(id, 'manual-emergency') as AttendanceRow | undefined;
    if (!row) return undefined;
    this.db.prepare(`UPDATE attendances SET review_status = 'reviewed', reviewed_by = ?, review_note = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(String(reviewedBy || '').slice(0, 200), String(note || '').slice(0, 300), id);
    return this.getAttendance(row.employee_id, row.date);
  }

  deleteAttendance(employeeId: number, date: string) {
    if (!validDate(date)) throw new BadRequestException('Attendance date is invalid');
    this.db.prepare('DELETE FROM attendances WHERE employee_id = ? AND date = ?').run(employeeId, date);
    return { ok: true };
  }

  importAttendance(records: AttendanceInput[]) {
    if (!Array.isArray(records) || records.length > 5000) {
      throw new BadRequestException('At most 5000 attendance records can be imported at once');
    }
    const validated = records.map((record) => this.validateAttendance({ ...record, source: 'import' }));
    const upsert = this.db.prepare(`INSERT INTO attendances(employee_id, date, check_in, check_out, note, source, ip, ip_status)
      VALUES (?, ?, ?, ?, ?, 'import', ?, ?)
      ON CONFLICT(employee_id, date) DO UPDATE SET check_in = excluded.check_in,
        check_out = excluded.check_out, source = 'import', ip = excluded.ip, ip_status = excluded.ip_status`);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      validated.forEach((record) => upsert.run(
        record.employee_id, record.date, record.check_in, record.check_out, record.note,
        record.ip, record.ip_status,
      ));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { imported: validated.length };
  }

  async summarizeBatch(input: {
    month?: string;
    employees?: EmployeeForSummary[];
  }) {
    const month = String(input?.month || '');
    const { from, to } = monthRange(month);
    const employees = input?.employees || [];
    if (!Array.isArray(employees) || employees.length > 100) {
      throw new BadRequestException('Summary batch must contain at most 100 employees');
    }
    const normalized = employees.map((employee) => ({
      id: positiveId(employee?.id),
      start_date: typeof employee.start_date === 'string' ? employee.start_date : '',
    }));
    if (!normalized.length) return [];

    const ids = [...new Set(normalized.map((employee) => employee.id))];
    if (ids.length > 100) throw new BadRequestException('Summary batch must contain at most 100 unique employees');
    const leaveUrl = process.env.LEAVE_SERVICE_URL || 'http://127.0.0.1:3004';
    const configUrl = process.env.CONFIG_SERVICE_URL || 'http://127.0.0.1:3300';
    const query = new URLSearchParams({ ids: ids.join(','), from, to });
    const [settingsResult, holidayResult, leaveResult] = await Promise.all([
      callService('/internal/v1/settings', {
        baseUrl: configUrl,
        timeoutEnv: 'CONFIG_SERVICE_TIMEOUT_MS',
        serviceName: 'Config Service',
        passThrough4xx: true,
      }),
      callService(`/internal/v1/holidays?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, {
        baseUrl: configUrl,
        timeoutEnv: 'CONFIG_SERVICE_TIMEOUT_MS',
        serviceName: 'Config Service',
        passThrough4xx: true,
      }),
      callService(`/internal/v1/leave/approved?${query}`, {
        baseUrl: leaveUrl,
        timeoutEnv: 'LEAVE_SERVICE_TIMEOUT_MS',
        serviceName: 'Leave Service',
        passThrough4xx: true,
      }),
    ]);
    if (!settingsResult || typeof settingsResult !== 'object' || Array.isArray(settingsResult)) {
      throw new Error('Config Service returned invalid attendance settings');
    }
    if (!Array.isArray(holidayResult) || !Array.isArray(leaveResult)) {
      throw new Error('Attendance summary dependency returned invalid data');
    }
    const settings = settingsResult as Record<string, string>;
    const holidayDates = new Set((holidayResult as Array<{ date: string }>).map((holiday) => holiday.date));
    const approvedLeaves = leaveResult as ApprovedLeave[];
    const attendanceByEmployee = new Map<number, AttendanceRow[]>();
    const attendanceRows = this.db.prepare(
      `SELECT * FROM attendances WHERE employee_id IN (${ids.map(() => '?').join(',')}) AND date BETWEEN ? AND ?`,
    ).all(...ids, from, to) as unknown as AttendanceRow[];
    attendanceRows.forEach((row) => {
      const records = attendanceByEmployee.get(row.employee_id) || [];
      records.push(row);
      attendanceByEmployee.set(row.employee_id, records);
    });
    const shiftsById = new Map(this.listShifts().map((shift) => [shift.id, shift]));
    return normalized.map((employee) => ({
      employee_id: employee.id,
      ...summarizeEmployee(
        employee,
        month,
        settings,
        holidayDates,
        attendanceByEmployee.get(employee.id) || [],
        approvedLeaves,
        shiftsById,
      ),
    }));
  }

  migrateLegacy(input: { records?: AttendanceInput[] }) {
    const records = input?.records || [];
    if (!Array.isArray(records) || records.length > 500) {
      throw new BadRequestException('Migration batch must contain at most 500 records');
    }
    const validated = records.map((record) => {
      if (!Number.isSafeInteger(Number(record.id)) || Number(record.id) < 1) {
        throw new BadRequestException('Legacy attendance ID is invalid');
      }
      return this.validateAttendance(record);
    });
    const insert = this.db.prepare(`INSERT OR IGNORE INTO attendances
      (id, employee_id, date, check_in, check_out, note, source, ip, ip_status) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'unchecked')`);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      validated.forEach((record, index) => insert.run(
        Number(records[index].id), record.employee_id, record.date, record.check_in, record.check_out,
        record.note, record.source,
      ));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { migrated_records: records.length };
  }

  private validateAttendance(input: AttendanceInput): ValidatedAttendance {
    const employeeId = positiveId(input?.employee_id);
    const date = String(input?.date || '');
    const checkIn = input?.check_in == null ? null : String(input.check_in);
    const checkOut = input?.check_out == null ? null : String(input.check_out);
    const note = String(input?.note || '').slice(0, 200);
    const source = String(input?.source || 'web');
    const ip = input?.ip == null ? null : String(input.ip).slice(0, 80);
    const ipStatus = String(input?.ip_status || 'unchecked');
    if (!validDate(date)) throw new BadRequestException('Attendance date is invalid');
    if ((checkIn && !validTime(checkIn)) || (checkOut && !validTime(checkOut))) {
      throw new BadRequestException('Attendance time is invalid');
    }
    if (checkOut && !checkIn) throw new BadRequestException('Check-out requires check-in');
    if (checkIn && checkOut && checkOut < checkIn) throw new BadRequestException('Check-out must be later than check-in');
    if (!['web', 'manual', 'manual-emergency', 'manual-request', 'import', 'kiosk', 'face'].includes(source)) throw new BadRequestException('Attendance source is invalid');
    if (!['in_office', 'outside', 'exempt', 'unchecked'].includes(ipStatus)) throw new BadRequestException('Attendance IP status is invalid');
    return {
      employee_id: employeeId,
      date,
      check_in: checkIn,
      check_out: checkOut,
      note,
      source,
      ip,
      ip_status: ipStatus as ValidatedAttendance['ip_status'],
    };
  }
}

@Controller()
class AttendanceController {
  constructor(private readonly attendance: AttendanceService) {}

  private authorize(token: string | undefined) {
    const expected = process.env.INTERNAL_SERVICE_TOKEN
      || (process.env.NODE_ENV === 'production' ? '' : 'dev-only-internal-service-token');
    if (!token || !expected || Buffer.byteLength(token) !== Buffer.byteLength(expected)
      || !timingSafeEqual(Buffer.from(token), Buffer.from(expected))) {
      throw new UnauthorizedException('Invalid service credentials');
    }
  }

  @Get('/health')
  health() {
    return { status: 'ok', service: 'hrm-attendance-service' };
  }

  @Get('/internal/v1/attendance/exists')
  hasEmployeeAttendance(@Headers('x-internal-service-token') token: string | undefined, @Query('employee_id') employeeId: string) {
    this.authorize(token);
    return { exists: this.attendance.hasEmployeeAttendance(positiveId(employeeId)) };
  }

  @Get('/internal/v1/attendance/by-date')
  getAttendance(@Headers('x-internal-service-token') token: string | undefined, @Query('employee_id') employeeId: string,
    @Query('date') date: string) {
    this.authorize(token);
    if (!validDate(date)) throw new BadRequestException('Attendance date is invalid');
    return this.attendance.getAttendance(positiveId(employeeId), date) || null;
  }

  @Get('/internal/v1/attendance')
  listAttendance(@Headers('x-internal-service-token') token: string | undefined, @Query() query: {
    ids?: string; employee_ids?: string; employee_id?: string; from?: string; to?: string;
  }) {
    this.authorize(token);
    return this.attendance.listAttendance(query);
  }

  @Post('/internal/v1/attendance')
  upsertAttendance(@Headers('x-internal-service-token') token: string | undefined, @Body() body: AttendanceInput) {
    this.authorize(token);
    return this.attendance.upsertAttendance(body);
  }

  @Post('/internal/v1/attendance/scan-event')
  recordScanEvent(@Headers('x-internal-service-token') token: string | undefined, @Body() body: {
    employee_id: number; date: string; time: string; occurred_at?: string;
    source?: string; ip?: string | null; ip_status?: string; ot_min_minutes?: number;
  }) {
    this.authorize(token);
    return this.attendance.recordScanEvent(body);
  }

  @Get('/internal/v1/shifts')
  listShifts(@Headers('x-internal-service-token') token: string | undefined) {
    this.authorize(token);
    return this.attendance.listShifts();
  }

  @Put('/internal/v1/shifts/:id')
  updateShift(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string, @Body() body: {
    name?: string; start_time?: string; end_time?: string; ot_end_time?: string; early_minutes?: number; enabled?: boolean | number;
  }) {
    this.authorize(token);
    return this.attendance.updateShift(positiveId(id), body || {});
  }

  @Get('/internal/v1/shift-assignments')
  shiftAssignments(@Headers('x-internal-service-token') token: string | undefined, @Query('month') month?: string) {
    this.authorize(token);
    if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new BadRequestException('Month must use YYYY-MM format');
    return this.attendance.shiftAssignments(month);
  }

  @Put('/internal/v1/shift-assignments/default')
  setDefaultShift(@Headers('x-internal-service-token') token: string | undefined, @Body() body: { employee_id: number; shift_id: number }) {
    this.authorize(token);
    return this.attendance.setDefaultShift(body?.employee_id, body?.shift_id);
  }

  @Put('/internal/v1/shift-assignments/override')
  setShiftOverride(@Headers('x-internal-service-token') token: string | undefined, @Body() body: { employee_id: number; work_date: string; shift_id?: number | null }) {
    this.authorize(token);
    return this.attendance.setShiftOverride(body?.employee_id, String(body?.work_date || ''), body?.shift_id);
  }

  @Put('/internal/v1/shift-assignments/bulk-override')
  setBulkShiftOverride(@Headers('x-internal-service-token') token: string | undefined, @Body() body: { employee_ids: number[]; from_date: string; to_date: string; shift_id?: number | null }) {
    this.authorize(token);
    return this.attendance.setBulkShiftOverride(body);
  }

  @Get('/internal/v1/attendance/manual-requests')
  listManualRequests(@Headers('x-internal-service-token') token: string | undefined, @Query('employee_ids') employeeIds?: string, @Query('status') status?: string) {
    this.authorize(token);
    const ids = employeeIds ? parseIds(employeeIds) : undefined;
    return this.attendance.listManualRequests(ids, status);
  }

  @Post('/internal/v1/attendance/manual-requests')
  createManualRequest(@Headers('x-internal-service-token') token: string | undefined, @Body() body: { employee_id: number; date: string; check_in: string; check_out?: string | null; reason: string }) {
    this.authorize(token);
    return this.attendance.createManualRequest(body);
  }

  @Put('/internal/v1/attendance/manual-requests/:id')
  decideManualRequest(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string, @Body() body: { status: 'approved' | 'rejected'; decided_by: string; note?: string }) {
    this.authorize(token);
    const numericId = positiveId(id);
    if (!['approved', 'rejected'].includes(body?.status)) throw new BadRequestException('Request decision is invalid');
    return this.attendance.decideManualRequest(numericId, body.status, String(body.decided_by || '').slice(0, 200), String(body.note || '')) || null;
  }

  @Put('/internal/v1/attendance/:id/review')
  reviewEmergencyAttendance(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string, @Body() body: { reviewed_by: string; note?: string }) {
    this.authorize(token);
    return this.attendance.reviewEmergencyAttendance(positiveId(id), String(body?.reviewed_by || ''), String(body?.note || '')) || null;
  }

  @Delete('/internal/v1/attendance')
  deleteAttendance(@Headers('x-internal-service-token') token: string | undefined,
    @Query('employee_id') employeeId: string, @Query('date') date: string) {
    this.authorize(token);
    return this.attendance.deleteAttendance(positiveId(employeeId), date);
  }

  @Post('/internal/v1/attendance/import')
  importAttendance(@Headers('x-internal-service-token') token: string | undefined, @Body() body: { records?: AttendanceInput[] }) {
    this.authorize(token);
    return this.attendance.importAttendance(body?.records || []);
  }

  @Post('/internal/v1/summary/batch')
  summarizeBatch(@Headers('x-internal-service-token') token: string | undefined,
    @Body() body: { month?: string; employees?: EmployeeForSummary[] }) {
    this.authorize(token);
    return this.attendance.summarizeBatch(body);
  }

  @Post('/internal/v1/migrate')
  migrateLegacy(@Headers('x-internal-service-token') token: string | undefined, @Body() body: { records?: AttendanceInput[] }) {
    this.authorize(token);
    return this.attendance.migrateLegacy(body);
  }
}

@Module({
  controllers: [AttendanceController],
  providers: [AttendanceService],
})
export class AttendanceServiceModule {}
