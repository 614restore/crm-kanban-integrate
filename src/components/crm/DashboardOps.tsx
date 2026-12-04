import React, { useEffect, useMemo, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { useCRM } from '@/lib/crmStore';
import { formatCurrency, toQuoteSummary } from '@/lib/crmData';
import { quoteContractValue } from '@/lib/dashboardMetrics';
import { Camera, Ruler, Trophy, HardHat, Receipt, ChevronRight } from 'lucide-react';

/**
 * Production dashboard panels: photos uploaded today, ordering measurements, the sales leaderboard
 * (signed contract value by rep for the week, month or year), the work schedule (jobs completed
 * yesterday, working today, coming up in 30 days) and accounts receivable by age.
 */

type Period = 'week' | 'month' | 'ytd';

const startOf = (p: Period, now = new Date()) => {
  if (p === 'ytd') return new Date(now.getFullYear(), 0, 1);
  if (p === 'month') return new Date(now.getFullYear(), now.getMonth(), 1);
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); // Monday
  return d;
};
const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((s) => s[0]?.toUpperCase()).join('') || '?';

const AGE_BUCKETS = [
  { id: 'current', label: 'Current', color: 'bg-green-500', text: 'text-green-700' },
  { id: '1-30', label: '1–30 days', color: 'bg-yellow-400', text: 'text-yellow-700' },
  { id: '31-60', label: '31–60 days', color: 'bg-orange-400', text: 'text-orange-700' },
  { id: '61-90', label: '61–90 days', color: 'bg-orange-600', text: 'text-orange-800' },
  { id: '90+', label: 'Over 90 days', color: 'bg-red-500', text: 'text-red-700' },
] as const;

export default function DashboardOps() {
  const { state, dispatch } = useCRM();
  const companyId = state.companyId;
  const [period, setPeriod] = useState<Period>('month');
  const [photosToday, setPhotosToday] = useState<number | null>(null);
  const [members, setMembers] = useState<{ user_id: string; full_name: string }[]>([]);
  const [sold, setSold] = useState<
    { id: string; by: string | null; at: string; value: number; signed: string | null; stage: string | null }[]
  >([]);
  const [workOrders, setWorkOrders] = useState<any[]>([]);
  const [crew, setCrew] = useState<any[]>([]);
  const [invoices, setInvoices] = useState<any[]>([]);
  const [payments, setPayments] = useState<{ quote_id: string | null; amount: number }[]>([]);

  useEffect(() => {
    if (!companyId) return;
    let cancelled = false;
    const load = async () => {
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
      const [photoRes, docPhotoRes, memberRes, quoteRes, woRes, invRes, crewRes, payRes] = await Promise.all([
        supabase
          .from('quote_photos')
          .select('id, quotes!inner(company_id)', { count: 'exact', head: true })
          .eq('quotes.company_id', companyId)
          .gte('created_at', today),
        supabase
          .from('documents')
          .select('id', { count: 'exact', head: true })
          .eq('company_id', companyId)
          .eq('type', 'photo')
          .gte('created_at', today),
        supabase.from('team_members').select('user_id, full_name').eq('company_id', companyId),
        supabase
          .from('quotes')
          .select('id, contact_id, customer_id, quote_number, status, good_total, better_total, best_total, selected_tier, include_better, include_best, use_manual_totals, manual_good_total, manual_better_total, manual_best_total, created_at, created_by, signed_at, contingency_signed_at, is_inspection_report, job_stage')
          .eq('company_id', companyId)
          .or('signed_at.not.is.null,contingency_signed_at.not.is.null'),
        supabase
          .from('work_orders')
          .select('id, status, scheduled_date, start_date, completion_date, completed_at')
          .eq('company_id', companyId),
        supabase
          .from('invoices')
          .select('id, quote_id, status, total, due_date, issued_date, paid_at, payment_records')
          .eq('company_id', companyId),
        supabase.from('crew_schedules').select('id, status, scheduled_date, updated_at').eq('company_id', companyId),
        supabase.from('payments').select('quote_id, amount').eq('company_id', companyId),
      ]);
      if (cancelled) return;
      setPhotosToday((photoRes.count ?? 0) + (docPhotoRes.count ?? 0));
      setMembers((memberRes.data as any[]) ?? []);
      setSold(
        ((quoteRes.data as any[]) ?? [])
          .filter((q) => !q.is_inspection_report)
          .map((q) => ({
            id: q.id as string,
            signed: (q.signed_at ?? null) as string | null,
            stage: (q.job_stage ?? null) as string | null,
            by: q.created_by as string | null,
            at: (q.signed_at ?? q.contingency_signed_at) as string,
            value: quoteContractValue(toQuoteSummary(q)),
          })),
      );
      setWorkOrders((woRes.data as any[]) ?? []);
      setInvoices((invRes.data as any[]) ?? []);
      setCrew((crewRes.data as any[]) ?? []);
      setPayments(((payRes.data as any[]) ?? []).map((p) => ({ quote_id: p.quote_id, amount: Number(p.amount) || 0 })));
    };
    void load();
    const timer = window.setInterval(load, 120000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [companyId]);

  // Leaderboard: signed contract value per rep in the chosen period.
  const leaders = useMemo(() => {
    const from = startOf(period).getTime();
    const totals = new Map<string, { value: number; deals: number }>();
    for (const s of sold) {
      if (!s.at || new Date(s.at).getTime() < from) continue;
      const key = s.by ?? 'unassigned';
      const t = totals.get(key) ?? { value: 0, deals: 0 };
      t.value += s.value;
      t.deals += 1;
      totals.set(key, t);
    }
    return [...totals.entries()]
      .map(([by, t]) => ({ name: members.find((m) => m.user_id === by)?.full_name || 'Unassigned', ...t }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 5);
  }, [sold, members, period]);
  const topValue = leaders[0]?.value || 1;

  // Work schedule.
  const schedule = useMemo(() => {
    const now = new Date();
    const today = dayKey(now);
    const y = new Date(now);
    y.setDate(y.getDate() - 1);
    const yesterday = dayKey(y);
    const in30 = new Date(now);
    in30.setDate(in30.getDate() + 30);
    const horizon = dayKey(in30);
    let completedYesterday = 0, workingToday = 0, outlook = 0;
    for (const w of workOrders) {
      const status = String(w.status ?? '').toLowerCase();
      const doneAt = (w.completed_at ?? w.completion_date ?? '').slice(0, 10);
      const done = !!w.completed_at || status === 'completed' || status === 'complete';
      if (done) {
        if (doneAt === yesterday) completedYesterday++;
        continue;
      }
      if (status === 'cancelled' || status === 'canceled') continue;
      const start = String(w.start_date ?? w.scheduled_date ?? '').slice(0, 10);
      if (status === 'in_progress' || (start && start <= today && start >= yesterday) || start === today) workingToday++;
      else if (start && start > today && start <= horizon) outlook++;
    }
    // Crew schedule days count the same way.
    for (const c of crew) {
      const status = String(c.status ?? '').toLowerCase();
      const day = String(c.scheduled_date ?? '').slice(0, 10);
      if (status === 'cancelled' || status === 'canceled') continue;
      if (status === 'completed' || status === 'complete') {
        if ((day || String(c.updated_at ?? '').slice(0, 10)) === yesterday) completedYesterday++;
      } else if (status === 'in_progress' || day === today) workingToday++;
      else if (day > today && day <= horizon) outlook++;
    }
    return { completedYesterday, workingToday, outlook };
  }, [workOrders, crew]);

  // Accounts receivable by age (days past the due date).
  const receivable = useMemo(() => {
    const sums: Record<string, number> = Object.fromEntries(AGE_BUCKETS.map((b) => [b.id, 0]));
    const now = Date.now();
    for (const inv of invoices) {
      const status = String(inv.status ?? '').toLowerCase();
      if (inv.paid_at || ['paid', 'cancelled', 'canceled', 'draft', 'void'].includes(status)) continue;
      const paid = Array.isArray(inv.payment_records)
        ? inv.payment_records.reduce((s: number, p: any) => s + (Number(p?.amount) || 0), 0)
        : 0;
      const balance = Math.max(0, (Number(inv.total) || 0) - paid);
      if (!balance) continue;
      const due = inv.due_date ?? inv.issued_date;
      const late = due ? Math.floor((now - new Date(due).getTime()) / 86400000) : 0;
      const bucket = late <= 0 ? 'current' : late <= 30 ? '1-30' : late <= 60 ? '31-60' : late <= 90 ? '61-90' : '90+';
      sums[bucket] += balance;
    }
    // Signed jobs with no invoice yet: contract value less payments received, aged from the signing date.
    const invoiced = new Set(invoices.map((i) => i.quote_id).filter(Boolean));
    const paidByQuote = new Map<string, number>();
    for (const p of payments) if (p.quote_id) paidByQuote.set(p.quote_id, (paidByQuote.get(p.quote_id) ?? 0) + p.amount);
    for (const q of sold) {
      if (!q.signed || invoiced.has(q.id) || q.stage === 'paid') continue;
      const balance = Math.max(0, q.value - (paidByQuote.get(q.id) ?? 0));
      if (!balance) continue;
      const age = Math.floor((now - new Date(q.signed).getTime()) / 86400000);
      const bucket = age <= 30 ? 'current' : age <= 60 ? '1-30' : age <= 90 ? '31-60' : age <= 120 ? '61-90' : '90+';
      sums[bucket] += balance;
    }
    const total = Object.values(sums).reduce((a, b) => a + b, 0);
    return { sums, total };
  }, [invoices, sold, payments]);

  const card = 'bg-white rounded-xl border border-gray-200 shadow-sm';
  const go = (view: string) => dispatch({ type: 'SET_VIEW', payload: view as any });

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Photos uploaded today */}
        <button type="button" onClick={() => go('documents')} className={`${card} p-5 flex items-center gap-4 text-left hover:shadow-md transition-shadow`}>
          <div className="w-12 h-12 rounded-xl bg-rose-100 text-rose-600 flex items-center justify-center flex-shrink-0">
            <Camera size={22} />
          </div>
          <div className="min-w-0">
            <p className="text-3xl font-bold text-gray-900">{photosToday ?? '—'}</p>
            <p className="text-sm text-gray-500">Photos uploaded today</p>
          </div>
        </button>

        {/* Order measurements */}
        <div className={`${card} p-5`}>
          <div className="flex items-center gap-2 mb-3">
            <Ruler size={18} className="text-blue-600" />
            <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wide">Order Measurements</h3>
          </div>
          <div className="flex flex-wrap gap-2">
            {['EagleView', 'Roofr'].map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => go('contacts')}
                className="px-4 py-2 rounded-lg border border-gray-200 font-semibold text-gray-800 hover:bg-gray-50"
              >
                {p}
              </button>
            ))}
          </div>
          <p className="text-xs text-gray-500 mt-2">Open a customer, then order from their Measurements section.</p>
        </div>
      </div>

      {/* Leaderboard */}
      <div className={card}>
        <div className="p-5 border-b border-gray-100 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Trophy size={20} className="text-yellow-500" />
            <h3 className="text-lg font-semibold text-gray-900">Leaderboard</h3>
            <span className="text-xs text-gray-500">Signed contract value</span>
          </div>
          <div className="flex rounded-lg bg-gray-100 p-1">
            {([['week', 'Week'], ['month', 'Month'], ['ytd', 'YTD']] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setPeriod(id)}
                className={`px-3 py-1 text-sm font-medium rounded-md ${period === id ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600'}`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="p-5 space-y-3">
          {leaders.length === 0 && <p className="text-sm text-gray-500 text-center py-4">No signed jobs in this period yet.</p>}
          {leaders.map((l, i) => (
            <div key={l.name + i} className="grid grid-cols-[1.5rem_minmax(0,9rem)_minmax(0,1fr)] sm:grid-cols-[1.5rem_12rem_7rem_minmax(0,1fr)] items-center gap-3">
              <span className="text-sm font-bold text-gray-500">{i + 1}</span>
              <span className="flex items-center gap-2 min-w-0">
                <span className="w-8 h-8 rounded-full bg-slate-200 text-slate-700 text-xs font-bold flex items-center justify-center flex-shrink-0">{initials(l.name)}</span>
                <span className="text-sm font-medium text-gray-900 truncate">{l.name}</span>
              </span>
              <span className="text-sm font-semibold text-gray-900 text-right sm:text-left">
                {formatCurrency(l.value)}
                <span className="block text-xs font-normal text-gray-500">{l.deals} {l.deals === 1 ? 'job' : 'jobs'}</span>
              </span>
              <div className="col-span-3 sm:col-span-1 h-4 bg-gray-100 rounded">
                <div className={`h-full rounded ${i === 0 ? 'bg-green-600' : 'bg-green-400'}`} style={{ width: `${Math.max(3, (l.value / topValue) * 100)}%` }} />
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Work schedule */}
        <div className={card}>
          <div className="p-5 border-b border-gray-100 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <HardHat size={20} className="text-amber-600" />
              <h3 className="text-lg font-semibold text-gray-900">Work Schedule</h3>
            </div>
            <button type="button" onClick={() => go('work-orders')} className="text-blue-600 text-sm font-medium flex items-center gap-1">
              Work Orders <ChevronRight size={16} />
            </button>
          </div>
          <div className="p-5 grid grid-cols-3 gap-3 text-center">
            {[
              { label: 'Completed yesterday', value: schedule.completedYesterday, color: 'bg-orange-500' },
              { label: 'Working on today', value: schedule.workingToday, color: 'bg-green-600' },
              { label: '30-day outlook', value: schedule.outlook, color: 'bg-blue-600' },
            ].map((s) => (
              <div key={s.label} className="min-w-0">
                <p className="text-xs sm:text-sm text-gray-600 min-h-[2.5rem]">{s.label}</p>
                <div className={`mx-auto mt-2 w-14 h-14 sm:w-16 sm:h-16 rounded-full ${s.color} text-white text-xl font-bold flex items-center justify-center`}>
                  {s.value}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Accounts receivable */}
        <div className={card}>
          <div className="p-5 border-b border-gray-100 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Receipt size={20} className="text-slate-600" />
              <h3 className="text-lg font-semibold text-gray-900">Accounts Receivable</h3>
            </div>
            <button type="button" onClick={() => go('invoices')} className="text-blue-600 text-sm font-medium flex items-center gap-1 flex-shrink-0">
              Invoices <ChevronRight size={16} />
            </button>
          </div>
          <div className="p-5">
            <p className="text-sm text-gray-500">Unpaid invoices and signed jobs not yet paid</p>
            <p className="text-3xl font-bold text-gray-900">{formatCurrency(receivable.total)}</p>
            {receivable.total > 0 && (
              <div className="mt-3 flex h-4 rounded overflow-hidden bg-gray-100">
                {AGE_BUCKETS.map((b) =>
                  receivable.sums[b.id] > 0 ? (
                    <div key={b.id} className={b.color} style={{ width: `${(receivable.sums[b.id] / receivable.total) * 100}%` }} title={b.label} />
                  ) : null,
                )}
              </div>
            )}
            <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-2">
              {AGE_BUCKETS.map((b) => (
                <div key={b.id} className="flex items-center gap-2 min-w-0">
                  <span className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${b.color}`} />
                  <span className="text-xs text-gray-600 flex-1 min-w-0">{b.label}</span>
                  <span className={`text-sm font-semibold ${b.text}`}>{formatCurrency(receivable.sums[b.id])}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
