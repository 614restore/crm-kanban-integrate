import React, { useEffect, useMemo, useState } from 'react';
import ScheduleName from './ScheduleName';
import { useCRM, getActiveContactId, NAV_RESELECT_EVENT } from '@/lib/crmStore';
import type { PendingQuote, QuoteDraftItem } from '@/lib/crmStore';
import { toQuoteSummary } from '@/lib/crmData';
import { useAuth } from '@/lib/authContext';
import { db } from '@/lib/database';
import { supabase } from '@/lib/supabase';
import { sendEmail } from '@/lib/emailApi';
import { toast } from 'sonner';
import WorkOrderPanel from './WorkOrderPanel';
import ReceiptPanel from './ReceiptPanel';
import InvoiceBuilder from './InvoiceBuilder';
import QuoteBuilder from '@/components/QuoteBuilder';
import ChangeOrderModal from './ChangeOrderModal';
import QuotePreview from '@/components/QuotePreview';
import DocumentsWizard from '@/components/DocumentsWizard';
import DocumentsPanel from '@/components/DocumentsPanel';
import type { Company, TeamMember } from '@/data/quoteData';
import { quoteUrl } from '@/lib/appUrl';
import { quoteProjectTemplates, TemplateLineItem } from '@/data/quoteTemplates';
import {
  FileText, Plus, Search, Trash2, X, Save, User, Send, Link2, Eye, ChevronDown,
  Home, Wrench, Hammer, Sun, Droplets, Layers, Grid3x3,
  Scroll, Tablet, PackageOpen, Box, ClipboardList, DollarSign, Archive, ArchiveRestore, Shield,
  MoreVertical, Copy, Pencil, Receipt, FolderOpen, ArrowRightLeft,
} from 'lucide-react';

// ── QuoteMGR-parity quote builder for web ─────────────────────────────────
// Stage 1 of the web quote builder port: create/edit a quote on the SAME
// `quotes` / `quote_line_items` tables the mobile QuoteBuilderScreen writes
// to — same quote_number scheme, same share_token format, same totals
// formula (sum(qty * tier_price) per tier) — so a quote made here opens
// correctly in the mobile app and vice versa. Later stages add the
// customer-facing preview/PDF, e-signature, and the long tail of mobile-only
// fields (financing, insurance/supplement linkage, custom pages, contingency
// signing). This stage covers the core path: pick a template or start blank,
// price Good/Better/Best line items, save a draft.

interface QuoteLineItemRow {
  id?: string;
  category: string;
  item_name: string;
  description: string;
  unit: string;
  quantity: number;
  good_price: number;
  better_price: number;
  best_price: number;
  fixed_price: boolean;
}

interface QuoteRow {
  id: string;
  quote_number: string;
  status: string;
  contact_id: string | null;
  customer_id: string | null;
  project_type: string | null;
  selected_tier: string | null;
  good_total: number | null;
  better_total: number | null;
  best_total: number | null;
  include_better: boolean | null;
  include_best: boolean | null;
  contractor_signed_at: string | null;
  created_at: string;
  share_token: string | null;
  cover_page_title: string | null;
  project_description: string | null;
}

const ICON_MAP: Record<string, React.ReactNode> = {
  'home-outline': <Home size={28} />,
  'construct-outline': <Wrench size={28} />,
  'hammer-outline': <Hammer size={28} />,
  'sunny-outline': <Sun size={28} />,
  'water-outline': <Droplets size={28} />,
  'layers-outline': <Layers size={28} />,
  'grid-outline': <Grid3x3 size={28} />,
  'scroll-outline': <Scroll size={28} />,
  'tablet-landscape-outline': <Tablet size={28} />,
  'albums-outline': <PackageOpen size={28} />,
  'build-outline': <Box size={28} />,
};

const emptyLineItem = (): QuoteLineItemRow => ({
  category: 'Roofing',
  item_name: '',
  description: '',
  unit: 'each',
  quantity: 1,
  good_price: 0,
  better_price: 0,
  best_price: 0,
  fixed_price: false,
});

// A draft item carries one price; seed all three tiers with it so the quote is
// valid as-is and the rep can differentiate the tiers before sending.
const draftToLineItem = (item: QuoteDraftItem): QuoteLineItemRow => ({
  ...emptyLineItem(),
  item_name: item.description,
  unit: item.unit || 'each',
  quantity: item.quantity,
  good_price: item.unitPrice,
  better_price: item.unitPrice,
  best_price: item.unitPrice,
});

const generateShareToken = (): string => {
  const bytes = new Uint8Array(16);
  (window.crypto || (window as any).msCrypto).getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
};

const money = (n: number | null | undefined) =>
  (n || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

/**
 * Which tier the customer actually put their name to. sign_quote_customer
 * records it as they sign; nothing writes it beforehand, so a quote only has
 * one once there is a signature. Read through contractor_signed_at as well, so
 * the choice keeps showing after the quote moves on past "signed".
 */
const signedTier = (q: QuoteRow): 'good' | 'better' | 'best' | null => {
  if (q.status !== 'signed' && !q.contractor_signed_at) return null;
  const tier = q.selected_tier;
  return tier === 'good' || tier === 'better' || tier === 'best' ? tier : null;
};

const TIER_LABELS = { good: 'Good', better: 'Better', best: 'Best' } as const;

/** The signed-for column is the one that matters; the other two are history. */
const tierCellClass = (q: QuoteRow, tier: 'good' | 'better' | 'best') =>
  signedTier(q) === tier
    ? 'bg-green-50 font-semibold text-green-800 ring-1 ring-inset ring-green-200'
    : 'text-gray-700';

interface FinancingOptionRow {
  id: string;
  lender_name: string;
  program_name: string | null;
  apr_low: number | null;
  apr_high: number | null;
  term_months: number | null;
}

const STATUS_COLORS: Record<string, string> = {
  draft: 'bg-gray-100 text-gray-700',
  sent: 'bg-blue-100 text-blue-700',
  viewed: 'bg-purple-100 text-purple-700',
  signed: 'bg-green-100 text-green-700',
  declined: 'bg-red-100 text-red-700',
  expired: 'bg-amber-100 text-amber-700',
};

export default function QuotesView() {
  const { state, dispatch } = useCRM();
  const { profile } = useAuth();
  const companyId = profile?.company_id;

  const [quotes, setQuotes] = useState<QuoteRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  // Row "⋯" menu. Rendered once with fixed positioning so the table's
  // overflow-hidden container cannot clip it.
  // Change order started from a signed quote (builder lock banner or ⋯ menu).
  const [changeOrderFor, setChangeOrderFor] = useState<{ id: string; quoteNumber: string; customerId: string | null } | null>(null);
  const [actionMenu, setActionMenu] = useState<{ quote: QuoteRow; top: number; right: number; up: boolean } | null>(null);

  useEffect(() => {
    if (!actionMenu) return;
    const close = () => setActionMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('mousedown', close);
    // Scrolling the page closes the menu, but scrolling inside the menu (to reach
    // "Create invoice" on a short screen) must not.
    const onScroll = (e: Event) => {
      if (e.target instanceof Element && e.target.closest('[role="menu"]')) return;
      close();
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [actionMenu]);

  const toggleActionMenu = (q: QuoteRow, button: HTMLElement) => {
    if (actionMenu?.quote.id === q.id) { setActionMenu(null); return; }
    const rect = button.getBoundingClientRect();
    // Open upward only when there is more room above than below; the menu scrolls if neither side fits.
    const spaceBelow = window.innerHeight - rect.bottom;
    const up = spaceBelow < 480 && rect.top > spaceBelow;
    setActionMenu({
      quote: q,
      top: up ? rect.top - 4 : rect.bottom + 4,
      right: window.innerWidth - rect.right,
      up,
    });
  };
  const [showBuilder, setShowBuilder] = useState(false);
  const [editingQuoteId, setEditingQuoteId] = useState<string | null>(null);
  const [builderPrefill, setBuilderPrefill] = useState<PendingQuote | null>(null);
  const [workOrderQuote, setWorkOrderQuote] = useState<QuoteRow | null>(null);
  const [workOrderCompany, setWorkOrderCompany] = useState<{ name: string; phone?: string; email?: string; license_number?: string } | null>(null);
  // Documents hub (as QuoteMGR's dashboard): pick a customer, pick a job, act on its documents.
  // Completion certificates are sent and tracked from here.
  const [docsHub, setDocsHub] = useState<{ quotes: any[]; company: any; initial: any | null } | null>(null);
  const [docsLoading, setDocsLoading] = useState(false);
  const [certPanel, setCertPanel] = useState<{ quote: any; company: any } | null>(null);
  const [receiptQuote, setReceiptQuote] = useState<any | null>(null);
  const [receiptCompany, setReceiptCompany] = useState<{ name: string; default_deposit_percent?: number | null; receipt_cc_emails?: string[] | null } | null>(null);
  const [invoiceQuote, setInvoiceQuote] = useState<any | null>(null);
  const [invoiceCompany, setInvoiceCompany] = useState<{ name: string; email?: string; phone?: string; address?: string; logo_url?: string } | null>(null);
  // QuoteMGR's quote builder and preview open full page inside Quotes.
  const [previewQuoteId, setPreviewQuoteId] = useState<string | null>(null);
  // Set when arriving from a "customer signed" notification: the preview opens the countersign window.
  const [countersignOnOpen, setCountersignOnOpen] = useState(false);
  const [previewReturnStep, setPreviewReturnStep] = useState<number | null>(null);
  const [builderNonce, setBuilderNonce] = useState(0);
  // Inspection reports use the builder's inspection mode (contingency + 3-day cancel steps).
  const [builderInspection, setBuilderInspection] = useState(false);
  const [quoteCompany, setQuoteCompany] = useState<Company | null>(null);
  const [teamMember, setTeamMember] = useState<TeamMember | null>(null);
  const [builderContextError, setBuilderContextError] = useState<string | null>(null);

  // Another screen asked for a quote: open the builder on it, then clear the
  // request so returning to Quotes later does not reopen it.
  useEffect(() => {
    const pending = state.pendingQuote;
    if (!pending) return;
    setEditingQuoteId(pending.quoteId ?? null);
    setBuilderPrefill(pending.quoteId ? null : pending);
    setBuilderInspection(!!pending.inspection);
    if (pending.quoteId) {
      supabase.from('quotes').select('project_type').eq('id', pending.quoteId).maybeSingle()
        .then(({ data }) => { if (data?.project_type === 'inspection_report') setBuilderInspection(true); });
    }
    setPreviewQuoteId(null);
    setPreviewReturnStep(null);
    setBuilderNonce((n) => n + 1);
    setShowBuilder(true);
    setReturnContactId(state.currentView === 'contact-detail' ? state.selectedContactId : null);
    if (!pending.quoteId && pending.items?.length) {
      // QuoteMGR's builder imports measurement reports itself, in its Line Items
      // step, so rows parsed elsewhere are not carried over.
      toast.info('Upload the measurement report in the Line Items step to add it to this quote.');
    }
    dispatch({ type: 'SET_PENDING_QUOTE', payload: null });
  }, [state.pendingQuote, dispatch]);

  useEffect(() => {
    if (companyId) loadQuotes();
    setSelectedIds(new Set());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId, showArchived]);

  // The top bar's refresh button: re-read quotes so new signatures show without reloading the page.
  useEffect(() => {
    const refresh = () => { if (companyId) loadQuotes(); };
    window.addEventListener('crm-force-refresh', refresh);
    return () => window.removeEventListener('crm-force-refresh', refresh);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId, showArchived]);

  // The builder and preview take QuoteMGR's company and team-member rows.
  useEffect(() => {
    if (!companyId || !profile?.id) return;
    let cancelled = false;
    const failed = () => {
      if (!cancelled) setBuilderContextError('Could not load your company or team profile for the quote builder. Refresh and try again.');
    };
    setBuilderContextError(null);
    Promise.all([
      db.getCompany(companyId),
      supabase
        .from('team_members')
        .select('*')
        .eq('company_id', companyId)
        .eq('user_id', profile.id)
        .eq('is_active', true)
        .maybeSingle(),
    ])
      .then(([company, member]) => {
        if (cancelled) return;
        if (!company || member.error || !member.data) { failed(); return; }
        setQuoteCompany(company as unknown as Company);
        setTeamMember(member.data as TeamMember);
      })
      .catch(failed);
    return () => { cancelled = true; };
  }, [companyId, profile?.id]);

  const loadQuotes = async () => {
    if (!companyId) return;
    setLoading(true);
    try {
      const { data, error } = await supabase
        .from('quotes')
        .select('id, quote_number, status, contact_id, customer_id, project_type, good_total, better_total, best_total, include_better, include_best, contractor_signed_at, selected_tier, created_at, share_token, cover_page_title, project_description, updated_at, job_stage, use_manual_totals, manual_good_total, manual_better_total, manual_best_total')
        .eq('company_id', companyId)
        .eq('is_archived', showArchived)
        // Inspection reports are photo documents with no line items; they are not quotes and have
        // their own home on the customer. A quote with no type set still belongs here, which is
        // why this is "no type, or any type but inspection_report" (a plain != would drop the blanks).
        .or('project_type.is.null,project_type.neq.inspection_report')
        .order('created_at', { ascending: false });
      if (error) throw error;
      setQuotes((data || []) as QuoteRow[]);
      // Keep the dashboard and pipeline values in step with the active quotes only.
      if (!showArchived) dispatch({ type: 'SET_QUOTES', payload: (data || []).map(toQuoteSummary) });
    } catch (err: any) {
      toast.error('Failed to load quotes: ' + err.message);
    } finally {
      setLoading(false);
    }
  };

  // Names for quotes whose customer isn't in the loaded contact list (still loading,
  // or a saved copy from another company), looked up directly so they never show "Unknown".
  const [fetchedNames, setFetchedNames] = useState<Record<string, string>>({});
  useEffect(() => {
    const known = new Set(state.contacts.map((c) => c.id));
    const missing = [...new Set(quotes.map((q) => q.contact_id || q.customer_id).filter((id): id is string => !!id))]
      .filter((id) => !known.has(id) && !(id in fetchedNames));
    if (!missing.length) return;
    let cancelled = false;
    supabase
      .from('contacts')
      .select('id, first_name, last_name')
      .in('id', missing)
      .then(({ data }) => {
        if (cancelled || !data) return;
        setFetchedNames((prev) => {
          // Ids not found (e.g. a deleted customer) are remembered as '' so they aren't asked for again.
          const next = { ...prev, ...Object.fromEntries(missing.map((id) => [id, ''])) };
          for (const row of data as { id: string; first_name: string | null; last_name: string | null }[]) {
            next[row.id] = `${row.first_name ?? ''} ${row.last_name ?? ''}`.trim();
          }
          return next;
        });
      });
    return () => { cancelled = true; };
  }, [quotes, state.contacts]); // eslint-disable-line react-hooks/exhaustive-deps

  const contactName = (id: string | null) => {
    if (!id) return 'No customer';
    const c = state.contacts.find((c) => c.id === id);
    if (c) return `${c.firstName} ${c.lastName}`.trim();
    return fetchedNames[id] || 'Unknown';
  };

  // Same link format as QuoteMGR and the backend's quote emails: /?token=<share_token>.
  const shareUrl = (token: string) => quoteUrl(token);

  const handleCopyLink = async (q: QuoteRow) => {
    if (!q.share_token) { toast.error('This quote has no share link yet.'); return; }
    try {
      await navigator.clipboard.writeText(shareUrl(q.share_token));
      toast.success('Link copied');
    } catch {
      toast.error('Could not copy the link');
    }
  };

  const handleSendQuote = async (q: QuoteRow) => {
    if (!q.share_token) { toast.error('This quote has no share link yet.'); return; }
    const contact = state.contacts.find((c) => c.id === (q.contact_id || q.customer_id));
    if (!contact?.email) { toast.error('This customer has no email on file.'); return; }
    if (!companyId) return;
    try {
      const companyProfile = await db.getCompany(companyId).catch(() => null);
      const companyName = (companyProfile as any)?.name || 'Your Company';
      const companyPhone = (companyProfile as any)?.phone || '';
      const companyAddress = (companyProfile as any)?.address || '';
      const url = shareUrl(q.share_token);

      await sendEmail({
        to: contact.email,
        subject: `${q.cover_page_title || 'Your Proposal'} — ${companyName}`,
        html: `
          <div style="font-family:sans-serif;max-width:600px;margin:0 auto">
            <div style="background:#1e40af;color:white;padding:24px;border-radius:8px 8px 0 0">
              <h2 style="margin:0;font-size:24px">${companyName}</h2>
              ${companyAddress ? `<p style="margin:4px 0 0 0;opacity:0.9;font-size:13px">${companyAddress}</p>` : ''}
              ${companyPhone ? `<p style="margin:2px 0 0 0;opacity:0.9;font-size:13px">${companyPhone}</p>` : ''}
            </div>
            <div style="padding:24px;background:#f9fafb">
              <h3 style="color:#1e40af;margin-top:0">${q.cover_page_title || 'Your Proposal'}</h3>
              <p>Hi ${contact.firstName},</p>
              <p>Your quote <strong>${q.quote_number}</strong> is ready to view. Please click below to review the details and sign.</p>
              <div style="text-align:center;margin:28px 0">
                <a href="${url}" style="background:#2563eb;color:white;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block">
                  View & Sign Quote
                </a>
              </div>
              <p style="font-size:12px;color:#6b7280">Or copy this link: ${url}</p>
            </div>
          </div>
        `,
      });

      const { error } = await supabase
        .from('quotes')
        .update({ status: 'sent', sent_at: new Date().toISOString() })
        .eq('id', q.id);
      if (error) throw error;

      toast.success('Quote sent to ' + contact.email);
      loadQuotes();
    } catch (err: any) {
      toast.error('Failed to send quote: ' + (err.message || 'unknown error'));
    }
  };

  // Only TrussCTR's own project may be written to; QuoteMGR's projects are read-only.
  const isReadOnlyProject = () =>
    !String((supabase as any).supabaseUrl || import.meta.env.VITE_SUPABASE_URL || '').includes('llamtjsquoqlejznmyjl');

  const setArchived = async (ids: string[], archived: boolean) => {
    if (!ids.length) return;
    if (isReadOnlyProject()) { toast.error('Quotes are read-only in this environment.'); return; }
    setBulkBusy(true);
    try {
      const { error } = await supabase
        .from('quotes')
        .update({ is_archived: archived, updated_at: new Date().toISOString() })
        .in('id', ids)
        .eq('company_id', companyId);
      if (error) throw error;
      toast.success(`${ids.length} quote${ids.length === 1 ? '' : 's'} ${archived ? 'archived' : 'restored'}`);
      setSelectedIds(new Set());
      loadQuotes();
    } catch (err: any) {
      toast.error(`Failed to ${archived ? 'archive' : 'restore'}: ${err.message || 'unknown error'}`);
    } finally {
      setBulkBusy(false);
    }
  };

  // Deleting cascades to line items, options and signatures, so signed quotes
  // can only be archived.
  const deleteQuotes = (ids: string[]) => {
    const targets = quotes.filter((q) => ids.includes(q.id));
    const deletable = targets.filter((q) => q.status !== 'signed');
    const skipped = targets.length - deletable.length;
    if (!deletable.length) { toast.error('Signed quotes can\'t be deleted — archive them instead.'); return; }
    if (isReadOnlyProject()) { toast.error('Quotes are read-only in this environment.'); return; }
    toast.warning(
      `Permanently delete ${deletable.length} quote${deletable.length === 1 ? '' : 's'}?${skipped ? ` ${skipped} signed quote${skipped === 1 ? '' : 's'} will be skipped.` : ''} This cannot be undone.`,
      {
        duration: 10000,
        cancel: { label: 'Cancel', onClick: () => {} },
        action: {
          label: 'Delete',
          onClick: async () => {
            setBulkBusy(true);
            try {
              const { error } = await supabase
                .from('quotes')
                .delete()
                .in('id', deletable.map((q) => q.id))
                .eq('company_id', companyId)
                .neq('status', 'signed');
              if (error) throw error;
              toast.success(`${deletable.length} quote${deletable.length === 1 ? '' : 's'} deleted`);
              setSelectedIds(new Set());
              loadQuotes();
            } catch (err: any) {
              toast.error('Failed to delete: ' + (err.message || 'unknown error'));
            } finally {
              setBulkBusy(false);
            }
          },
        },
      },
    );
  };

  const handleDuplicate = async (q: QuoteRow) => {
    try {
      const { data: newId, error } = await supabase.rpc('duplicate_quote', { p_quote_id: q.id });
      if (error) throw error;
      await loadQuotes();
      const isInspection = q.project_type === 'inspection_report';
      toast.success(`${isInspection ? 'Inspection report' : 'Quote'} ${q.quote_number} duplicated as a new draft`, {
        duration: 8000,
        action: {
          label: 'Open copy',
          onClick: () => {
            openEdit(newId as string);
            setBuilderInspection(isInspection);
          },
        },
      });
    } catch (err: any) {
      toast.error('Failed to duplicate: ' + (err.message || 'unknown error'));
    }
  };

  /**
   * The inspection report is the walk of the roof; the retail quote is what it is worth.
   * This makes the second from the first so the elevation photos come with it instead of
   * being shot again — the copied photo rows point at the same files, so nothing is
   * re-uploaded. The quote arrives as a priced-from-scratch draft: the report never
   * carries line items, which is the point, the rep prices it.
   */
  const handleConvertToQuote = async (q: QuoteRow) => {
    try {
      const { data: newId, error } = await supabase.rpc('convert_inspection_to_quote', { p_quote_id: q.id });
      if (error) throw error;
      await loadQuotes();
      toast.success(`Inspection report ${q.quote_number} converted to a retail quote`, {
        duration: 10000,
        description: 'The photos came over. Add the line items and send it.',
        action: {
          label: 'Open quote',
          onClick: () => {
            // openEdit reads the row it just loaded to decide the builder mode; the new
            // quote is no longer an inspection report, so this opens the normal builder.
            openEdit(newId as string);
            setBuilderInspection(false);
          },
        },
      });
    } catch (err: any) {
      toast.error('Could not convert to a quote: ' + (err.message || 'unknown error'), { duration: 8000 });
    }
  };

  // The change order belongs to the quote's customer, in this company's account.
  const changeOrderContact = changeOrderFor?.customerId
    ? state.contacts.find((c) => c.id === changeOrderFor.customerId)
    : undefined;
  useEffect(() => {
    if (changeOrderFor && !changeOrderContact) {
      toast.error('This quote has no customer attached. Assign a customer to the quote before creating a change order.');
      setChangeOrderFor(null);
    }
  }, [changeOrderFor, changeOrderContact]);
  const changeOrderModal = changeOrderFor && changeOrderContact && companyId ? (
    <ChangeOrderModal
      isOpen
      onClose={() => setChangeOrderFor(null)}
      onSave={() => {
        const name = `${changeOrderContact.firstName} ${changeOrderContact.lastName}`.trim();
        toast.success(`Change order for ${changeOrderFor.quoteNumber} saved to ${name}'s account`);
        setChangeOrderFor(null);
      }}
      contactId={changeOrderContact.id}
      contactName={`${changeOrderContact.firstName} ${changeOrderContact.lastName}`.trim()}
      contactEmail={changeOrderContact.email || undefined}
      companyId={companyId}
      quote={{ id: changeOrderFor.id, quoteNumber: changeOrderFor.quoteNumber }}
    />
  ) : null;

  const toggleSelected = (id: string) =>
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return quotes;
    return quotes.filter((quote) =>
      quote.quote_number.toLowerCase().includes(q) ||
      contactName(quote.contact_id || quote.customer_id).toLowerCase().includes(q)
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quotes, search, state.contacts]);

  const openNew = () => {
    const carriedCustomer = getActiveContactId(state);
    setEditingQuoteId(null); setBuilderPrefill(carriedCustomer ? { contactId: carriedCustomer } : null); setPreviewQuoteId(null); setPreviewReturnStep(null);
    setBuilderInspection(false);
    setBuilderNonce((n) => n + 1); setShowBuilder(true);
  };
  const openNewInspection = () => {
    openNew();
    setBuilderInspection(true);
  };
  const openEdit = (id: string) => {
    setBuilderInspection(quotes.find((q) => q.id === id)?.project_type === 'inspection_report');
    setEditingQuoteId(id); setBuilderPrefill(null); setPreviewQuoteId(null); setPreviewReturnStep(null); setShowBuilder(true);
  };
  const openPreview = (id: string) => { setPreviewReturnStep(null); setPreviewQuoteId(id); };
  /** Set when the builder was opened from a contact, so closing returns there. */
  const [returnContactId, setReturnContactId] = useState<string | null>(null);

  // Clicking Quotes in the sidebar while a quote or preview is open goes back to the list.
  useEffect(() => {
    const onReselect = (e: Event) => {
      if ((e as CustomEvent).detail !== 'quotes') return;
      if (showBuilder && !previewQuoteId && !window.confirm('Leave this quote? Changes since your last save will be lost.')) return;
      setPreviewQuoteId(null); setShowBuilder(false); setEditingQuoteId(null); setBuilderPrefill(null);
      setPreviewReturnStep(null); setReturnContactId(null); loadQuotes();
    };
    window.addEventListener(NAV_RESELECT_EVENT, onReselect);
    return () => window.removeEventListener(NAV_RESELECT_EVENT, onReselect);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showBuilder, previewQuoteId]);

  const closeBuilder = () => {
    setShowBuilder(false); setEditingQuoteId(null); setBuilderPrefill(null); setPreviewReturnStep(null); loadQuotes();
    // Opened from a contact (its Next step button, or a quote on its page):
    // closing the builder goes back to that contact, not the quote list.
    if (returnContactId) {
      const contactId = returnContactId;
      setReturnContactId(null);
      dispatch({ type: 'SELECT_CONTACT', payload: contactId });
    }
  };

  // As in QuoteMGR, a signed quote is what becomes a work order. The printed
  // work order carries the company's name, contact details and license number.
  const openWorkOrder = async (q: QuoteRow) => {
    if (!companyId) return;
    const company: any = await db.getCompany(companyId).catch(() => null);
    if (!company) { toast.error('Could not load your company details for the work order.'); return; }
    setWorkOrderCompany({
      name: company.name || '',
      phone: company.phone || undefined,
      email: company.email || undefined,
      license_number: company.license_number || undefined,
    });
    setWorkOrderQuote(q);
  };

  // Receipts and invoices need the tier names, manual totals and the customer's
  // contact details, which the list does not load.
  const loadFullQuote = async (q: QuoteRow): Promise<{ full: any; company: any } | null> => {
    if (!companyId) return null;
    const [{ data: full, error }, company] = await Promise.all([
      supabase
        .from('quotes')
        .select(`id, quote_number, project_description, cover_page_title, selected_tier,
          include_better, include_best, completion_certificate_enabled,
          good_total, better_total, best_total, good_tier_name, better_tier_name, best_tier_name,
          use_manual_totals, manual_good_total, manual_better_total, manual_best_total,
          customer_id, customer:customers(id, first_name, last_name, email, address, city, state, zip)`)
        .eq('id', q.id)
        .single(),
      db.getCompany(companyId).catch(() => null) as Promise<any>,
    ]);
    if (error || !full) { toast.error('Could not load this quote.'); return null; }
    if (!company) { toast.error('Could not load your company details.'); return null; }
    return { full, company };
  };

  // The hub lists every job, so load only the columns it shows. The signature images are
  // large and the hub re-reads the full quote once a job is picked.
  const openDocuments = async (initial?: QuoteRow) => {
    if (!companyId || docsLoading) return;
    setDocsLoading(true);
    try {
      const [{ data, error }, company] = await Promise.all([
        supabase
          .from('quotes')
          .select(`id, quote_number, status, project_type, created_at, updated_at, sent_at, signed_at,
            contingency_enabled, contingency_signed_at, contractor_signed_at, share_token,
            completion_certificate_enabled, completion_certificate_sent_at, certificate_customer_signed_at,
            standalone_cancel_share_enabled, standalone_cancel_signed_at, standalone_cancel_signed_by,
            customer_id, customer:customers(id, first_name, last_name, email, phone, address, city, state, zip)`)
          .eq('company_id', companyId)
          .eq('is_archived', false)
          .order('updated_at', { ascending: false }),
        db.getCompany(companyId).catch(() => null) as Promise<any>,
      ]);
      if (error) throw error;
      if (!company) { toast.error('Could not load your company details.'); return; }
      const rows = (data ?? []) as any[];
      const initialRow = initial ? rows.find((r) => r.id === initial.id) ?? null : null;
      setDocsHub({ quotes: rows, company, initial: initialRow });
    } catch (err: any) {
      toast.error(`Could not open documents: ${err?.message ?? 'unknown error'}`);
    } finally {
      setDocsLoading(false);
    }
  };

  // As in QuoteMGR, any quote can take payments.
  const openReceipts = async (q: QuoteRow) => {
    const loaded = await loadFullQuote(q);
    if (!loaded) return;
    const { full, company } = loaded;
    if (!full.customer_id) { toast.error('Add a customer to this quote before recording a payment.'); return; }
    setReceiptCompany({
      name: company.name || '',
      default_deposit_percent: company.default_deposit_percent ?? null,
      receipt_cc_emails: company.receipt_cc_emails ?? null,
    });
    setReceiptQuote(full);
  };

  // As in QuoteMGR, a signed quote is what gets invoiced.
  const openInvoice = async (q: QuoteRow) => {
    const loaded = await loadFullQuote(q);
    if (!loaded) return;
    const { full, company } = loaded;
    if (!full.customer_id) { toast.error('Add a customer to this quote before invoicing it.'); return; }
    setInvoiceCompany({
      name: company.name || '',
      email: company.email || undefined,
      phone: company.phone || undefined,
      address: [company.address, company.city, company.state, company.zip].filter(Boolean).join(', ') || undefined,
      logo_url: company.logo_url || undefined,
    });
    setInvoiceQuote(full);
  };

  const handleSaved = () => {
    setShowBuilder(false);
    setEditingQuoteId(null);
    loadQuotes();
  };

  // Another screen asked to invoice a customer's job or take a payment on it.
  // As in QuoteMGR both start from a quote: invoices from the newest signed quote,
  // payments from the newest quote of any status.
  useEffect(() => {
    const request = state.pendingQuoteAction;
    if (!request || loading) return;
    dispatch({ type: 'SET_PENDING_QUOTE_ACTION', payload: null });
    if (request.quoteId) {
      const q = quotes.find((row) => row.id === request.quoteId);
      // The list leaves out inspection reports, but a signed report (contingency agreement) still needs its
      // countersign and preview, and both only need the id.
      if (!q && (request.action === 'countersign' || request.action === 'preview')) {
        if (request.action === 'countersign') setCountersignOnOpen(true);
        openPreview(request.quoteId);
        return;
      }
      if (!q) { toast.error('That quote could not be found.'); return; }
      if (request.action === 'invoice') openInvoice(q);
      else if (request.action === 'payment') openReceipts(q);
      else if (request.action === 'work_order') openWorkOrder(q);
      else if (request.action === 'send') handleSendQuote(q);
      else if (request.action === 'preview') openPreview(q.id);
      else if (request.action === 'countersign') { setCountersignOnOpen(true); openPreview(q.id); }
      else if (request.action === 'change_order') {
        setChangeOrderFor({ id: q.id, quoteNumber: q.quote_number, customerId: q.customer_id || q.contact_id });
      }
      return;
    }
    const customerQuotes = quotes.filter((q) => (q.customer_id || q.contact_id) === request.contactId);
    const target = request.action === 'invoice'
      ? customerQuotes.find((q) => q.status === 'signed')
      : customerQuotes[0];
    if (target) {
      if (request.action === 'invoice') openInvoice(target); else openReceipts(target);
      return;
    }
    if (request.action === 'invoice' && customerQuotes.length > 0) {
      toast.info('Invoices are created from a signed quote. Get this customer\'s quote signed first.');
      return;
    }
    toast.info(request.action === 'invoice'
      ? 'Invoices are created from a signed quote. Start by building a quote for this customer.'
      : 'Payments are recorded against a quote. Start by building a quote for this customer.');
    setEditingQuoteId(null);
    setBuilderPrefill({ contactId: request.contactId });
    setShowBuilder(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.pendingQuoteAction, loading, quotes]);

  if (previewQuoteId || showBuilder) {
    if (builderContextError) {
      return <div className="p-8 text-sm text-red-600">{builderContextError}</div>;
    }
    if (!quoteCompany || !teamMember || !companyId) {
      return (
        <div className="flex items-center justify-center py-20">
          <div className="w-8 h-8 border-4 border-gray-200 border-t-blue-600 rounded-full animate-spin" />
        </div>
      );
    }
  }

  if (previewQuoteId && quoteCompany) {
    const currentPreviewId = previewQuoteId;
    return (
      <QuotePreview
        quoteId={currentPreviewId}
        company={quoteCompany}
        currentUser={teamMember}
        autoOpenCountersign={countersignOnOpen}
        onBack={() => {
          setPreviewQuoteId(null);
          setCountersignOnOpen(false);
          // Opened from the list: go back to it. Opened from the builder: the
          // builder is still mounted underneath and returns at the same step.
          if (previewReturnStep === null) { setShowBuilder(false); loadQuotes(); }
        }}
        onEdit={() => openEdit(currentPreviewId)}
      />
    );
  }

  if (showBuilder && quoteCompany && teamMember && companyId) {
    return (
      <>
      <QuoteBuilder
        key={`${editingQuoteId ?? `new-${builderNonce}`}-${builderInspection ? 'inspection' : 'quote'}`}
        companyId={companyId}
        userId={teamMember.id}
        currentUser={teamMember}
        company={quoteCompany}
        editQuoteId={editingQuoteId}
        prefilledCustomerId={builderPrefill?.contactId ?? null}
        initialStep={previewReturnStep ?? 0}
        inspectionOnly={builderInspection}
        // The builder keeps track of the id it saved under itself. Changing
        // editQuoteId here remounted it (blank screen, back to step 1) on every Save Draft.
        onSave={() => {}}
        onSent={closeBuilder}
        onPreview={(id, step) => { setEditingQuoteId(id); setPreviewReturnStep(step); setPreviewQuoteId(id); }}
        onBack={closeBuilder}
        onOpenSettings={() => dispatch({ type: 'SET_VIEW', payload: 'settings' })}
        onCreateChangeOrder={(q) => setChangeOrderFor(q)}
      />
      {changeOrderModal}
      </>
    );
  }

  return (
    <div className="p-6 max-w-7xl mx-auto">
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between mb-6">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
            <FileText className="text-blue-600" size={26} /> Quotes
          </h1>
          <p className="text-gray-500 text-sm mt-1">
            Tiered Good / Better / Best proposals — shared with the mobile app.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => openDocuments()}
            disabled={docsLoading}
            className="flex items-center gap-2 bg-white border border-gray-200 text-[#1e3a5f] hover:bg-gray-50 px-4 py-2 rounded-lg font-medium transition-colors disabled:opacity-60"
            title="Signed agreements and completion certificates, by customer"
          >
            <FolderOpen size={18} /> {docsLoading ? 'Opening…' : 'Documents'}
          </button>
          <button
            onClick={openNewInspection}
            className="flex items-center gap-2 bg-white border border-indigo-200 text-indigo-700 hover:bg-indigo-50 px-4 py-2 rounded-lg font-medium transition-colors"
            title="Inspection report with contingency agreement and 3-day cancel notice"
          >
            <Shield size={18} /> New Inspection Report
          </button>
          <button
            onClick={openNew}
            className="flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg font-medium transition-colors"
          >
            <Plus size={18} /> New Quote
          </button>
        </div>
      </div>

      <div className="relative mb-4">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={16} />
        <input
          type="text"
          placeholder="Search by quote # or customer..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full pl-9 pr-4 py-2 border border-gray-200 rounded-lg text-sm focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 outline-none"
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div className="inline-flex rounded-lg border border-gray-200 bg-white p-0.5 text-sm">
          <button
            onClick={() => setShowArchived(false)}
            className={`px-3 py-1.5 rounded-md font-medium ${!showArchived ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-50'}`}
          >
            Active
          </button>
          <button
            onClick={() => setShowArchived(true)}
            className={`px-3 py-1.5 rounded-md font-medium flex items-center gap-1.5 ${showArchived ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-50'}`}
          >
            <Archive size={14} /> Archived
          </button>
        </div>
        {selectedIds.size > 0 && (
          <div className="flex items-center gap-2 text-sm">
            <span className="text-gray-500">{selectedIds.size} selected</span>
            <button
              disabled={bulkBusy}
              onClick={() => setArchived(Array.from(selectedIds), !showArchived)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 bg-white font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
            >
              {showArchived ? <><ArchiveRestore size={14} /> Restore</> : <><Archive size={14} /> Archive</>}
            </button>
            <button
              disabled={bulkBusy}
              onClick={() => deleteQuotes(Array.from(selectedIds))}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-200 bg-red-50 font-medium text-red-600 hover:bg-red-100 disabled:opacity-50"
            >
              <Trash2 size={14} /> Delete
            </button>
            <button onClick={() => setSelectedIds(new Set())} className="p-1.5 text-gray-400 hover:text-gray-600" title="Clear selection">
              <X size={14} />
            </button>
          </div>
        )}
      </div>

      {loading ? (
        <div className="text-center py-16 text-gray-400">Loading quotes...</div>
      ) : filtered.length === 0 ? (
        <div className="text-center py-16 bg-white rounded-xl border border-gray-200">
          <FileText className="mx-auto text-gray-300 mb-3" size={40} />
          <p className="text-gray-500 mb-4">{showArchived ? 'No archived quotes' : 'No quotes yet'}</p>
          {!showArchived && (
            <button onClick={openNew} className="text-blue-600 font-medium hover:underline">
              Create your first quote
            </button>
          )}
        </div>
      ) : (
        <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-gray-500 text-xs uppercase tracking-wide">
              <tr>
                <th className="w-10 px-2 sm:px-4 py-3">
                  <input
                    type="checkbox"
                    aria-label="Select all quotes"
                    checked={filtered.length > 0 && filtered.every((q) => selectedIds.has(q.id))}
                    onChange={(e) => setSelectedIds(e.target.checked ? new Set(filtered.map((q) => q.id)) : new Set())}
                  />
                </th>
                <th className="text-left px-2 sm:px-4 py-3">Quote #</th>
                <th className="hidden sm:table-cell text-left px-2 sm:px-4 py-3">Customer</th>
                <th className="text-left px-2 sm:px-4 py-3">Status</th>
                <th className="hidden sm:table-cell text-right px-2 sm:px-4 py-3">Good</th>
                <th className="hidden sm:table-cell text-right px-2 sm:px-4 py-3">Better</th>
                <th className="hidden sm:table-cell text-right px-2 sm:px-4 py-3">Best</th>
                <th className="hidden sm:table-cell text-left px-2 sm:px-4 py-3">Created</th>
                <th className="text-right px-2 sm:px-4 py-3">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {filtered.map((q) => (
                <tr
                  key={q.id}
                  onClick={() => openEdit(q.id)}
                  className="hover:bg-gray-50 cursor-pointer transition-colors"
                >
                  <td className="w-10 px-2 sm:px-4 py-3" onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      aria-label={`Select quote ${q.quote_number}`}
                      checked={selectedIds.has(q.id)}
                      onChange={() => toggleSelected(q.id)}
                    />
                  </td>
                  <td className="px-2 sm:px-4 py-3 font-medium text-gray-900">{q.quote_number}<div className="sm:hidden mt-0.5 text-xs font-normal"><ScheduleName contactId={q.customer_id || q.contact_id} fallbackClass="text-gray-700">{contactName(q.contact_id || q.customer_id)}</ScheduleName></div></td>
                  <td className="hidden sm:table-cell px-2 sm:px-4 py-3"><ScheduleName contactId={q.customer_id || q.contact_id} fallbackClass="text-gray-700">{contactName(q.contact_id || q.customer_id)}</ScheduleName></td>
                  <td className="px-2 sm:px-4 py-3">
                    {/* Stacked on phones so neither pill breaks across lines in the narrow column. */}
                    <div className="flex flex-col sm:flex-row sm:flex-wrap items-start gap-1.5">
                      <span className={`whitespace-nowrap capitalize text-xs px-2 py-1 rounded-full font-medium ${STATUS_COLORS[q.status] || 'bg-gray-100 text-gray-700'}`}>
                        {q.status}
                      </span>
                      {q.status === 'signed' && !q.contractor_signed_at && (
                        <span className="whitespace-nowrap text-xs px-2 py-1 rounded-full font-medium bg-amber-100 text-amber-800" title="The customer has signed. Open the quote and add your signature to send them the completed copy.">
                          Countersign
                        </span>
                      )}
                      {/* The Good/Better/Best columns are hidden below sm, so on
                          a phone the highlight alone would show nothing. Name the
                          chosen tier here instead. */}
                      {signedTier(q) && (
                        <span className="sm:hidden whitespace-nowrap text-xs px-2 py-1 rounded-full font-medium bg-green-100 text-green-800">
                          {TIER_LABELS[signedTier(q)!]}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className={`hidden sm:table-cell px-2 sm:px-4 py-3 text-right ${tierCellClass(q, 'good')}`} title={signedTier(q) === 'good' ? 'Signed for this tier' : undefined}>{money(q.good_total)}</td>
                  <td className={`hidden sm:table-cell px-2 sm:px-4 py-3 text-right ${tierCellClass(q, 'better')}`} title={signedTier(q) === 'better' ? 'Signed for this tier' : undefined}>{q.include_better === false ? <span className="text-gray-300">—</span> : money(q.better_total)}</td>
                  <td className={`hidden sm:table-cell px-2 sm:px-4 py-3 text-right ${tierCellClass(q, 'best')}`} title={signedTier(q) === 'best' ? 'Signed for this tier' : undefined}>{q.include_best === false ? <span className="text-gray-300">—</span> : money(q.best_total)}</td>
                  <td className="hidden sm:table-cell px-2 sm:px-4 py-3 text-gray-500">{new Date(q.created_at).toLocaleDateString()}</td>
                  <td className="px-2 sm:px-4 py-3 text-right" onClick={(e) => e.stopPropagation()}>
                    <button
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => toggleActionMenu(q, e.currentTarget)}
                      className={`p-1.5 rounded-lg transition-colors ${actionMenu?.quote.id === q.id ? 'bg-gray-100 text-gray-700' : 'text-gray-400 hover:text-gray-700 hover:bg-gray-100'}`}
                      title="Actions"
                      aria-haspopup="menu"
                      aria-expanded={actionMenu?.quote.id === q.id}
                    >
                      <MoreVertical size={16} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {changeOrderModal}

      {actionMenu && (() => {
        const q = actionMenu.quote;
        const run = (fn: () => void) => () => { setActionMenu(null); fn(); };
        const item = 'w-full flex items-center gap-2.5 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 text-left';
        return (
          <div
            role="menu"
            onMouseDown={(e) => e.stopPropagation()}
            className="fixed z-50 w-56 bg-white border border-gray-200 rounded-xl shadow-lg py-1 overflow-y-auto"
            style={{
              right: actionMenu.right,
              maxHeight: (actionMenu.up ? actionMenu.top : window.innerHeight - actionMenu.top) - 8,
              ...(actionMenu.up ? { bottom: window.innerHeight - actionMenu.top } : { top: actionMenu.top }),
            }}
          >
            <button role="menuitem" className={item} onClick={run(() => openEdit(q.id))}><Pencil size={15} className="text-gray-400" /> Edit</button>
            <button role="menuitem" className={item} onClick={run(() => openPreview(q.id))}><FileText size={15} className="text-gray-400" /> Preview</button>
            <button role="menuitem" className={item} onClick={run(() => openDocuments(q))}><FolderOpen size={15} className="text-gray-400" /> Documents &amp; certificate</button>
            {q.share_token && (
              <button role="menuitem" className={item} onClick={run(() => window.open(shareUrl(q.share_token!), '_blank', 'noopener,noreferrer'))}><Eye size={15} className="text-gray-400" /> View customer page</button>
            )}
            <button role="menuitem" className={item} onClick={run(() => handleCopyLink(q))}><Link2 size={15} className="text-gray-400" /> Copy share link</button>
            <button role="menuitem" className={item} onClick={run(() => handleSendQuote(q))}><Send size={15} className="text-gray-400" /> Email to customer</button>
            <button role="menuitem" className={item} onClick={run(() => handleDuplicate(q))}><Copy size={15} className="text-gray-400" /> Duplicate</button>
            {q.project_type === 'inspection_report' && (
              <button role="menuitem" className={item} onClick={run(() => handleConvertToQuote(q))}><ArrowRightLeft size={15} className="text-blue-500" /> Convert to retail quote</button>
            )}
            {q.status === 'signed' && (
              <button role="menuitem" className={item} onClick={run(() => setChangeOrderFor({ id: q.id, quoteNumber: q.quote_number, customerId: q.customer_id || q.contact_id }))}><Pencil size={15} className="text-amber-500" /> Create change order</button>
            )}
            <div className="my-1 border-t border-gray-100" />
            <button role="menuitem" className={item} onClick={run(() => openReceipts(q))}><DollarSign size={15} className="text-emerald-500" /> Payments &amp; receipts</button>
            {q.status === 'signed' && (
              <button role="menuitem" className={item} onClick={run(() => openInvoice(q))}><Receipt size={15} className="text-gray-400" /> Create invoice</button>
            )}
            {q.status === 'signed' && (
              <button role="menuitem" className={item} onClick={run(() => openWorkOrder(q))}><ClipboardList size={15} className="text-gray-400" /> Create work order</button>
            )}
            <div className="my-1 border-t border-gray-100" />
            <button role="menuitem" className={item} disabled={bulkBusy} onClick={run(() => setArchived([q.id], !showArchived))}>
              {showArchived ? <ArchiveRestore size={15} className="text-amber-500" /> : <Archive size={15} className="text-amber-500" />}
              {showArchived ? 'Restore' : 'Archive'}
            </button>
            {q.status !== 'signed' && (
              <button role="menuitem" className={`${item} text-red-600 hover:bg-red-50`} disabled={bulkBusy} onClick={run(() => deleteQuotes([q.id]))}><Trash2 size={15} /> Delete</button>
            )}
          </div>
        );
      })()}

      {docsHub && (
        <DocumentsWizard
          quotes={docsHub.quotes}
          company={docsHub.company}
          currentUserId={profile?.id}
          currentUserRole={profile?.role}
          initialQuote={docsHub.initial ?? undefined}
          onClose={() => setDocsHub(null)}
          onOpenCertPanel={(quote) => {
            setCertPanel({ quote, company: docsHub.company });
            setDocsHub(null);
          }}
          onOpenWorkOrderPanel={(quote) => {
            setDocsHub(null);
            void openWorkOrder(quote);
          }}
        />
      )}

      {certPanel && (
        <DocumentsPanel
          quote={certPanel.quote}
          company={certPanel.company}
          onClose={() => setCertPanel(null)}
          onCertSent={() => {
            setCertPanel(null);
            loadQuotes();
          }}
        />
      )}

      {workOrderQuote && workOrderCompany && companyId && (() => {
        const customerId = workOrderQuote.customer_id || workOrderQuote.contact_id;
        const contact = state.contacts.find((c) => c.id === customerId);
        const tier = (workOrderQuote.selected_tier || '').toLowerCase();
        return (
          <WorkOrderPanel
            quoteId={workOrderQuote.id}
            quoteNumber={workOrderQuote.quote_number}
            companyId={companyId}
            customerId={customerId || undefined}
            customerName={contact ? `${contact.firstName} ${contact.lastName}`.trim() : 'Customer'}
            customerAddress={contact ? [contact.address, contact.city, contact.state, contact.zip].filter(Boolean).join(', ') : ''}
            projectDescription={workOrderQuote.project_description || workOrderQuote.cover_page_title || ''}
            signedTier={tier === 'good' || tier === 'better' || tier === 'best' ? tier : undefined}
            company={workOrderCompany}
            onClose={() => setWorkOrderQuote(null)}
            onSaved={() => setWorkOrderQuote(null)}
          />
        );
      })()}

      {receiptQuote && receiptCompany && companyId && profile?.id && (
        <ReceiptPanel
          companyId={companyId}
          userId={profile.id}
          userRole={profile.role}
          quote={receiptQuote}
          company={receiptCompany}
          onClose={(paymentSaved?: boolean) => {
            setReceiptQuote(null);
            if (paymentSaved) loadQuotes();
          }}
        />
      )}

      {invoiceQuote && invoiceCompany && companyId && (() => {
        const iq = invoiceQuote;
        const st = iq.selected_tier;
        // Same tier choice as QuoteMGR: a multi-tier or unset selection invoices the
        // highest tier the quote offers.
        const tier: 'good' | 'better' | 'best' =
          st === 'good' || st === 'better' || st === 'best' ? st
            : iq.include_better === false && iq.include_best === false ? 'good'
            : iq.include_best === false ? 'better' : 'best';
        const tierTotal = (manual: number | null, stored: number | null) =>
          iq.use_manual_totals && manual != null ? Number(manual) : stored != null ? Number(stored) : undefined;
        const cust = iq.customer;
        return (
          <InvoiceBuilder
            quoteId={iq.id}
            quoteNumber={iq.quote_number}
            selectedTier={tier}
            includeBetter={iq.include_better !== false}
            includeBest={iq.include_best !== false}
            goodTotal={tierTotal(iq.manual_good_total, iq.good_total)}
            betterTotal={tierTotal(iq.manual_better_total, iq.better_total)}
            bestTotal={tierTotal(iq.manual_best_total, iq.best_total)}
            useManualTotal={!!iq.use_manual_totals}
            goodTierName={iq.good_tier_name || 'Good'}
            betterTierName={iq.better_tier_name || 'Better'}
            bestTierName={iq.best_tier_name || 'Best'}
            companyId={companyId}
            customerId={iq.customer_id ?? cust?.id}
            customerName={cust ? `${cust.first_name || ''} ${cust.last_name || ''}`.trim() || 'Customer' : 'Customer'}
            customerEmail={cust?.email || ''}
            customerAddress={cust ? [cust.address, cust.city, cust.state, cust.zip].filter(Boolean).join(', ') : ''}
            company={invoiceCompany}
            onClose={() => setInvoiceQuote(null)}
            onSaved={() => setInvoiceQuote(null)}
          />
        );
      })()}
    </div>
  );
}
