import { timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {
  BadRequestException,
  ConflictException,
  Controller,
  Delete,
  Get,
  Headers,
  Injectable,
  Module,
  NotFoundException,
  OnModuleDestroy,
  Param,
  Post,
  Put,
  Body,
  Query,
  UnauthorizedException,
} from '@nestjs/common';

interface Salary {
  employee_id: number;
  base_salary: number;
  allowance: number;
  exempt_allowance: number;
  dependents: number;
  insured: number;
  insured_salary: number;
  origin_base_salary?: number;
}

interface Employee {
  id: number;
  code: string;
  name: string;
  email: string;
  department?: string;
  position_id?: number | null;
  status: string;
  start_date: string;
}

interface Summary {
  std_days: number;
  present: number;
  paid_leave: number;
  unpaid_leave: number;
  absent: number;
  late?: number;
  ot_hours?: number;
}

interface AttendanceDay {
  date: string;
  workday: boolean;
  check_in: string | null;
  check_out: string | null;
  hours: number | null;
  leave: { paid?: boolean; frac?: number } | null;
  ot_hours?: number;
  source?: string | null;
}

interface OvertimeDetailRow {
  employee_id: number;
  date: string;
  hours: number;
}

interface AdvanceRequest {
  id: number;
  employee_id: number;
  month: string;
  amount: number;
  note: string;
  status: string;
  reviewed_by: string;
  review_note: string;
  adjustment_id: number | null;
  created_at: string;
  decided_at: string | null;
}

interface PayslipInput {
  period_id: number;
  employee_id: number;
  employee_code: string;
  employee_name: string;
  department: string;
  std_days: number;
  paid_days: number;
  present_days: number;
  paid_leave_days: number;
  unpaid_leave_days: number;
  absent_days: number;
  base_salary: number;
  allowance: number;
  gross: number;
  insurance: number;
  dependents: number;
  taxable: number;
  tax: number;
  net: number;
  bonus: number;
  penalty: number;
  advance: number;
  overtime_hours: number;
  overtime_pay: number;
}

interface CallOptions {
  method?: 'GET' | 'POST';
  baseUrl: string;
  timeoutEnv: string;
  serviceName: string;
  body?: unknown;
}

const { callService } = require('../service-client') as {
  callService(path: string, options: CallOptions & { passThrough4xx?: boolean }): Promise<unknown>;
};

const DEFAULT_URLS = {
  employee: 'http://127.0.0.1:3002',
  attendance: 'http://127.0.0.1:3003',
  leave: 'http://127.0.0.1:3004',
  config: 'http://127.0.0.1:3300',
};

function validMonth(value: string) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function positiveId(value: unknown) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new BadRequestException('Record ID is invalid');
  return id;
}

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

function today() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** Add N months to a YYYY-MM-DD date, clamping the day to the last day of the target month. */
function addMonthsIso(date: string, months: number) {
  const [year, month, day] = date.split('-').map(Number);
  const total = year * 12 + (month - 1) + months;
  const targetYear = Math.floor(total / 12);
  const targetMonth = total % 12 + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return `${targetYear}-${String(targetMonth).padStart(2, '0')}-${String(Math.min(day, lastDay)).padStart(2, '0')}`;
}

function parseBrackets(value: string) {
  const parts = String(value || '').split(';').map((part) => part.trim()).filter(Boolean);
  if (!parts.length) throw new BadRequestException('Tax brackets are empty');
  let previous = 0;
  const brackets = parts.map((part, index) => {
    const [limit, rate] = part.split(':').map((item) => item.trim());
    const taxRate = Number(rate);
    if (!(taxRate >= 0 && taxRate <= 100)) throw new BadRequestException(`Invalid tax rate at bracket ${index + 1}`);
    if (limit === '*') {
      if (index !== parts.length - 1) throw new BadRequestException('The * tax bracket must be last');
      return { upto: Infinity, rate: taxRate };
    }
    const amount = Number(limit);
    if (!(amount > previous)) throw new BadRequestException(`Invalid tax threshold at bracket ${index + 1}`);
    previous = amount;
    return { upto: amount, rate: taxRate };
  });
  if (brackets[brackets.length - 1].upto !== Infinity) {
    throw new BadRequestException('The final tax bracket must use *');
  }
  return brackets;
}

function calcTax(taxable: number, brackets: Array<{ upto: number; rate: number }>) {
  let tax = 0;
  let previous = 0;
  for (const bracket of brackets) {
    if (taxable <= previous) break;
    tax += ((Math.min(taxable, bracket.upto) - previous) * bracket.rate) / 100;
    previous = bracket.upto;
  }
  return Math.round(tax);
}

function calcPayslip(
  salary: Salary,
  summary: Summary,
  settings: Record<string, string>,
  adjustment: { bonus?: number; penalty?: number; advance?: number },
  overtime: { hours: number; pay: number },
  override?: { baseEarned?: number; allowanceEarned?: number; exempt?: number },
) {
  const ratio = summary.std_days > 0 ? Math.min(1, (summary.present + summary.paid_leave) / summary.std_days) : 1;
  const baseEarned = override?.baseEarned != null ? override.baseEarned : Math.round(salary.base_salary * ratio);
  const allowanceEarned = override?.allowanceEarned != null ? override.allowanceEarned : Math.round(salary.allowance * ratio);
  const bonus = Math.round(adjustment.bonus || 0);
  const penalty = Math.round(adjustment.penalty || 0);
  const advance = Math.round(adjustment.advance || 0);
  const overtimeHours = round2(overtime.hours || 0);
  const overtimePay = Math.round(overtime.pay || 0);
  const gross = baseEarned + allowanceEarned + bonus + overtimePay;
  let insurance = 0;
  if (salary.insured) {
    const insuredSalary = salary.insured_salary || salary.base_salary;
    insurance = Math.round(
      (Math.min(insuredSalary, Number(settings.cap_bhxh)) * Number(settings.bhxh_rate)) / 100
      + (Math.min(insuredSalary, Number(settings.cap_bhxh)) * Number(settings.bhyt_rate)) / 100
      + (Math.min(insuredSalary, Number(settings.cap_bhtn)) * Number(settings.bhtn_rate)) / 100,
    );
  }
  const exempt = override?.exempt != null ? override.exempt : Math.min(Math.round(salary.exempt_allowance * ratio), allowanceEarned);
  const taxable = Math.max(0, gross - exempt - insurance - Number(settings.personal_deduction)
    - salary.dependents * Number(settings.dependent_deduction));
  const tax = calcTax(taxable, parseBrackets(settings.tax_brackets));
  return {
    base_salary: salary.base_salary,
    allowance: salary.allowance,
    gross,
    insurance,
    dependents: salary.dependents,
    taxable,
    tax,
    net: gross - insurance - tax - penalty - advance,
    bonus,
    penalty,
    advance,
    overtime_hours: overtimeHours,
    overtime_pay: overtimePay,
  };
}

function groupOvertimeByEmployee(rows: OvertimeDetailRow[]) {
  const map = new Map<number, Array<{ date: string; hours: number }>>();
  for (const row of rows) {
    const employeeId = Number(row.employee_id);
    const item = { date: String(row.date), hours: Number(row.hours) || 0 };
    const list = map.get(employeeId);
    if (list) list.push(item);
    else map.set(employeeId, [item]);
  }
  return map;
}

/**
 * Reconcile approved OT requests with OT hours actually measured from face-kiosk scans.
 * - require_approval: pays MIN(approved total for that date, actual OT from kiosk scan).
 * - auto_from_scan: pays actual OT from kiosk scan without needing a prior request.
 * Manual/imported attendance rows (source !== 'kiosk') are left unclamped for backward compatibility.
 */
export function reconcileOvertimeRows(
  approvedRows: Array<{ date: string; hours: number }>,
  days: Array<{ date: string; source?: string | null; ot_hours?: number }> = [],
  mode = 'require_approval',
) {
  const approvedByDate = new Map<string, number>();
  for (const row of approvedRows || []) {
    const date = String(row.date);
    approvedByDate.set(date, (approvedByDate.get(date) || 0) + (Number(row.hours) || 0));
  }
  const dayByDate = new Map(days.map((day) => [String(day.date), day]));
  const result: Array<{ date: string; hours: number }> = [];
  if (mode === 'auto_from_scan') {
    for (const day of days) {
      if (day.source === 'kiosk' && Number(day.ot_hours || 0) > 0) {
        result.push({ date: String(day.date), hours: Number(day.ot_hours) });
      }
    }
    for (const [date, total] of approvedByDate.entries()) {
      if (dayByDate.get(date)?.source !== 'kiosk' && total > 0) result.push({ date, hours: total });
    }
  } else {
    for (const [date, total] of approvedByDate.entries()) {
      const day = dayByDate.get(date);
      const hours = day?.source === 'kiosk' ? Math.min(total, Number(day.ot_hours || 0)) : total;
      if (hours > 0) result.push({ date, hours });
    }
  }
  return result.sort((a, b) => a.date.localeCompare(b.date));
}

export function overtimeRateFor(date: string, settings: Record<string, string>, holidays: Set<string>) {
  const fallback = Number(settings.overtime_rate);
  const safeFallback = Number.isFinite(fallback) && fallback > 0 ? fallback : 1.5;
  const rateOf = (key: string) => {
    const value = Number(settings[key]);
    return Number.isFinite(value) && value > 0 ? value : safeFallback;
  };
  if (holidays.has(date)) return rateOf('ot_holiday_rate');
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (dow === 0 || (dow === 6 && settings.work_saturday !== '1')) return rateOf('ot_weekend_rate');
  return rateOf('ot_weekday_rate');
}

export function calcOvertimePay(
  baseSalary: number,
  stdDays: number,
  rows: Array<{ date: string; hours: number }>,
  settings: Record<string, string>,
  holidays: Set<string>,
) {
  const totalHours = round2(rows.reduce((sum, row) => sum + (Number(row.hours) || 0), 0));
  if (!(baseSalary > 0) || !(stdDays > 0) || totalHours <= 0) return { hours: totalHours, pay: 0 };
  const hourly = baseSalary / stdDays / 8;
  let raw = 0;
  for (const row of rows) {
    const hours = Number(row.hours) || 0;
    if (hours <= 0) continue;
    raw += hourly * hours * overtimeRateFor(row.date, settings, holidays);
  }
  return { hours: totalHours, pay: Math.round(raw) };
}

function addIsoDays(date: string, delta: number) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

export interface ProratedComponents {
  baseEarned: number;
  allowanceEarned: number;
  exempt: number;
}

/**
 * Compute earned base salary and allowances for a month when salary revisions can start
 * mid-month. For months without a mid-month change this returns the exact legacy formula
 * (anchored on the latest revision effective at month start, not future revisions).
 */
export function prorateMonthlySalary(
  month: string,
  days: Array<{ date: string; workday?: boolean; credited_days?: number }>,
  summary: { std_days: number; present: number; paid_leave: number },
  fallbackSalary: { base_salary: number; allowance: number; exempt_allowance: number },
  history: Array<{ effective_from: string; base_salary: number; allowance: number; exempt_allowance: number }> = [],
): ProratedComponents {
  const stdDays = Number(summary.std_days) || 0;
  const monthStart = `${month}-01`;
  const monthEnd = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const sorted = [...history]
    .filter((r) => validDate(r.effective_from) && r.effective_from <= monthEnd)
    .sort((a, b) => a.effective_from.localeCompare(b.effective_from));

  const legacyWith = (rec: { base_salary: number; allowance: number; exempt_allowance: number }): ProratedComponents => {
    const ratio = stdDays > 0 ? Math.min(1, (Number(summary.present || 0) + Number(summary.paid_leave || 0)) / stdDays) : 1;
    const allowanceEarned = Math.round(rec.allowance * ratio);
    return {
      baseEarned: Math.round(rec.base_salary * ratio),
      allowanceEarned,
      exempt: Math.min(Math.round(rec.exempt_allowance * ratio), allowanceEarned),
    };
  };

  if (!sorted.length || !(stdDays > 0)) return legacyWith(fallbackSalary);

  const anchor = sorted.filter((r) => r.effective_from <= monthStart).pop() || sorted[0];
  const breakpoints = [...new Set(sorted.filter((r) => r.effective_from > monthStart).map((r) => r.effective_from))].sort();
  if (!breakpoints.length) return legacyWith(anchor);

  const allPoints = [monthStart, ...breakpoints];
  let baseEarned = 0;
  let allowanceEarned = 0;
  let exempt = 0;
  for (let i = 0; i < allPoints.length; i++) {
    const from = allPoints[i];
    const to = i + 1 < allPoints.length ? addIsoDays(allPoints[i + 1], -1) : monthEnd;
    const record = sorted.filter((r) => r.effective_from <= from).pop() || anchor;
    const segDays = days.filter((d) => d.workday && d.date >= from && d.date <= to);
    const capCredit = Math.min(
      segDays.reduce((sum, d) => sum + Number(d.credited_days ?? 0), 0),
      segDays.length,
    );
    baseEarned += Math.round((record.base_salary * capCredit) / stdDays);
    const allowPart = Math.round((record.allowance * capCredit) / stdDays);
    allowanceEarned += allowPart;
    exempt += Math.min(allowPart, Math.round((record.exempt_allowance * capCredit) / stdDays));
  }
  return { baseEarned, allowanceEarned, exempt };
}

export interface BonusPolicyRow {
  attendance_full_amount: number;
  attendance_max_late: number;
  attendance_partial_max_late: number;
  attendance_partial_rate: number;
  attendance_max_absent: number;
  tet_base_amount: number;
  tet_min_months: number;
  tet_full_kpi_late_max: number;
  tet_kpi_rate_full: number;
  tet_kpi_normal_late_max: number;
  tet_kpi_rate_normal: number;
  tet_kpi_rate_low: number;
  tet_max_absent: number;
  perf_rate_a: number;
  perf_rate_b: number;
  perf_min_ot_hours: number;
  raise_6m_rate: number;
  raise_1y_rate: number;
  raise_2y_rate: number;
}

export interface PositionSalaryRule {
  position_id: number;
  base_salary: number;
  allowance: number;
  exempt_allowance: number;
  updated_by: string;
  updated_at: string;
}

/** Auto performance bonus by attendance + overtime (A = 10%, B = 5%, C = 0). */
export function calcPerformanceBonus(
  stats: { late: number; absent: number; ot_hours: number },
  baseSalary: number,
  policy: BonusPolicyRow,
) {
  const late = Number(stats.late || 0);
  const absent = Number(stats.absent || 0);
  const otHours = Number(stats.ot_hours || 0);
  const base = Math.max(0, Number(baseSalary || 0));
  const minOt = Math.max(0, Number(policy.perf_min_ot_hours || 0));
  let grade = 'C';
  let rate = 0;
  let note = `Hiệu suất C: đi muộn ${late} lần, vắng ${absent} ngày, tăng ca ${otHours}h`;
  if (absent === 0 && late === 0 && otHours >= minOt) {
    grade = 'A';
    rate = Math.max(0, Number(policy.perf_rate_a || 0));
    note = `Hiệu suất A: 0 muộn, 0 vắng, tăng ca ${otHours}h (≥${minOt}h)`;
  } else if (absent === 0 && late <= Number(policy.attendance_partial_max_late || 0)) {
    grade = 'B';
    rate = Math.max(0, Number(policy.perf_rate_b || 0));
    note = `Hiệu suất B: đi muộn ${late} lần, 0 vắng, tăng ca ${otHours}h`;
  }
  const amount = rate > 0 ? Math.round((base * rate) / 1000) * 1000 : 0;
  return { amount, grade, rate, note };
}

/** Tenure raise milestones computed on the ORIGINAL base salary (6m/1y/2y). */
export function tenureRaiseSchedule(startDate: string, originBase: number, policy: BonusPolicyRow) {
  if (!validDate(startDate) || !(Number(originBase) > 0)) return [];
  const base = Number(originBase);
  const steps = [
    { months: 6, rate: Math.max(0, Number(policy.raise_6m_rate || 0)), label: 'Tăng lương 6 tháng thâm niên' },
    { months: 12, rate: Math.max(0, Number(policy.raise_1y_rate || 0)), label: 'Tăng lương 1 năm thâm niên' },
    { months: 24, rate: Math.max(0, Number(policy.raise_2y_rate || 0)), label: 'Tăng lương 2 năm thâm niên' },
  ];
  return steps.filter((step) => step.rate > 0).map((step) => ({
    months: step.months,
    rate: step.rate,
    label: step.label,
    effective_from: addMonthsIso(startDate, step.months),
    base_salary: Math.round((base * (1 + step.rate)) / 1000) * 1000,
  }));
}

export function calcAttendanceBonus(stats: { late: number; absent: number }, policy: BonusPolicyRow) {
  const late = Number(stats.late || 0);
  const absent = Number(stats.absent || 0);
  const full = Math.max(0, Math.round(Number(policy.attendance_full_amount || 0)));
  if (absent > Number(policy.attendance_max_absent)) {
    return { amount: 0, note: `Vắng ${absent} ngày (vượt ngưỡng ${policy.attendance_max_absent} ngày)` };
  }
  if (late <= Number(policy.attendance_max_late)) {
    return { amount: full, note: `Chuyên cần đủ: đi muộn ${late} lần, vắng ${absent} ngày` };
  }
  if (late <= Number(policy.attendance_partial_max_late)) {
    const amount = Math.round((full * Number(policy.attendance_partial_rate)) / 1000) * 1000;
    return { amount, note: `Chuyên cần mức phần (${policy.attendance_partial_rate * 100}%): đi muộn ${late} lần` };
  }
  return { amount: 0, note: `Đi muộn ${late} lần (vượt ngưỡng ${policy.attendance_partial_max_late} lần)` };
}

/** Số tháng làm việc trong năm (tính đến 31/12); tháng vào làm có ngày ≤ 15 tính tròn 1 tháng, sau 15 trừ 1 tháng. */
export function monthsWorkedInYear(startDate: string, year: number) {
  if (!startDate || !validDate(startDate)) return 12;
  if (startDate > `${year}-12-31`) return 0;
  if (startDate < `${year}-01-01`) return 12;
  const [y, m, d] = startDate.split('-').map(Number);
  const firstMonth = d > 15 ? m + 1 : m;
  return Math.max(0, Math.min(12, 12 - firstMonth + 1));
}

export function calcYearEndBonus(
  input: { year: number; start_date?: string; base_salary: number; late: number; absent: number },
  policy: BonusPolicyRow,
) {
  const months = monthsWorkedInYear(String(input.start_date || ''), Number(input.year));
  if (months < Number(policy.tet_min_months)) {
    return { amount: 0, months, kpi_rate: 0, note: `Thâm niên ${months} tháng (dưới mức tối thiểu ${policy.tet_min_months} tháng)` };
  }
  const late = Number(input.late || 0);
  const absent = Number(input.absent || 0);
  let kpiRate = Number(policy.tet_kpi_rate_low);
  if (late <= Number(policy.tet_full_kpi_late_max) && absent === 0) kpiRate = Number(policy.tet_kpi_rate_full);
  else if (late <= Number(policy.tet_kpi_normal_late_max) && absent <= 1) kpiRate = Number(policy.tet_kpi_rate_normal);
  else if (absent > Number(policy.tet_max_absent)) kpiRate = 0;

  const fixedBase = Math.max(0, Number(policy.tet_base_amount || 0));
  const base = fixedBase > 0 ? fixedBase : Math.max(0, Number(input.base_salary || 0));
  const amount = kpiRate <= 0 ? 0 : Math.round((base * (months / 12) * kpiRate) / 1000) * 1000;
  const baseLabel = fixedBase > 0 ? 'mức cố định' : 'lương cơ bản';
  return {
    amount,
    months,
    kpi_rate: kpiRate,
    note: `Thưởng cuối năm ${input.year}: ${months}/12 tháng thâm niên × ${baseLabel} × hệ số ${kpiRate} (muộn ${late}, vắng ${absent})`,
  };
}

@Injectable()
export class PayrollService implements OnModuleDestroy {
  private readonly db: DatabaseSync;

  constructor() {
    const file = process.env.PAYROLL_DB_FILE || path.join(__dirname, '..', 'data', 'payroll.db');
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS employee_salary (
        employee_id INTEGER PRIMARY KEY,
        base_salary INTEGER NOT NULL DEFAULT 0,
        allowance INTEGER NOT NULL DEFAULT 0,
        exempt_allowance INTEGER NOT NULL DEFAULT 0,
        dependents INTEGER NOT NULL DEFAULT 0,
        insured INTEGER NOT NULL DEFAULT 1,
        insured_salary INTEGER NOT NULL DEFAULT 0,
        origin_base_salary INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS payroll_periods (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        month TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'Nháp' CHECK (status IN ('Nháp','Đã chốt')),
        created_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        locked_at TEXT
      );
      CREATE TABLE IF NOT EXISTS payslips (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        period_id INTEGER NOT NULL REFERENCES payroll_periods(id) ON DELETE CASCADE,
        employee_id INTEGER NOT NULL,
        employee_code TEXT NOT NULL,
        employee_name TEXT NOT NULL,
        department TEXT NOT NULL DEFAULT '',
        std_days REAL NOT NULL,
        paid_days REAL NOT NULL,
        present_days REAL NOT NULL,
        paid_leave_days REAL NOT NULL,
        unpaid_leave_days REAL NOT NULL,
        absent_days REAL NOT NULL,
        base_salary INTEGER NOT NULL,
        allowance INTEGER NOT NULL,
        gross INTEGER NOT NULL,
        insurance INTEGER NOT NULL,
        dependents INTEGER NOT NULL,
        taxable INTEGER NOT NULL,
        tax INTEGER NOT NULL,
        net INTEGER NOT NULL,
        bonus INTEGER NOT NULL DEFAULT 0,
        penalty INTEGER NOT NULL DEFAULT 0,
        advance INTEGER NOT NULL DEFAULT 0,
        overtime_hours REAL NOT NULL DEFAULT 0,
        overtime_pay INTEGER NOT NULL DEFAULT 0,
        UNIQUE (period_id, employee_id)
      );
      CREATE TABLE IF NOT EXISTS payroll_adjustments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        period_id INTEGER NOT NULL REFERENCES payroll_periods(id) ON DELETE CASCADE,
        employee_id INTEGER NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('bonus','penalty','advance')),
        amount INTEGER NOT NULL CHECK (amount > 0),
        note TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );
      CREATE INDEX IF NOT EXISTS idx_adj_period ON payroll_adjustments(period_id, employee_id);
      CREATE TABLE IF NOT EXISTS advance_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL,
        month TEXT NOT NULL,
        amount INTEGER NOT NULL CHECK (amount > 0),
        note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'Chờ duyệt' CHECK (status IN ('Chờ duyệt','Đã duyệt','Từ chối')),
        reviewed_by TEXT NOT NULL DEFAULT '',
        review_note TEXT NOT NULL DEFAULT '',
        adjustment_id INTEGER REFERENCES payroll_adjustments(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        decided_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_advance_employee_month ON advance_requests(employee_id, month, status);
      CREATE INDEX IF NOT EXISTS idx_advance_status ON advance_requests(status, created_at);
      CREATE TABLE IF NOT EXISTS salary_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL,
        effective_from TEXT NOT NULL,
        base_salary INTEGER NOT NULL DEFAULT 0,
        allowance INTEGER NOT NULL DEFAULT 0,
        exempt_allowance INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        UNIQUE (employee_id, effective_from)
      );
      CREATE INDEX IF NOT EXISTS idx_salary_history_emp ON salary_history(employee_id, effective_from);
      CREATE TABLE IF NOT EXISTS position_allowance_rules (
        position_id INTEGER PRIMARY KEY,
        base_salary INTEGER NOT NULL DEFAULT 0,
        allowance INTEGER NOT NULL DEFAULT 0,
        exempt_allowance INTEGER NOT NULL DEFAULT 0,
        updated_by TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );
      CREATE TABLE IF NOT EXISTS bonus_policy (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        attendance_full_amount INTEGER NOT NULL DEFAULT 500000,
        attendance_max_late INTEGER NOT NULL DEFAULT 0,
        attendance_partial_max_late INTEGER NOT NULL DEFAULT 2,
        attendance_partial_rate REAL NOT NULL DEFAULT 0.5,
        attendance_max_absent REAL NOT NULL DEFAULT 0,
        tet_base_amount INTEGER NOT NULL DEFAULT 0,
        tet_min_months INTEGER NOT NULL DEFAULT 3,
        tet_full_kpi_late_max INTEGER NOT NULL DEFAULT 2,
        tet_kpi_rate_full REAL NOT NULL DEFAULT 1.2,
        tet_kpi_normal_late_max INTEGER NOT NULL DEFAULT 4,
        tet_kpi_rate_normal REAL NOT NULL DEFAULT 1.0,
        tet_kpi_rate_low REAL NOT NULL DEFAULT 0.8,
        tet_max_absent REAL NOT NULL DEFAULT 2,
        perf_rate_a REAL NOT NULL DEFAULT 0.1,
        perf_rate_b REAL NOT NULL DEFAULT 0.05,
        perf_min_ot_hours REAL NOT NULL DEFAULT 8,
        raise_6m_rate REAL NOT NULL DEFAULT 0.05,
        raise_1y_rate REAL NOT NULL DEFAULT 0.1,
        raise_2y_rate REAL NOT NULL DEFAULT 0.15
      );
    `);
    // Migrations for databases created before the salary-grade / performance / tenure-raise policy.
    for (const sql of [
      'ALTER TABLE employee_salary ADD COLUMN origin_base_salary INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE position_allowance_rules ADD COLUMN base_salary INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE bonus_policy ADD COLUMN perf_rate_a REAL NOT NULL DEFAULT 0.1',
      'ALTER TABLE bonus_policy ADD COLUMN perf_rate_b REAL NOT NULL DEFAULT 0.05',
      'ALTER TABLE bonus_policy ADD COLUMN perf_min_ot_hours REAL NOT NULL DEFAULT 8',
      'ALTER TABLE bonus_policy ADD COLUMN raise_6m_rate REAL NOT NULL DEFAULT 0.05',
      'ALTER TABLE bonus_policy ADD COLUMN raise_1y_rate REAL NOT NULL DEFAULT 0.1',
      'ALTER TABLE bonus_policy ADD COLUMN raise_2y_rate REAL NOT NULL DEFAULT 0.15',
    ]) {
      try { this.db.exec(sql); } catch { /* column already exists */ }
    }
    this.db.exec(`
      INSERT OR IGNORE INTO bonus_policy(id) VALUES (1);
      INSERT OR IGNORE INTO salary_history(employee_id, effective_from, base_salary, allowance, exempt_allowance, note, created_by)
        SELECT employee_id, '2000-01-01', base_salary, allowance, exempt_allowance, 'Số dư lương ban đầu', 'system' FROM employee_salary;
    `);
    // Seed default salary grades for common positions (only when no rule exists for that position).
    this.db.exec(`
      INSERT OR IGNORE INTO position_allowance_rules(position_id, base_salary, allowance, exempt_allowance, updated_by)
        VALUES (1, 6000000, 500000, 500000, 'system'),
               (2, 8000000, 1000000, 750000, 'system'),
               (3, 15000000, 2000000, 1250000, 'system');
    `);
  }

  onModuleDestroy() {
    this.db.close();
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private getPeriod(id: number) {
    return this.db.prepare('SELECT * FROM payroll_periods WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  }

  findPeriod(id: number) {
    return this.getPeriod(id) || null;
  }

  requirePeriod(id: number) {
    const period = this.getPeriod(id);
    if (!period) throw new NotFoundException('Payroll period was not found');
    return period;
  }

  private isLocked(month: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM payroll_periods WHERE month = ? AND status = 'Đã chốt'").get(month));
  }

  private async dependency(pathname: string, service: keyof typeof DEFAULT_URLS, timeoutEnv: string) {
    return callService(pathname, {
      baseUrl: process.env[`${service.toUpperCase()}_SERVICE_URL`] || DEFAULT_URLS[service],
      timeoutEnv,
      serviceName: `${service[0].toUpperCase()}${service.slice(1)} Service`,
      passThrough4xx: true,
    });
  }

  listSalaries(employeeIds?: string) {
    if (!employeeIds) return this.db.prepare('SELECT * FROM employee_salary ORDER BY employee_id').all();
    const ids = employeeIds.split(',').map((id) => positiveId(id.trim()));
    if (!ids.length) return [];
    return this.db.prepare(`SELECT * FROM employee_salary WHERE employee_id IN (${ids.map(() => '?').join(',')}) ORDER BY employee_id`)
      .all(...ids);
  }

  getSalary(employeeId: number) {
    return this.db.prepare('SELECT * FROM employee_salary WHERE employee_id = ?').get(employeeId) as Salary | undefined;
  }

  upsertSalary(employeeId: number, salary: Omit<Salary, 'employee_id'>, meta?: { effective_from?: string; note?: string; created_by?: string; start_date?: string }) {
    const effectiveFrom = meta?.effective_from ? String(meta.effective_from) : today();
    if (!validDate(effectiveFrom)) throw new BadRequestException('Ngày hiệu lực lương không hợp lệ (YYYY-MM-DD)');
    const previous = this.getSalary(employeeId) || null;
    const actor = String(meta?.created_by || 'system').slice(0, 200);
    this.transaction(() => {
      if (previous && effectiveFrom > '2000-01-02'
        && !this.db.prepare('SELECT 1 FROM salary_history WHERE employee_id = ? AND effective_from < ?').get(employeeId, effectiveFrom)) {
        this.db.prepare(`INSERT OR IGNORE INTO salary_history(employee_id, effective_from, base_salary, allowance, exempt_allowance, note, created_by)
          VALUES (?, '2000-01-01', ?, ?, ?, 'Mức lương trước điều chỉnh', ?)`)
          .run(employeeId, previous.base_salary, previous.allowance, previous.exempt_allowance, actor);
      }
      const noteText = String(meta?.note || 'Cập nhật thiết lập lương').slice(0, 200);
      // Chỉnh lương thủ công từ một ngày trở đi thì gỡ các mốc tăng lương tự động từ ngày đó,
      // tránh mốc cũ ghi đè lên mức lương HR vừa đặt.
      if (!noteText.startsWith('Tăng lương')) {
        this.db.prepare("DELETE FROM salary_history WHERE employee_id = ? AND effective_from >= ? AND note LIKE 'Tăng lương % thâm niên'")
          .run(employeeId, effectiveFrom);
      }
      this.db.prepare(`INSERT INTO salary_history(employee_id, effective_from, base_salary, allowance, exempt_allowance, note, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(employee_id, effective_from) DO UPDATE SET base_salary=excluded.base_salary,
          allowance=excluded.allowance, exempt_allowance=excluded.exempt_allowance,
          note=excluded.note, created_by=excluded.created_by`)
        .run(employeeId, effectiveFrom, salary.base_salary, salary.allowance, salary.exempt_allowance,
          noteText, actor);

      // employee_salary reflects what is effective TODAY (future-dated raises stay only in history).
      const activeRow = this.db.prepare(
        'SELECT base_salary, allowance, exempt_allowance FROM salary_history WHERE employee_id = ? AND effective_from <= ? ORDER BY effective_from DESC LIMIT 1',
      ).get(employeeId, today()) as { base_salary: number; allowance: number; exempt_allowance: number } | undefined;
      const effective = activeRow || salary;
      const originBase = previous?.origin_base_salary || salary.base_salary;
      this.db.prepare(`INSERT INTO employee_salary
        (employee_id, base_salary, allowance, exempt_allowance, dependents, insured, insured_salary, origin_base_salary)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(employee_id) DO UPDATE SET base_salary=excluded.base_salary, allowance=excluded.allowance,
          exempt_allowance=excluded.exempt_allowance, dependents=excluded.dependents,
          insured=excluded.insured, insured_salary=excluded.insured_salary,
          origin_base_salary=CASE WHEN employee_salary.origin_base_salary > 0 THEN employee_salary.origin_base_salary ELSE excluded.origin_base_salary END`)
        .run(employeeId, effective.base_salary, effective.allowance, effective.exempt_allowance,
          salary.dependents, salary.insured, salary.insured_salary, originBase);
      // Chỉ tự tạo mốc tăng lương khi thiết lập lương lần đầu; HR sửa tay không bị mốc cũ ghi đè.
      if (meta?.start_date && !previous) this.applyTenureMilestones(employeeId, String(meta.start_date), actor);
    });
    return { previous, salary: this.getSalary(employeeId) };
  }

  /** Idempotently write 6m/1y/2y tenure raise milestones into salary_history and refresh today's salary. */
  applyTenureMilestones(employeeId: number, startDate: string, actor = 'system') {
    if (!validDate(startDate)) return { applied: 0 };
    const current = this.getSalary(employeeId);
    if (!current || !(current.base_salary > 0)) return { applied: 0 };
    const policy = this.getBonusPolicy();
    const originBase = Number(current.origin_base_salary || 0) > 0 ? Number(current.origin_base_salary) : current.base_salary;
    const milestones = tenureRaiseSchedule(startDate, originBase, policy);
    const insert = this.db.prepare(`INSERT OR IGNORE INTO salary_history
      (employee_id, effective_from, base_salary, allowance, exempt_allowance, note, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    let applied = 0;
    for (const milestone of milestones) {
      const active = this.db.prepare(
        'SELECT allowance, exempt_allowance FROM salary_history WHERE employee_id = ? AND effective_from <= ? ORDER BY effective_from DESC LIMIT 1',
      ).get(employeeId, milestone.effective_from) as { allowance: number; exempt_allowance: number } | undefined;
      const info = insert.run(employeeId, milestone.effective_from, milestone.base_salary,
        active ? active.allowance : current.allowance, active ? active.exempt_allowance : current.exempt_allowance,
        milestone.label, actor);
      applied += Number(info.changes);
    }
    const activeToday = this.db.prepare(
      'SELECT base_salary, allowance, exempt_allowance FROM salary_history WHERE employee_id = ? AND effective_from <= ? ORDER BY effective_from DESC LIMIT 1',
    ).get(employeeId, today()) as { base_salary: number; allowance: number; exempt_allowance: number } | undefined;
    if (activeToday) {
      this.db.prepare('UPDATE employee_salary SET base_salary = ?, allowance = ?, exempt_allowance = ? WHERE employee_id = ?')
        .run(activeToday.base_salary, activeToday.allowance, activeToday.exempt_allowance, employeeId);
    }
    return { applied };
  }

  deleteSalary(employeeId: number) {
    const id = positiveId(employeeId);
    const hasPayslips = Boolean(this.db.prepare('SELECT 1 FROM payslips WHERE employee_id = ?').get(id));
    const hasAdvances = Boolean(this.db.prepare('SELECT 1 FROM advance_requests WHERE employee_id = ?').get(id));
    const hasAdjustments = Boolean(this.db.prepare('SELECT 1 FROM payroll_adjustments WHERE employee_id = ?').get(id));
    if (hasPayslips || hasAdvances || hasAdjustments) {
      throw new ConflictException('Nhân viên đã có dữ liệu lương, không thể xóa thiết lập lương');
    }
    return this.transaction(() => {
      this.db.prepare('DELETE FROM salary_history WHERE employee_id = ?').run(id);
      this.db.prepare('DELETE FROM employee_salary WHERE employee_id = ?').run(id);
      return { ok: true };
    });
  }

  salaryHistory(employeeId: number) {
    return this.db.prepare('SELECT * FROM salary_history WHERE employee_id = ? ORDER BY effective_from DESC, id DESC')
      .all(positiveId(employeeId));
  }

  salaryHistoryForEmployees(employeeIds: number[]) {
    const ids = [...new Set(employeeIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
    if (!ids.length) return [];
    return this.db.prepare(`SELECT * FROM salary_history WHERE employee_id IN (${ids.map(() => '?').join(',')}) ORDER BY employee_id, effective_from`)
      .all(...ids);
  }

  listPositionAllowanceRules() {
    return this.db.prepare('SELECT * FROM position_allowance_rules ORDER BY position_id').all();
  }

  upsertPositionAllowanceRule(positionId: number, input: { base_salary?: number; allowance: number; exempt_allowance: number; updated_by?: string }) {
    const pid = positiveId(positionId);
    const baseSalary = Number(input?.base_salary ?? 0);
    const allowance = Number(input?.allowance);
    const exempt = Number(input?.exempt_allowance ?? 0);
    if (!Number.isInteger(baseSalary) || baseSalary < 0 || !Number.isInteger(allowance) || allowance < 0
      || !Number.isInteger(exempt) || exempt < 0 || exempt > allowance) {
      throw new BadRequestException('Định mức lương/phụ cấp không hợp lệ (số nguyên ≥ 0, miễn thuế không lớn hơn tổng phụ cấp)');
    }
    this.db.prepare(`INSERT INTO position_allowance_rules(position_id, base_salary, allowance, exempt_allowance, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, datetime('now','localtime'))
      ON CONFLICT(position_id) DO UPDATE SET base_salary=excluded.base_salary, allowance=excluded.allowance,
        exempt_allowance=excluded.exempt_allowance, updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
      .run(pid, baseSalary, allowance, exempt, String(input?.updated_by || '').slice(0, 200));
    return this.db.prepare('SELECT * FROM position_allowance_rules WHERE position_id = ?').get(pid);
  }

  getBonusPolicy(): BonusPolicyRow {
    return this.db.prepare('SELECT * FROM bonus_policy WHERE id = 1').get() as unknown as BonusPolicyRow;
  }

  updateBonusPolicy(patch: Record<string, unknown>) {
    const current = this.getBonusPolicy() as unknown as Record<string, number>;
    const nonNeg = [
      'attendance_full_amount', 'attendance_max_late', 'attendance_partial_max_late', 'attendance_partial_rate',
      'attendance_max_absent', 'tet_base_amount', 'tet_min_months', 'tet_full_kpi_late_max',
      'tet_kpi_rate_full', 'tet_kpi_normal_late_max', 'tet_kpi_rate_normal', 'tet_kpi_rate_low', 'tet_max_absent',
      'perf_rate_a', 'perf_rate_b', 'perf_min_ot_hours', 'raise_6m_rate', 'raise_1y_rate', 'raise_2y_rate',
    ];
    const next: Record<string, number> = { ...current };
    for (const key of nonNeg) {
      if (patch?.[key] === undefined || patch?.[key] === null || patch?.[key] === '') continue;
      const value = Number(patch[key]);
      if (!Number.isFinite(value) || value < 0 || value > 1e9) throw new BadRequestException(`Tham số thưởng không hợp lệ: ${key}`);
      next[key] = value;
    }
    this.db.prepare(`UPDATE bonus_policy SET
      attendance_full_amount=?, attendance_max_late=?, attendance_partial_max_late=?, attendance_partial_rate=?,
      attendance_max_absent=?, tet_base_amount=?, tet_min_months=?, tet_full_kpi_late_max=?,
      tet_kpi_rate_full=?, tet_kpi_normal_late_max=?, tet_kpi_rate_normal=?, tet_kpi_rate_low=?, tet_max_absent=?,
      perf_rate_a=?, perf_rate_b=?, perf_min_ot_hours=?, raise_6m_rate=?, raise_1y_rate=?, raise_2y_rate=? WHERE id = 1`)
      .run(...nonNeg.map((k) => next[k]));
    return this.getBonusPolicy();
  }

  private async summaryMapForMonth(month: string, employees: Employee[]) {
    const out = new Map<number, { present: number; late: number; absent: number; ot_hours: number }>();
    for (let index = 0; index < employees.length; index += 100) {
      const batch = employees.slice(index, index + 100);
      const rows = await callService('/internal/v1/summary/batch', {
        method: 'POST',
        baseUrl: process.env.ATTENDANCE_SERVICE_URL || DEFAULT_URLS.attendance,
        timeoutEnv: 'ATTENDANCE_SERVICE_TIMEOUT_MS',
        serviceName: 'Attendance Service',
        passThrough4xx: true,
        body: { month, employees: batch.map((employee) => ({ id: employee.id, start_date: employee.start_date || '' })) },
      }) as Array<{ employee_id: number; summary: Summary }>;
      for (const row of rows || []) {
        out.set(Number(row.employee_id), {
          present: Number(row.summary?.present || 0),
          late: Number(row.summary?.late || 0),
          absent: Number(row.summary?.absent || 0),
          ot_hours: Number(row.summary?.ot_hours || 0),
        });
      }
    }
    return out;
  }

  async previewBonus(periodId: number, kind: 'attendance' | 'year_end' | 'performance', yearOverride?: number) {
    const period = this.requirePeriod(periodId);
    if (kind !== 'attendance' && kind !== 'year_end' && kind !== 'performance') throw new BadRequestException('Loại thưởng không hợp lệ');
    const month = String(period.month);
    const year = yearOverride ? Number(yearOverride) : Number(month.slice(0, 4));
    if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new BadRequestException('Năm tính thưởng không hợp lệ');
    const policy = this.getBonusPolicy();
    const employeesRaw = await this.dependency('/internal/v1/employees', 'employee', 'EMPLOYEE_SERVICE_TIMEOUT_MS') as Employee[];
    const employees = (employeesRaw || []).filter((employee) => employee.status !== 'Nghỉ việc');

    const items: Array<{ employee_id: number; code: string; name: string; late: number; absent: number; ot_hours?: number; grade?: string; months?: number; amount: number; note: string }> = [];
    if (kind === 'attendance' || kind === 'performance') {
      const map = await this.summaryMapForMonth(month, employees);
      const salaryRows = kind === 'performance' ? this.db.prepare('SELECT * FROM employee_salary').all() as unknown as Salary[] : [];
      const salaryMap = new Map(salaryRows.map((row) => [Number(row.employee_id), row]));
      for (const employee of employees) {
        const stat = map.get(employee.id) || { present: 0, late: 0, absent: 0, ot_hours: 0 };
        if (kind === 'attendance') {
          const r = calcAttendanceBonus(stat, policy);
          items.push({ employee_id: employee.id, code: employee.code, name: employee.name, late: stat.late, absent: stat.absent, amount: r.amount, note: r.note });
        } else {
          const salary = salaryMap.get(employee.id);
          const r = calcPerformanceBonus(stat, salary ? Number(salary.base_salary) : 0, policy);
          items.push({ employee_id: employee.id, code: employee.code, name: employee.name, late: stat.late, absent: stat.absent, ot_hours: stat.ot_hours, grade: r.grade, amount: r.amount, note: r.note });
        }
      }
    } else {
      const salaryRows = this.db.prepare('SELECT * FROM employee_salary').all() as unknown as Salary[];
      const salaryMap = new Map(salaryRows.map((row) => [Number(row.employee_id), row]));
      const totals = new Map<number, { late: number; absent: number }>();
      for (let m = 1; m <= 12; m++) {
        const map = await this.summaryMapForMonth(`${year}-${String(m).padStart(2, '0')}`, employees);
        for (const employee of employees) {
          const cur = totals.get(employee.id) || { late: 0, absent: 0 };
          const val = map.get(employee.id);
          cur.late += val ? val.late : 0;
          cur.absent += val ? val.absent : 0;
          totals.set(employee.id, cur);
        }
      }
      for (const employee of employees) {
        const stat = totals.get(employee.id) || { late: 0, absent: 0 };
        const salary = salaryMap.get(employee.id);
        const r = calcYearEndBonus({ year, start_date: employee.start_date, base_salary: salary ? Number(salary.base_salary) : 0, late: stat.late, absent: stat.absent }, policy);
        items.push({ employee_id: employee.id, code: employee.code, name: employee.name, late: stat.late, absent: stat.absent, months: r.months, amount: r.amount, note: r.note });
      }
    }
    return { kind, month, year, policy, items };
  }

  applyBonusSuggestions(periodId: number, kind: 'attendance' | 'year_end' | 'performance', items: Array<{ employee_id: number; amount: number; note?: string }>) {
    const period = this.requirePeriod(periodId);
    if (period.status !== 'Nháp') throw new BadRequestException('Kỳ lương đã chốt, không thể cập nhật thưởng');
    const tag = kind === 'attendance' ? 'auto:attendance' : kind === 'year_end' ? 'auto:year_end' : kind === 'performance' ? 'auto:performance' : '';
    if (!tag) throw new BadRequestException('Loại thưởng không hợp lệ');
    const valid = items
      .map((item) => ({ employee_id: positiveId(item.employee_id), amount: Math.round(Number(item.amount)), note: String(item.note || '').slice(0, 200) }))
      .filter((item) => Number.isInteger(item.amount) && item.amount > 0);
    const result = this.transaction(() => {
      const removed = this.db.prepare("DELETE FROM payroll_adjustments WHERE period_id = ? AND type = 'bonus' AND created_by = ?")
        .run(periodId, tag).changes;
      const insert = this.db.prepare(`INSERT INTO payroll_adjustments(period_id, employee_id, type, amount, note, created_by)
        VALUES (?, ?, 'bonus', ?, ?, ?)`);
      for (const item of valid) insert.run(periodId, item.employee_id, item.amount, item.note || 'Thưởng tự động', tag);
      return removed;
    });
    return { ok: true, applied: valid.length, replaced_previous: Number(result || 0) };
  }

  listPeriods(employeeId?: number) {
    if (employeeId) {
      return this.db.prepare(`SELECT p.id, p.month, p.status, p.locked_at FROM payroll_periods p
        JOIN payslips s ON s.period_id = p.id WHERE s.employee_id = ? AND p.status = 'Đã chốt'
        ORDER BY p.month DESC`).all(employeeId);
    }
    return this.db.prepare(`SELECT p.*, COUNT(s.id) headcount, COALESCE(SUM(s.gross),0) total_gross,
      COALESCE(SUM(s.net),0) total_net FROM payroll_periods p
      LEFT JOIN payslips s ON s.period_id = p.id GROUP BY p.id ORDER BY p.month DESC`).all();
  }

  createPeriod(month: string, createdBy: string) {
    if (!validMonth(month)) throw new BadRequestException('Month must use YYYY-MM format');
    try {
      const info = this.db.prepare('INSERT INTO payroll_periods(month, created_by) VALUES (?, ?)')
        .run(month, createdBy);
      return { id: Number(info.lastInsertRowid) };
    } catch (error) {
      if (String(error).includes('UNIQUE constraint failed')) throw new ConflictException(`Kỳ lương ${month} đã tồn tại`);
      throw error;
    }
  }

  listPayslips(periodId: number, employeeId?: number) {
    this.requirePeriod(periodId);
    if (employeeId) {
      return this.db.prepare('SELECT * FROM payslips WHERE period_id = ? AND employee_id = ?')
        .all(periodId, employeeId);
    }
    return this.db.prepare('SELECT * FROM payslips WHERE period_id = ? ORDER BY employee_code').all(periodId);
  }

  listAdjustments(periodId: number) {
    this.requirePeriod(periodId);
    return this.db.prepare('SELECT * FROM payroll_adjustments WHERE period_id = ? ORDER BY employee_id, id')
      .all(periodId);
  }

  createAdjustment(periodId: number, input: {
    employee_id: number; type: string; amount: number; note: string; created_by: string;
  }) {
    const period = this.requirePeriod(periodId);
    if (period.status !== 'Nháp') throw new BadRequestException('Payroll period is locked');
    const result = this.db.prepare(`INSERT INTO payroll_adjustments
      (period_id, employee_id, type, amount, note, created_by) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(periodId, input.employee_id, input.type, input.amount, input.note, input.created_by);
    return { id: Number(result.lastInsertRowid) };
  }

  deleteAdjustment(periodId: number, adjustmentId: number) {
    const period = this.requirePeriod(periodId);
    if (period.status !== 'Nháp') throw new BadRequestException('Payroll period is locked');
    const adjustment = this.db.prepare('SELECT * FROM payroll_adjustments WHERE id = ? AND period_id = ?')
      .get(adjustmentId, periodId) as Record<string, unknown> | undefined;
    if (!adjustment) throw new NotFoundException('Payroll adjustment was not found');
    if (adjustment.type === 'advance'
      && this.db.prepare("SELECT 1 FROM advance_requests WHERE adjustment_id = ? AND status = 'Đã duyệt'").get(adjustmentId)) {
      throw new ConflictException('Khoản ứng đã duyệt không thể xóa khỏi yêu cầu; hãy giữ nguyên để đối soát kỳ lương');
    }
    this.db.prepare('DELETE FROM payroll_adjustments WHERE id = ?').run(adjustmentId);
    return adjustment;
  }

  listAdvanceRequests(employeeId?: number) {
    if (employeeId) {
      return this.db.prepare(`SELECT id, month, amount, note, status, review_note, created_at
        FROM advance_requests WHERE employee_id = ? ORDER BY id DESC LIMIT 100`).all(employeeId);
    }
    return this.db.prepare('SELECT * FROM advance_requests ORDER BY created_at DESC, id DESC LIMIT 500').all();
  }

  getAdvanceRequest(id: number) {
    return this.db.prepare('SELECT * FROM advance_requests WHERE id = ?').get(id) as AdvanceRequest | undefined;
  }

  async advanceSummary(employeeId: number, month: string, excludeRequestId?: number, asOf = today()) {
    if (!validMonth(month)) throw new BadRequestException('Month must use YYYY-MM format');
    if (!validDate(asOf)) throw new BadRequestException('As-of date is invalid');
    const employee = await this.dependency(`/internal/v1/employees/${employeeId}`, 'employee', 'EMPLOYEE_SERVICE_TIMEOUT_MS') as Employee | null;
    if (!employee) throw new NotFoundException('Employee was not found');
    const salary = this.getSalary(employeeId);
    const from = `${month}-01`;
    const to = `${month}-${String(new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate()).padStart(2, '0')}`;
    const cutoff = asOf < to ? asOf : to;
    const settingsPromise = this.dependency('/internal/v1/settings', 'config', 'CONFIG_SERVICE_TIMEOUT_MS');
    const holidaysPromise = this.dependency(`/internal/v1/holidays?from=${from}&to=${to}`, 'config', 'CONFIG_SERVICE_TIMEOUT_MS');
    const attendanceRequest = salary
      ? callService('/internal/v1/summary/batch', {
        method: 'POST',
        baseUrl: process.env.ATTENDANCE_SERVICE_URL || DEFAULT_URLS.attendance,
        timeoutEnv: 'ATTENDANCE_SERVICE_TIMEOUT_MS',
        serviceName: 'Attendance Service',
        passThrough4xx: true,
        body: { month, employees: [{ id: employee.id, start_date: employee.start_date || '' }] },
      })
      : Promise.resolve([]);
    const [settingsValue, holidaysValue, attendanceResult, overtimeResult] = await Promise.all([
      settingsPromise,
      holidaysPromise,
      attendanceRequest,
      salary && cutoff >= from
        ? this.dependency(`/internal/v1/overtime/approved-detail?month=${encodeURIComponent(month)}&to=${encodeURIComponent(cutoff)}`,
          'leave', 'LEAVE_SERVICE_TIMEOUT_MS')
        : Promise.resolve([]),
    ]);
    if (!settingsValue || typeof settingsValue !== 'object' || Array.isArray(settingsValue)) {
      throw new Error('Config Service returned invalid settings');
    }
    if (!Array.isArray(holidaysValue)) {
      throw new Error('Config Service returned invalid holidays');
    }
    const holidays = new Set((holidaysValue as Array<{ date: string }>).map((holiday) => String(holiday.date)));
    const attendanceRows = attendanceResult as Array<{ employee_id: number; summary: Summary; days: AttendanceDay[] }>;
    const attendance = attendanceRows.find((row) => row.employee_id === employeeId);
    let creditedDays = 0;
    if (attendance) {
      for (const day of attendance.days) {
        if (!day.workday || day.date > cutoff || (employee.start_date && String(day.date) < employee.start_date)) continue;
        const leave = day.leave as { paid?: boolean; frac?: number } | null;
        const paidLeave = leave && leave.paid ? Number(leave.frac || 0) : 0;
        const attended = day.check_in && day.check_out ? (Number(day.hours) >= 4 ? 1 : 0.5) : 0;
        creditedDays += Math.min(attended, 1 - (leave ? Number(leave.frac || 0) : 0)) + paidLeave;
      }
    }
    creditedDays = round2(creditedDays);
    const stdDays = attendance ? attendance.summary.std_days : 0;
    const overtimeRows = Array.isArray(overtimeResult) ? overtimeResult as OvertimeDetailRow[] : [];
    const settings = settingsValue as Record<string, string>;
    const employeeOvertime = reconcileOvertimeRows(
      overtimeRows
        .filter((row) => Number(row.employee_id) === employeeId)
        .map((row) => ({ date: String(row.date), hours: Number(row.hours) || 0 })),
      attendance ? attendance.days : [],
      String(settings.overtime_mode || 'require_approval'),
    );
    const overtimePay = calcOvertimePay(salary ? salary.base_salary : 0, stdDays, employeeOvertime, settings, holidays).pay;
    const accruedGross = salary && salary.base_salary > 0 && stdDays > 0
      ? Math.round((salary.base_salary + salary.allowance) * Math.min(1, creditedDays / stdDays)) + overtimePay
      : 0;
    const advances = Number(this.db.prepare(`SELECT COALESCE(SUM(a.amount),0) amount FROM payroll_adjustments a
      JOIN payroll_periods p ON p.id = a.period_id WHERE a.employee_id = ? AND p.month = ? AND a.type = 'advance'`)
      .get(employeeId, month)?.amount || 0);
    const pending = Number(this.db.prepare(`SELECT COALESCE(SUM(amount),0) amount FROM advance_requests
      WHERE employee_id = ? AND month = ? AND status = 'Chờ duyệt' AND (? IS NULL OR id != ?)`)
      .get(employeeId, month, excludeRequestId || null, excludeRequestId || null)?.amount || 0);
    const limit = Math.floor(accruedGross * 0.5);
    return {
      month,
      configured: Boolean(salary && salary.base_salary > 0),
      std_days: stdDays,
      credited_days: creditedDays,
      accrued_gross: accruedGross,
      advance_limit: limit,
      advanced: advances,
      pending,
      available: Math.max(0, limit - advances - pending),
      locked: this.isLocked(month),
    };
  }

  async createAdvanceRequest(input: { employee_id: number; month: string; amount: number; note: string; as_of?: string }) {
    const summary = await this.advanceSummary(input.employee_id, input.month, undefined, input.as_of);
    return this.transaction(() => {
      if (!summary.configured) throw new BadRequestException('Nhân viên chưa được thiết lập lương');
      if (summary.locked) throw new ConflictException('Kỳ lương tháng này đã chốt, không thể ứng lương');
      if (input.amount > summary.available) {
        throw new BadRequestException(`Số tiền vượt hạn mức ứng còn lại (${summary.available} đồng)`);
      }
      const info = this.db.prepare('INSERT INTO advance_requests(employee_id, month, amount, note) VALUES (?, ?, ?, ?)')
        .run(input.employee_id, input.month, input.amount, input.note);
      return { id: Number(info.lastInsertRowid), month: input.month };
    });
  }

  async decideAdvanceRequest(id: number, input: {
    action: 'approve' | 'reject'; reviewed_by: string; review_note: string; as_of?: string;
  }) {
    const current = this.getAdvanceRequest(id);
    if (!current) throw new NotFoundException('Advance request was not found');
    if (current.status !== 'Chờ duyệt') throw new ConflictException('Yêu cầu này đã được xử lý');
    const employee = await this.dependency(`/internal/v1/employees/${current.employee_id}`, 'employee', 'EMPLOYEE_SERVICE_TIMEOUT_MS') as Employee | null;
    if (!employee) throw new NotFoundException('Employee was not found');
    const summary = input.action === 'approve'
      ? await this.advanceSummary(Number(current.employee_id), String(current.month), id, input.as_of)
      : null;
    return this.transaction(() => {
      const request = this.getAdvanceRequest(id);
      if (!request) throw new NotFoundException('Advance request was not found');
      if (request.status !== 'Chờ duyệt') throw new ConflictException('Yêu cầu này đã được xử lý');
      const result = { ...request, code: employee.code, name: employee.name, email: employee.email,
        employee_status: employee.status, start_date: employee.start_date };
      if (input.action === 'reject') {
        this.db.prepare(`UPDATE advance_requests SET status = 'Từ chối', reviewed_by = ?, review_note = ?,
          decided_at = datetime('now','localtime') WHERE id = ? AND status = 'Chờ duyệt'`)
          .run(input.reviewed_by, input.review_note, id);
        return { request: result };
      }
      if (employee.status === 'Nghỉ việc') throw new BadRequestException('Nhân viên đã nghỉ việc');
      if (!summary?.configured) throw new BadRequestException('Nhân viên chưa được thiết lập lương');
      if (summary.locked) throw new ConflictException('Kỳ lương đã chốt, không thể duyệt yêu cầu ứng');
      if (String(request.month) > String(input.as_of || today()).slice(0, 7)) {
        throw new ConflictException('Chưa thể duyệt yêu cầu cho kỳ lương tương lai');
      }
      if (Number(request.amount) > summary.available) {
        throw new ConflictException('Hạn mức ứng đã thay đổi; yêu cầu vượt số tiền hiện có');
      }
      const periodRow = this.db.prepare('SELECT id FROM payroll_periods WHERE month = ?').get(request.month) as { id: number } | undefined;
      const periodId = periodRow ? periodRow.id : Number(this.db.prepare(
        'INSERT INTO payroll_periods(month, created_by) VALUES (?, ?)',
      ).run(request.month, input.reviewed_by).lastInsertRowid);
      const note = `Ứng lương theo yêu cầu #${id}${request.note ? ` – ${request.note}` : ''}`;
      const adjustment = this.db.prepare(`INSERT INTO payroll_adjustments
        (period_id, employee_id, type, amount, note, created_by) VALUES (?, ?, 'advance', ?, ?, ?)`)
        .run(periodId, request.employee_id, request.amount, note, input.reviewed_by);
      this.db.prepare(`UPDATE advance_requests SET status = 'Đã duyệt', reviewed_by = ?, review_note = ?,
        adjustment_id = ?, decided_at = datetime('now','localtime') WHERE id = ? AND status = 'Chờ duyệt'`)
        .run(input.reviewed_by, input.review_note, Number(adjustment.lastInsertRowid), id);
      return { request: result };
    });
  }

  async calculate(periodId: number) {
    const period = this.requirePeriod(periodId);
    if (period.status !== 'Nháp') throw new BadRequestException('Kỳ lương đã chốt, không thể tính lại');
    const month = String(period.month);
    const employees = await this.dependency('/internal/v1/employees', 'employee', 'EMPLOYEE_SERVICE_TIMEOUT_MS') as Employee[];
    const active = employees.filter((employee) => employee.status !== 'Nghỉ việc');
    const settingsValue = await this.dependency('/internal/v1/settings', 'config', 'CONFIG_SERVICE_TIMEOUT_MS');
    if (!settingsValue || typeof settingsValue !== 'object' || Array.isArray(settingsValue)) {
      throw new Error('Config Service returned invalid payroll settings');
    }
    const settings = settingsValue as Record<string, string>;
    const daysInMonth = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
    const monthEnd = `${month}-${String(daysInMonth).padStart(2, '0')}`;
    const holidaysValue = await this.dependency(`/internal/v1/holidays?from=${month}-01&to=${monthEnd}`,
      'config', 'CONFIG_SERVICE_TIMEOUT_MS');
    if (!Array.isArray(holidaysValue)) throw new Error('Config Service returned invalid holidays');
    const holidays = new Set((holidaysValue as Array<{ date: string }>).map((holiday) => String(holiday.date)));
    const attendanceSummaries: Array<{ employee_id: number; summary: Summary; days?: AttendanceDay[] }> = [];
    for (let index = 0; index < active.length; index += 100) {
      const batch = active.slice(index, index + 100);
      const summaries = await callService('/internal/v1/summary/batch', {
        method: 'POST',
        baseUrl: process.env.ATTENDANCE_SERVICE_URL || DEFAULT_URLS.attendance,
        timeoutEnv: 'ATTENDANCE_SERVICE_TIMEOUT_MS',
        serviceName: 'Attendance Service',
        passThrough4xx: true,
        body: { month, employees: batch.map((employee) => ({ id: employee.id, start_date: employee.start_date || '' })) },
      }) as Array<{ employee_id: number; summary: Summary; days?: AttendanceDay[] }>;
      attendanceSummaries.push(...summaries);
    }
    const overtimeRows = await this.dependency(`/internal/v1/overtime/approved-detail?month=${encodeURIComponent(month)}`,
      'leave', 'LEAVE_SERVICE_TIMEOUT_MS');
    if (!Array.isArray(overtimeRows)) throw new Error('Leave Service returned invalid overtime detail');
    const overtimeByEmployee = groupOvertimeByEmployee(overtimeRows as OvertimeDetailRow[]);
    const attendanceDaysById = new Map(attendanceSummaries.map((row) => [row.employee_id, row.days || []]));
    const historyByEmployee = new Map<number, Array<{ effective_from: string; base_salary: number; allowance: number; exempt_allowance: number }>>();
    for (const row of this.salaryHistoryForEmployees(active.map((employee) => employee.id)) as Array<{ employee_id: number; effective_from: string; base_salary: number; allowance: number; exempt_allowance: number }>) {
      const list = historyByEmployee.get(Number(row.employee_id)) || [];
      list.push(row);
      historyByEmployee.set(Number(row.employee_id), list);
    }
    const salaryRows = this.db.prepare('SELECT * FROM employee_salary').all() as unknown as Salary[];
    const salaries = new Map(salaryRows.map((salary) => [salary.employee_id, salary]));
    const adjustmentRows = this.db.prepare(`SELECT employee_id, type, SUM(amount) amount
      FROM payroll_adjustments WHERE period_id = ? GROUP BY employee_id, type`).all(periodId) as Array<{
        employee_id: number; type: string; amount: number;
      }>;
    const adjustments = new Map<number, { bonus?: number; penalty?: number; advance?: number }>();
    adjustmentRows.forEach((row) => {
      const current = adjustments.get(row.employee_id) || {};
      if (row.type === 'bonus' || row.type === 'penalty' || row.type === 'advance') current[row.type] = row.amount;
      adjustments.set(row.employee_id, current);
    });
    const attendanceById = new Map(attendanceSummaries.map((summary) => [summary.employee_id, summary.summary]));
    const skipped: string[] = [];
    const negative: string[] = [];
    const slips: PayslipInput[] = [];
    for (const employee of active) {
      const salary = salaries.get(employee.id);
      if (!salary || salary.base_salary <= 0) {
        skipped.push(`${employee.code} - ${employee.name}`);
        continue;
      }
      const summary = attendanceById.get(employee.id);
      if (!summary) throw new Error(`Attendance Service omitted employee ${employee.id} from payroll summary`);
      const otRows = reconcileOvertimeRows(
        overtimeByEmployee.get(employee.id) || [],
        attendanceDaysById.get(employee.id) || [],
        String(settings.overtime_mode || 'require_approval'),
      );
      const overtime = calcOvertimePay(salary.base_salary, summary.std_days, otRows, settings, holidays);
      const prorated = prorateMonthlySalary(month, attendanceDaysById.get(employee.id) || [], summary, salary,
        historyByEmployee.get(employee.id) || []);
      const calculated = calcPayslip(salary, summary, settings, adjustments.get(employee.id) || {},
        { hours: overtime.hours, pay: overtime.pay }, prorated);
      if (calculated.net < 0) negative.push(`${employee.code} - ${employee.name}`);
      slips.push({
        period_id: periodId,
        employee_id: employee.id,
        employee_code: employee.code,
        employee_name: employee.name,
        department: employee.department || '',
        std_days: summary.std_days,
        paid_days: round2(summary.present + summary.paid_leave),
        present_days: summary.present,
        paid_leave_days: summary.paid_leave,
        unpaid_leave_days: summary.unpaid_leave,
        absent_days: summary.absent,
        ...calculated,
      });
    }
    const unappliedAdjustments = [...adjustments.keys()].filter((employeeId) =>
      !slips.some((slip) => slip.employee_id === employeeId)).length;
    this.transaction(() => {
      const current = this.requirePeriod(periodId);
      if (current.status !== 'Nháp') throw new ConflictException('Kỳ lương đã được thay đổi, vui lòng tải lại và thử lại');
      this.db.prepare('DELETE FROM payslips WHERE period_id = ?').run(periodId);
      const insert = this.db.prepare(`INSERT INTO payslips
        (period_id, employee_id, employee_code, employee_name, department, std_days, paid_days, present_days,
         paid_leave_days, unpaid_leave_days, absent_days, base_salary, allowance, gross, insurance, dependents,
         taxable, tax, net, bonus, penalty, advance, overtime_hours, overtime_pay)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      slips.forEach((slip) => insert.run(
        slip.period_id, slip.employee_id, slip.employee_code, slip.employee_name, slip.department,
        slip.std_days, slip.paid_days, slip.present_days, slip.paid_leave_days, slip.unpaid_leave_days,
        slip.absent_days, slip.base_salary, slip.allowance, slip.gross, slip.insurance, slip.dependents,
        slip.taxable, slip.tax, slip.net, slip.bonus, slip.penalty, slip.advance, slip.overtime_hours, slip.overtime_pay,
      ));
    });
    const end = monthEnd;
    return {
      count: slips.length,
      skipped,
      negative,
      unapplied_adjustments: unappliedAdjustments,
      warning: end >= today() ? 'Tháng này chưa kết thúc nên ngày công chưa đầy đủ. Hãy tính lại sau khi hết tháng.' : '',
    };
  }

  lockPeriod(periodId: number) {
    const period = this.requirePeriod(periodId);
    if (period.status === 'Đã chốt') throw new BadRequestException('Kỳ lương đã được chốt');
    if (!this.db.prepare('SELECT 1 FROM payslips WHERE period_id = ?').get(periodId)) {
      throw new BadRequestException('Chưa có phiếu lương, hãy bấm Tính lương trước');
    }
    const result = this.db.prepare(`UPDATE payroll_periods SET status = 'Đã chốt',
      locked_at = datetime('now','localtime') WHERE id = ? AND status = 'Nháp'`).run(periodId);
    if (result.changes !== 1) throw new ConflictException('Kỳ lương đã được thay đổi, vui lòng tải lại và thử lại');
    return this.db.prepare('SELECT DISTINCT employee_id FROM payslips WHERE period_id = ?').all(periodId)
      .map((row) => (row as { employee_id: number }).employee_id);
  }

  unlockPeriod(periodId: number) {
    const period = this.requirePeriod(periodId);
    this.db.prepare("UPDATE payroll_periods SET status = 'Nháp', locked_at = NULL WHERE id = ?").run(periodId);
    return period;
  }

  deletePeriod(periodId: number) {
    const period = this.requirePeriod(periodId);
    if (period.status !== 'Nháp') throw new BadRequestException('Chỉ xóa được kỳ lương ở trạng thái Nháp');
    if (this.db.prepare("SELECT 1 FROM advance_requests WHERE month = ? AND status = 'Đã duyệt'").get(String(period.month))) {
      throw new ConflictException('Kỳ lương có khoản ứng đã duyệt, không thể xóa để tránh mất dữ liệu đối soát');
    }
    this.db.prepare('DELETE FROM payroll_periods WHERE id = ?').run(periodId);
    return period;
  }

  lockStatus(from?: string, to?: string, month?: string) {
    if (month) {
      if (!validMonth(month)) throw new BadRequestException('Month must use YYYY-MM format');
      return { locked: this.isLocked(month) };
    }
    if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
      throw new BadRequestException('Payroll date range is invalid');
    }
    const locked = Boolean(this.db.prepare(`SELECT 1 FROM payroll_periods WHERE status = 'Đã chốt'
      AND month BETWEEN substr(?, 1, 7) AND substr(?, 1, 7) LIMIT 1`).get(from, to));
    return { locked };
  }

  hasPayrollData(employeeId: number) {
    const hasPayslips = Boolean(this.db.prepare('SELECT 1 FROM payslips WHERE employee_id = ?').get(employeeId));
    const hasAdvances = Boolean(this.db.prepare('SELECT 1 FROM advance_requests WHERE employee_id = ?').get(employeeId));
    const hasSalary = Boolean(this.db.prepare('SELECT 1 FROM employee_salary WHERE employee_id = ?').get(employeeId));
    const hasAdjustments = Boolean(this.db.prepare('SELECT 1 FROM payroll_adjustments WHERE employee_id = ?').get(employeeId));
    return { has_payslips: hasPayslips, has_advances: hasAdvances, has_salary: hasSalary, has_adjustments: hasAdjustments };
  }

  payrollCost(month: string, department?: string) {
    if (!validMonth(month)) throw new BadRequestException('Month must use YYYY-MM format');
    let sql = `SELECT s.department, COUNT(*) AS headcount, SUM(s.gross) AS gross, SUM(s.net) AS net
      FROM payslips s JOIN payroll_periods p ON p.id = s.period_id
      WHERE p.month = ? AND p.status = 'Đã chốt'`;
    const args: Array<string> = [month];
    if (department !== undefined) {
      sql += ' AND s.department = ?';
      args.push(department);
    }
    return this.db.prepare(`${sql} GROUP BY s.department ORDER BY s.department`).all(...args);
  }

  payrollTrend() {
    return this.db.prepare(`SELECT p.month, COUNT(s.id) headcount, SUM(s.gross) gross, SUM(s.net) net
      FROM payroll_periods p JOIN payslips s ON s.period_id = p.id
      WHERE p.status = 'Đã chốt' GROUP BY p.id ORDER BY p.month DESC LIMIT 6`).all().reverse();
  }

  migrateLegacy(input: {
    salaries?: Array<Record<string, unknown>>;
    periods?: Array<Record<string, unknown>>;
    payslips?: Array<Record<string, unknown>>;
    adjustments?: Array<Record<string, unknown>>;
    advances?: Array<Record<string, unknown>>;
  }) {
    const salaries = input?.salaries || [];
    const periods = input?.periods || [];
    const slips = input?.payslips || [];
    const adjustments = input?.adjustments || [];
    const advances = input?.advances || [];
    if ([salaries, periods, slips, adjustments, advances].some((rows) => !Array.isArray(rows) || rows.length > 500)) {
      throw new BadRequestException('Payroll migration batches must not exceed 500 rows per table');
    }
    this.transaction(() => {
      const insertSalary = this.db.prepare(`INSERT OR IGNORE INTO employee_salary
        (employee_id, base_salary, allowance, exempt_allowance, dependents, insured, insured_salary)
        VALUES (?, ?, ?, ?, ?, ?, ?)`);
      salaries.forEach((row) => insertSalary.run(
        positiveId(row.employee_id), Number(row.base_salary), Number(row.allowance), Number(row.exempt_allowance),
        Number(row.dependents), Number(row.insured), Number(row.insured_salary),
      ));
      const insertPeriod = this.db.prepare(`INSERT OR IGNORE INTO payroll_periods
        (id, month, status, created_by, created_at, locked_at) VALUES (?, ?, ?, ?, ?, ?)`);
      periods.forEach((row) => {
        if (!validMonth(String(row.month)) || !['Nháp', 'Đã chốt'].includes(String(row.status))) {
          throw new BadRequestException('Legacy payroll period is invalid');
        }
        insertPeriod.run(positiveId(row.id), String(row.month), String(row.status), String(row.created_by || ''),
          String(row.created_at || ''), row.locked_at == null ? null : String(row.locked_at));
      });
      const insertAdjustment = this.db.prepare(`INSERT OR IGNORE INTO payroll_adjustments
        (id, period_id, employee_id, type, amount, note, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      adjustments.forEach((row) => insertAdjustment.run(
        positiveId(row.id), positiveId(row.period_id), positiveId(row.employee_id), String(row.type),
        Number(row.amount), String(row.note || ''), String(row.created_by || ''), String(row.created_at || ''),
      ));
      const insertSlip = this.db.prepare(`INSERT OR IGNORE INTO payslips
        (id, period_id, employee_id, employee_code, employee_name, department, std_days, paid_days,
         present_days, paid_leave_days, unpaid_leave_days, absent_days, base_salary, allowance, gross,
         insurance, dependents, taxable, tax, net, bonus, penalty, advance, overtime_hours, overtime_pay)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      slips.forEach((row) => insertSlip.run(
        positiveId(row.id), positiveId(row.period_id), positiveId(row.employee_id), String(row.employee_code),
        String(row.employee_name), String(row.department || ''), Number(row.std_days), Number(row.paid_days),
        Number(row.present_days), Number(row.paid_leave_days), Number(row.unpaid_leave_days), Number(row.absent_days),
        Number(row.base_salary), Number(row.allowance), Number(row.gross), Number(row.insurance),
        Number(row.dependents), Number(row.taxable), Number(row.tax), Number(row.net), Number(row.bonus || 0),
        Number(row.penalty || 0), Number(row.advance || 0), Number(row.overtime_hours || 0), Number(row.overtime_pay || 0),
      ));
      const insertAdvance = this.db.prepare(`INSERT OR IGNORE INTO advance_requests
        (id, employee_id, month, amount, note, status, reviewed_by, review_note, adjustment_id, created_at, decided_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      advances.forEach((row) => {
        if (!validMonth(String(row.month)) || !['Chờ duyệt', 'Đã duyệt', 'Từ chối'].includes(String(row.status))) {
          throw new BadRequestException('Legacy advance request is invalid');
        }
        insertAdvance.run(positiveId(row.id), positiveId(row.employee_id), String(row.month), Number(row.amount),
          String(row.note || ''), String(row.status), String(row.reviewed_by || ''), String(row.review_note || ''),
          row.adjustment_id == null ? null : positiveId(row.adjustment_id), String(row.created_at || ''),
          row.decided_at == null ? null : String(row.decided_at));
      });
    });
    return {
      migrated_salaries: salaries.length,
      migrated_periods: periods.length,
      migrated_payslips: slips.length,
      migrated_adjustments: adjustments.length,
      migrated_advances: advances.length,
    };
  }

  migrationRecords(collection: string, ids: string) {
    const values = ids.split(',').map((id) => positiveId(id.trim()));
    if (!values.length || values.length > 100) throw new BadRequestException('Migration verification supports 1 to 100 IDs');
    const queries: Record<string, { sql: string; column: string }> = {
      salaries: { sql: 'SELECT * FROM employee_salary WHERE employee_id', column: 'employee_id' },
      periods: { sql: 'SELECT * FROM payroll_periods WHERE id', column: 'id' },
      payslips: { sql: 'SELECT * FROM payslips WHERE id', column: 'id' },
      adjustments: { sql: 'SELECT * FROM payroll_adjustments WHERE id', column: 'id' },
      advances: { sql: 'SELECT * FROM advance_requests WHERE id', column: 'id' },
    };
    const query = queries[collection];
    if (!query) throw new BadRequestException('Unknown payroll migration collection');
    return this.db.prepare(`${query.sql} IN (${values.map(() => '?').join(',')})`).all(...values);
  }
}

@Controller()
class PayrollController {
  constructor(private readonly payroll: PayrollService) {}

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
    return { status: 'ok', service: 'hrm-payroll-service' };
  }

  @Get('/internal/v1/payroll/salaries')
  listSalaries(@Headers('x-internal-service-token') token: string | undefined, @Query('employee_ids') ids?: string) {
    this.authorize(token);
    return this.payroll.listSalaries(ids);
  }

  @Put('/internal/v1/payroll/salaries/:employeeId')
  upsertSalary(@Headers('x-internal-service-token') token: string | undefined, @Param('employeeId') employeeId: string,
    @Body() body: Omit<Salary, 'employee_id'> & { effective_from?: string; note?: string; created_by?: string; start_date?: string }) {
    this.authorize(token);
    return this.payroll.upsertSalary(positiveId(employeeId), body, {
      effective_from: body?.effective_from, note: body?.note, created_by: body?.created_by, start_date: body?.start_date,
    });
  }

  @Post('/internal/v1/payroll/salaries/:employeeId/sync-tenure')
  syncTenure(@Headers('x-internal-service-token') token: string | undefined, @Param('employeeId') employeeId: string,
    @Body() body: { start_date?: string; created_by?: string }) {
    this.authorize(token);
    return this.payroll.applyTenureMilestones(positiveId(employeeId), String(body?.start_date || ''), String(body?.created_by || 'system'));
  }

  @Delete('/internal/v1/payroll/salaries/:employeeId')
  deleteSalary(@Headers('x-internal-service-token') token: string | undefined, @Param('employeeId') employeeId: string) {
    this.authorize(token);
    return this.payroll.deleteSalary(positiveId(employeeId));
  }

  @Get('/internal/v1/payroll/salaries/:employeeId/history')
  salaryHistory(@Headers('x-internal-service-token') token: string | undefined, @Param('employeeId') employeeId: string) {
    this.authorize(token);
    return this.payroll.salaryHistory(positiveId(employeeId));
  }

  @Get('/internal/v1/payroll/position-allowances')
  positionAllowanceRules(@Headers('x-internal-service-token') token: string | undefined) {
    this.authorize(token);
    return this.payroll.listPositionAllowanceRules();
  }

  @Put('/internal/v1/payroll/position-allowances/:positionId')
  savePositionAllowanceRule(@Headers('x-internal-service-token') token: string | undefined, @Param('positionId') positionId: string,
    @Body() body: { base_salary?: number; allowance: number; exempt_allowance: number; updated_by?: string }) {
    this.authorize(token);
    return this.payroll.upsertPositionAllowanceRule(positiveId(positionId), body || {});
  }

  @Get('/internal/v1/payroll/bonus-policy')
  bonusPolicy(@Headers('x-internal-service-token') token: string | undefined) {
    this.authorize(token);
    return this.payroll.getBonusPolicy();
  }

  @Put('/internal/v1/payroll/bonus-policy')
  updateBonusPolicy(@Headers('x-internal-service-token') token: string | undefined, @Body() body: Record<string, unknown>) {
    this.authorize(token);
    return this.payroll.updateBonusPolicy(body || {});
  }

  @Get('/internal/v1/payroll/periods/:id/bonus-preview')
  bonusPreview(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string,
    @Query('kind') kind: string, @Query('year') year?: string) {
    this.authorize(token);
    return this.payroll.previewBonus(positiveId(id), kind as 'attendance' | 'year_end' | 'performance', year ? Number(year) : undefined);
  }

  @Post('/internal/v1/payroll/periods/:id/bonus-apply')
  applyBonusSuggestions(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string,
    @Body() body: { kind: 'attendance' | 'year_end' | 'performance'; items: Array<{ employee_id: number; amount: number; note?: string }> }) {
    this.authorize(token);
    return this.payroll.applyBonusSuggestions(positiveId(id), body?.kind, Array.isArray(body?.items) ? body.items : []);
  }

  @Get('/internal/v1/payroll/periods')
  listPeriods(@Headers('x-internal-service-token') token: string | undefined, @Query('employee_id') employeeId?: string) {
    this.authorize(token);
    return this.payroll.listPeriods(employeeId ? positiveId(employeeId) : undefined);
  }

  @Post('/internal/v1/payroll/periods')
  createPeriod(@Headers('x-internal-service-token') token: string | undefined, @Body() body: { month: string; created_by: string }) {
    this.authorize(token);
    return this.payroll.createPeriod(String(body?.month || ''), String(body?.created_by || ''));
  }

  @Get('/internal/v1/payroll/periods/:id')
  getPeriod(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string) {
    this.authorize(token);
    return this.payroll.findPeriod(positiveId(id));
  }

  @Get('/internal/v1/payroll/periods/:id/payslips')
  listPayslips(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string,
    @Query('employee_id') employeeId?: string) {
    this.authorize(token);
    return this.payroll.listPayslips(positiveId(id), employeeId ? positiveId(employeeId) : undefined);
  }

  @Post('/internal/v1/payroll/periods/:id/calculate')
  calculate(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string) {
    this.authorize(token);
    return this.payroll.calculate(positiveId(id));
  }

  @Post('/internal/v1/payroll/periods/:id/lock')
  lockPeriod(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string) {
    this.authorize(token);
    return { employee_ids: this.payroll.lockPeriod(positiveId(id)) };
  }

  @Post('/internal/v1/payroll/periods/:id/unlock')
  unlockPeriod(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string) {
    this.authorize(token);
    return this.payroll.unlockPeriod(positiveId(id));
  }

  @Delete('/internal/v1/payroll/periods/:id')
  deletePeriod(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string) {
    this.authorize(token);
    return this.payroll.deletePeriod(positiveId(id));
  }

  @Get('/internal/v1/payroll/periods/:id/adjustments')
  listAdjustments(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string) {
    this.authorize(token);
    return this.payroll.listAdjustments(positiveId(id));
  }

  @Post('/internal/v1/payroll/periods/:id/adjustments')
  createAdjustment(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string,
    @Body() body: { employee_id: number; type: string; amount: number; note: string; created_by: string }) {
    this.authorize(token);
    return this.payroll.createAdjustment(positiveId(id), body);
  }

  @Delete('/internal/v1/payroll/periods/:id/adjustments/:adjustmentId')
  deleteAdjustment(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string,
    @Param('adjustmentId') adjustmentId: string) {
    this.authorize(token);
    return this.payroll.deleteAdjustment(positiveId(id), positiveId(adjustmentId));
  }

  @Get('/internal/v1/payroll/advances')
  listAdvanceRequests(@Headers('x-internal-service-token') token: string | undefined, @Query('employee_id') employeeId?: string) {
    this.authorize(token);
    return this.payroll.listAdvanceRequests(employeeId ? positiveId(employeeId) : undefined);
  }

  @Get('/internal/v1/payroll/advances/:id')
  getAdvanceRequest(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string) {
    this.authorize(token);
    return this.payroll.getAdvanceRequest(positiveId(id)) || null;
  }

  @Post('/internal/v1/payroll/advances')
  createAdvanceRequest(@Headers('x-internal-service-token') token: string | undefined,
    @Body() body: { employee_id: number; month: string; amount: number; note: string; as_of?: string }) {
    this.authorize(token);
    return this.payroll.createAdvanceRequest(body);
  }

  @Put('/internal/v1/payroll/advances/:id/decision')
  decideAdvanceRequest(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string,
    @Body() body: { action: 'approve' | 'reject'; reviewed_by: string; review_note: string; as_of?: string }) {
    this.authorize(token);
    return this.payroll.decideAdvanceRequest(positiveId(id), body);
  }

  @Get('/internal/v1/payroll/advance-summary')
  advanceSummary(@Headers('x-internal-service-token') token: string | undefined, @Query('employee_id') employeeId: string,
    @Query('month') month: string, @Query('exclude_request_id') excludeId?: string, @Query('as_of') asOf?: string) {
    this.authorize(token);
    return this.payroll.advanceSummary(positiveId(employeeId), month,
      excludeId ? positiveId(excludeId) : undefined, asOf);
  }

  @Get('/internal/v1/payroll/lock-status')
  lockStatus(@Headers('x-internal-service-token') token: string | undefined, @Query('from') from?: string,
    @Query('to') to?: string, @Query('month') month?: string) {
    this.authorize(token);
    return this.payroll.lockStatus(from, to, month);
  }

  @Get('/internal/v1/payroll/employees/:id/has-data')
  hasPayrollData(@Headers('x-internal-service-token') token: string | undefined, @Param('id') id: string) {
    this.authorize(token);
    return this.payroll.hasPayrollData(positiveId(id));
  }

  @Get('/internal/v1/payroll/stats/cost')
  payrollCost(@Headers('x-internal-service-token') token: string | undefined, @Query('month') month: string,
    @Query('department') department?: string) {
    this.authorize(token);
    return this.payroll.payrollCost(month, department);
  }

  @Get('/internal/v1/payroll/stats/trend')
  payrollTrend(@Headers('x-internal-service-token') token: string | undefined) {
    this.authorize(token);
    return this.payroll.payrollTrend();
  }

  @Post('/internal/v1/migrate')
  migrateLegacy(@Headers('x-internal-service-token') token: string | undefined,
    @Body() body: Parameters<PayrollService['migrateLegacy']>[0]) {
    this.authorize(token);
    return this.payroll.migrateLegacy(body);
  }

  @Get('/internal/v1/migration-records/:collection')
  migrationRecords(@Headers('x-internal-service-token') token: string | undefined,
    @Param('collection') collection: string, @Query('ids') ids: string) {
    this.authorize(token);
    return this.payroll.migrationRecords(collection, ids);
  }
}

@Module({
  controllers: [PayrollController],
  providers: [PayrollService],
})
export class PayrollServiceModule {}
