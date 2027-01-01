import { SOLD_STATUSES } from '@/lib/statusDefinitions';
import React, { useReducer, useEffect, useCallback, useRef, Suspense, useState } from 'react';
import { ESTIMATE_SAVED } from '@/lib/scopeBuilder/saved';
import { lazyScreen } from '@/lib/lazyScreen';
import { CRMContext, crmReducer, CRMState, ViewType } from '@/lib/crmStore';
import { AuthProvider, useAuth } from '@/lib/authContext';
import { PermissionProvider } from '@/lib/permissions/PermissionProvider';
import { db, DbCompany } from '@/lib/database';
import { filterRecentlyDeleted } from '@/lib/recentlyDeleted';
import { supabase } from '@/lib/supabase';
import { toast } from 'sonner';
import {
  defaultBoards,
  defaultLeadSources,
  Contact,
  Communication,
  Appointment,
  Invoice,
  KanbanBoard,
  LeadSource,
  Automation,
  TeamMember,
  toQuoteSummary,
} from '@/lib/crmData';
import { runStaleLeadDetection, detectAndNotifyUnassignedContacts } from '@/lib/staleLeadDetection';

// Import core components (needed immediately)
import Sidebar from './crm/Sidebar';
import TopBar from './crm/TopBar';
import AuthPage from './crm/AuthPage';
import UpdatePassword from '@/pages/UpdatePassword';
import QuickAddModal from './crm/QuickAddModal';
import ResponsiveLayout from './mobile/ResponsiveLayout';
import { useIsMobile } from '@/hooks/useMediaQuery';
import { Building2, Loader2, Zap, X, Tag, WifiOff, AlertTriangle, Download } from 'lucide-react';
import { SubscriptionProvider, useSubscription } from '@/contexts/SubscriptionContext';
import { exportAllData } from '@/lib/exportUtils';
import { IN_APP, IS_NATIVE_APP, HIDE_PURCHASES, inAppStartView, inAppStartBoard, inAppStartContactId } from '@/lib/inAppMode';
import { needsCardForTrial, hasCardOnTrial, TRIAL_INFO_PATH } from '@/lib/trial';
import StartTrialGate from './crm/StartTrialGate';
import { toLocalDateString } from '@/lib/dates';

// Lazy load all CRM view components for better code splitting
const Dashboard = lazyScreen(() => import('./crm/Dashboard'));
const PipelineBoard = lazyScreen(() => import('./crm/PipelineBoard'));
const ContactList = lazyScreen(() => import('./crm/ContactList'));
const ContactDetail = lazyScreen(() => import('./crm/ContactDetail'));
const CommunicationHub = lazyScreen(() => import('./crm/CommunicationHub'));
const CalendarView = lazyScreen(() => import('./crm/CalendarView'));
const DocumentCenter = lazyScreen(() => import('./crm/DocumentCenter'));
const FinancialDashboard = lazyScreen(() => import('./crm/FinancialDashboard'));
const InvoicesPage = lazyScreen(() => import('./crm/InvoicesPage'));
const TeamView = lazyScreen(() => import('./crm/TeamView'));
const AutomationsView = lazyScreen(() => import('./crm/AutomationsView'));
const AIBotsView = lazyScreen(() => import('./crm/AIBotsView'));
const SettingsView = lazyScreen(() => import('./crm/SettingsView'));
const AIAssistant = lazyScreen(() => import('./crm/AIAssistant'));
const SuppliersView = lazyScreen(() => import('./crm/SuppliersView'));
const QuotesView = lazyScreen(() => import('./crm/QuotesView'));
const StormSearchView = lazyScreen(() => import('./crm/StormSearchView'));
const ProjectsView = lazyScreen(() => import('./crm/ProjectsView'));
const WorkOrdersView = lazyScreen(() => import('./crm/WorkOrdersView'));
const MaterialOrdersView = lazyScreen(() => import('./crm/MaterialOrdersView'));
const ExpenseTracker = lazyScreen(() => import('./crm/ExpenseTracker'));
const DocumentTemplates = lazyScreen(() => import('./crm/DocumentTemplates'));
const ReportsAnalytics = lazyScreen(() => import('./crm/ReportsAnalytics'));
const SalesAnalytics = lazyScreen(() => import('./crm/SalesAnalytics'));
const InsuranceTrackingView = lazyScreen(() => import('./crm/InsuranceTrackingView'));
const SupplementTrackingView = lazyScreen(() => import('./crm/SupplementTrackingView'));
const CrewScheduleView = lazyScreen(() => import('./crm/CrewScheduleView'));
const EquipmentView = lazyScreen(() => import('./crm/EquipmentView'));
const CommissionPayrollView = lazyScreen(() => import('./crm/CommissionPayrollView'));
const InspectionsView = lazyScreen(() => import('./crm/InspectionsView'));

// --- LocalStorage data cache (stale-while-revalidate) ---
const DATA_CACHE_KEY = 'crm_app_data_v1';
const LAST_COMPANY_KEY = 'crm_last_company_id';
const DATA_CACHE_TTL = 30 * 24 * 60 * 60 * 1000; // 30 days — covers long periods of inactivity

function readDataCache(companyId: string): Record<string, unknown> | null {
  try {
    const raw = localStorage.getItem(DATA_CACHE_KEY);
    if (!raw) return null;
    const { v, cid, ts, data } = JSON.parse(raw);
    if (v !== 1 || cid !== companyId || Date.now() - ts > DATA_CACHE_TTL) return null;
    return data as Record<string, unknown>;
  } catch { return null; }
}

function writeDataCache(companyId: string, data: unknown): void {
  try {
    localStorage.setItem(DATA_CACHE_KEY, JSON.stringify({ v: 1, cid: companyId, ts: Date.now(), data }));
    // Also store company_id separately so we can preload cache before auth resolves on next refresh
    localStorage.setItem(LAST_COMPANY_KEY, companyId);
  } catch { /* quota exceeded or private browsing — silently skip */ }
}

// Preload cache immediately using the last known company_id — before auth resolves.
// This eliminates the blank/mock-data flash on hard refresh.
function preloadCachedData(): Record<string, unknown> | null {
  try {
    const companyId = localStorage.getItem(LAST_COMPANY_KEY);
    if (!companyId) return null;
    return readDataCache(companyId);
  } catch { return null; }
}

// Initial CRM state (completely empty)
const getInitialView = (): ViewType => {
  // The TrussCENTER app opening one tool.
  if (inAppStartView) return inAppStartView;
  try {
    const saved = localStorage.getItem('crm_current_view');
    if (saved) return saved as ViewType;
  } catch (e) { console.warn('[AppLayout] sessionStorage read failed (private browsing?):', e); }
  return 'contacts';
};

const initialState: CRMState = {
  currentUser: null,
  companyId: null,
  currentView: getInitialView(),
  // The TrussCENTER app opening one customer's full page.
  selectedContactId: inAppStartContactId,
  contextContactId: inAppStartContactId,
  viewHistory: [],
  selectedBoardId: 'board-retail',
  contacts: [],
  teamMembers: [],
  boards: defaultBoards, // Use default boards as fallback
  leadSources: defaultLeadSources,
  appointments: [],
  invoices: [],
  automations: [],
  suppliers: [],
  materialOrders: [],
  quotes: [],
  projects: [],
  workOrders: [],
  sidebarCollapsed: false,
  searchQuery: '',
  filterStatus: 'all',
  filterAssignee: 'all',
  showQuickAdd: false,
  showInvoiceModal: false,
  selectedInvoiceId: null,
  invoiceModalPrefill: null,
  pendingAppointmentContactId: null,
  pendingAppointmentId: null,
  pendingQuote: null,
  pendingQuoteAction: null,
  isLoading: true,
  isInitialized: false,
  notifications: [],
  documentTemplates: [],
  companyGoals: [],
};

function buildFallbackAvatar(firstName?: string, lastName?: string, email?: string) {
  const avatarName = `${firstName || ''} ${lastName || ''}`.trim() || email || 'User';
  return `https://ui-avatars.com/api/?name=${encodeURIComponent(avatarName)}&background=random`;
}

// View Router Component
// Views accessible in read-only (expired subscription) mode
const EXPIRED_ALLOWED_VIEWS = new Set<ViewType>([
  'contacts', 'pipeline', 'contact-detail',
  'calendar', 'documents', 'financial', 'invoices', 'estimates', 'quotes', 'reports', 'settings',
]);

function ViewRouter() {
  const { state, dispatch } = React.useContext(CRMContext)!;
  const { isExpiredReadOnly } = useSubscription();

  // When expired, silently redirect blocked views to contacts list
  const view = isExpiredReadOnly && !EXPIRED_ALLOWED_VIEWS.has(state.currentView)
    ? 'contacts'
    : state.currentView;

  // Wrap each view in Suspense for lazy loading
  const renderView = () => {
    switch (view) {
      case 'dashboard':
        return <Dashboard />;
      case 'pipeline':
        return <PipelineBoard />;
      case 'contacts':
        return <ContactList />;
      case 'contact-detail':
        return <ContactDetail />;
      case 'communications':
        return <CommunicationHub />;
      case 'calendar':
        return <CalendarView />;
      case 'documents':
        return <DocumentCenter />;
      case 'financial':
        return <FinancialDashboard />;
      case 'invoices':
        return <InvoicesPage />;
      case 'team':
        return <TeamView />;
      case 'automations':
        return <AutomationsView />;
      case 'ai-bots':
        return <AIBotsView />;
      case 'suppliers':
        return <SuppliersView />;
      // Quotes replaced Estimates; older links and saved views still land here.
      case 'estimates':
      case 'quotes':
        return <QuotesView />;
      case 'storm-search':
        return <StormSearchView />;
      case 'projects':
        return <ProjectsView />;
      case 'work-orders':
        return <WorkOrdersView />;
      case 'material-orders':
        return <MaterialOrdersView />;
      case 'expenses':
        return <ExpenseTracker />;
      case 'document-templates':
        return <DocumentTemplates />;
      case 'reports':
        return <ReportsAnalytics />;
      case 'sales-analytics':
        return <SalesAnalytics />;
      case 'insurance-tracking':
        return <InsuranceTrackingView />;
      case 'supplement-tracking':
        return <SupplementTrackingView />;
      case 'crew-schedule':
        return <CrewScheduleView />;
      case 'equipment':
        return <EquipmentView />;
      case 'commission-payroll':
        return <CommissionPayrollView />;
      case 'inspections':
        return <InspectionsView />;
      case 'settings':
        return <SettingsView />;
      case 'ai-assistant':
        return <AIAssistant />;
      default:
        return <Dashboard />;
    }
  };

  return (
    <Suspense fallback={<ViewLoadingFallback />}>
      {renderView()}
    </Suspense>
  );
}

// Loading fallback for lazy-loaded views
function ViewLoadingFallback() {
  return (
    <div className="flex items-center justify-center h-full min-h-[400px]">
      <div className="text-center">
        <Loader2 className="animate-spin mx-auto mb-2 text-primary" size={32} />
        <p className="text-sm text-muted-foreground">Loading view...</p>
      </div>
    </div>
  );
}

// Loading Screen
function LoadingScreen() {
  return (
    <div className="min-h-screen bg-black flex items-center justify-center relative overflow-hidden">
      {/* Spotlight effect */}
      <div className="absolute inset-0 pointer-events-none" style={{
        background: 'radial-gradient(ellipse 60% 50% at 50% 0%, rgba(212,170,80,0.18) 0%, transparent 70%)'
      }} />
      {/* Dark vignette */}
      <div className="absolute inset-0 pointer-events-none" style={{
        background: 'radial-gradient(ellipse 90% 90% at 50% 50%, transparent 40%, rgba(0,0,0,0.7) 100%)'
      }} />

      <div className="relative text-center flex flex-col items-center">
        {/* Shield logo */}
        <img
          src="/trussctr-logo-shield.png"
          alt="TrussCTR Logo"
          className="w-56 h-56 object-contain mb-6 drop-shadow-2xl"
          style={{ filter: 'drop-shadow(0 0 32px rgba(212,170,80,0.35))' }}
        />

        {/* Title */}
        <h1 className="text-3xl font-extrabold text-white tracking-wide mb-1"
            style={{ textShadow: '0 2px 16px rgba(0,0,0,0.8)' }}>
          TrussCTR Web&nbsp;
          <span className="text-yellow-400">•</span>
          &nbsp;v1.0
        </h1>

        {/* Loader */}
        <div className="flex items-center justify-center gap-2 mt-4 text-slate-400">
          <Loader2 className="animate-spin" size={18} />
          <span className="text-sm tracking-wider uppercase">Loading your data...</span>
        </div>
      </div>
    </div>
  );
}

// Helper function to convert DB contact to app contact
function dbContactToAppContact(dbContact: any): Contact {
  return {
    id: dbContact.id,
    firstName: dbContact.first_name,
    lastName: dbContact.last_name,
    email: dbContact.email || '',
    phone1: dbContact.phone1 || '',
    phone2: dbContact.phone2,
    address: dbContact.address || '',
    city: dbContact.city || '',
    state: dbContact.state || '',
    zip: dbContact.zip || '',
    status: dbContact.status,
    leadSource: dbContact.lead_source || '',
    assignedTo: dbContact.assigned_to || '',
    createdAt: dbContact.created_at,
    updatedAt: dbContact.updated_at,
    statusChangedAt: dbContact.status_changed_at,
    tags: dbContact.tags || [],
    insuranceCompany: dbContact.insurance_company,
    policyNumber: dbContact.policy_number,
    claimNumber: dbContact.claim_number,
    adjusterName: dbContact.adjuster_name,
    adjusterPhone: dbContact.adjuster_phone,
    adjusterEmail: dbContact.adjuster_email,
    deductible: dbContact.deductible,
    dateOfLoss: (dbContact as any).date_of_loss ?? undefined,
    projectType: dbContact.project_type,
    projectValue: dbContact.project_value,
    roughEstimate: (dbContact as any).rough_estimate ?? undefined,
    depositAmount: dbContact.deposit_amount,
    depositPaid: dbContact.deposit_paid,
    depositDate: dbContact.deposit_date,
    finalPaymentAmount: dbContact.final_payment_amount,
    finalPaymentPaid: dbContact.final_payment_paid,
    finalPaymentDate: dbContact.final_payment_date,
    isRetail: dbContact.is_retail,
    retailNotes: dbContact.retail_notes,
    notes: dbContact.notes,
    communications: [],
  };
}

function dbCommunicationToAppCommunication(dbCommunication: any, fallbackUserName: string): Communication {
  return {
    id: dbCommunication.id,
    contactId: dbCommunication.contact_id,
    type: dbCommunication.type,
    direction: dbCommunication.direction,
    subject: dbCommunication.subject,
    content: dbCommunication.content,
    timestamp: dbCommunication.created_at,
    userId: dbCommunication.user_id || '',
    userName: dbCommunication.is_auto ? 'System' : fallbackUserName,
    isAuto: dbCommunication.is_auto || false,
  };
}

// Helper function to convert DB appointment to app appointment
function dbAppointmentToAppAppointment(dbAppointment: any, contacts: Contact[]): Appointment {
  const contact = contacts.find(c => c.id === dbAppointment.contact_id);

  let date = dbAppointment.date;
  let time = dbAppointment.time;
  let duration = dbAppointment.duration;

  if ((!date || !time) && dbAppointment.start_time) {
    const start = new Date(dbAppointment.start_time);
    const end = dbAppointment.end_time ? new Date(dbAppointment.end_time) : null;

    // The local day, to match the local time below it: toISOString() would file
    // an evening appointment under the next day.
    date = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}-${String(start.getDate()).padStart(2, '0')}`;
    time = `${String(start.getHours()).padStart(2, '0')}:${String(start.getMinutes()).padStart(2, '0')}`;

    if (!duration) {
      duration =
        end && !Number.isNaN(end.getTime())
          ? Math.max(15, Math.round((end.getTime() - start.getTime()) / (1000 * 60)))
          : 60;
    }
  }

  return {
    id: dbAppointment.id,
    contactId: dbAppointment.contact_id,
    contactName: contact ? `${contact.firstName} ${contact.lastName}` : 'Unknown',
    title: dbAppointment.title,
    type: dbAppointment.type,
    date: date || toLocalDateString(),
    time: time || '09:00',
    duration: duration || 60,
    assignedTo: dbAppointment.assigned_to || '',
    location: dbAppointment.location || '',
    notes: dbAppointment.notes,
    status: dbAppointment.status,
    createdAt: dbAppointment.created_at ?? undefined,
  };
}

// Helper function to convert DB invoice to app invoice
function dbInvoiceToAppInvoice(dbInvoice: any, contacts: Contact[]): Invoice {
  // Invoices are filed against customer_id (contact_id is the older name for the same thing).
  const contactId = dbInvoice.contact_id || dbInvoice.customer_id || '';
  const contact = contacts.find(c => c.id === contactId);
  return {
    id: dbInvoice.id,
    invoiceNumber: dbInvoice.invoice_number || undefined,
    contactId,
    contactName: contact ? `${contact.firstName} ${contact.lastName}` : 'Customer removed',
    jobId: dbInvoice.job_id || '',
    // The column is `total`; there is no `amount`, which made every invoice read as $NaN.
    amount: Number(dbInvoice.total ?? dbInvoice.amount ?? 0),
    status: dbInvoice.status,
    dueDate: dbInvoice.due_date || '',
    createdAt: dbInvoice.created_at,
    paidAt: dbInvoice.paid_at,
    quoteId: dbInvoice.quote_id || undefined,
    items: [], // Items loaded separately if needed
  };
}


// Helper function to convert DB project to app project
function dbProjectToAppProject(p: any, contacts: Contact[]): any {
  const contact = contacts.find(c => c.id === p.contact_id);
  const contactName = contact ? `${contact.firstName} ${contact.lastName}`.trim() : '';
  return {
    id: p.id,
    projectNumber: p.project_number,
    name: p.name,
    contactId: p.contact_id,
    contactName,
    estimateId: p.estimate_id,
    description: p.description,
    status: p.status,
    priority: p.priority,
    startDate: p.start_date,
    endDate: p.end_date,
    completedDate: p.completed_date,
    estimatedBudget: Number(p.estimated_budget || 0),
    actualCost: Number(p.actual_cost || 0),
    materialCostGoal: Number(p.material_cost_goal || 0),
    subcontractorCostGoal: Number(p.subcontractor_cost_goal || 0),
    salesRepPayGoal: Number(p.labor_cost_goal || 0),
    otherExpensesGoal: Number(p.other_cost_goal || 0),
    actualMaterialCost: Number(p.material_cost || 0),
    actualSubcontractorCost: Number(p.subcontractor_cost || 0),
    actualSalesRepPay: Number(p.labor_cost || 0),
    actualOtherExpenses: Number(p.other_cost || 0),
    address: p.address,
    city: p.city,
    state: p.state,
    zip: p.zip,
    projectManagerId: p.project_manager_id,
    projectManagerName: '',
    notes: p.notes,
    tags: p.tags || [],
    createdBy: p.created_by,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  };
}

// Helper function to convert DB work order to app work order
function dbWorkOrderToAppWorkOrder(wo: any, contacts: Contact[], projects: any[]): any {
  const contact = contacts.find(c => c.id === wo.contact_id);
  const contactName = contact ? `${contact.firstName} ${contact.lastName}`.trim() : '';
  const projectName = projects.find((p: any) => p.id === wo.project_id)?.name || '';
  return {
    id: wo.id,
    workOrderNumber: wo.work_order_number,
    projectId: wo.project_id,
    projectName,
    contactId: wo.contact_id,
    contactName,
    title: wo.title,
    description: wo.description,
    status: wo.status,
    priority: wo.priority,
    scheduledDate: wo.scheduled_date,
    startedAt: wo.started_at,
    completedAt: wo.completed_at,
    assignedTo: wo.assigned_to || [],
    assignedToNames: [],
    estimatedHours: wo.estimated_hours ? Number(wo.estimated_hours) : undefined,
    actualHours: wo.actual_hours ? Number(wo.actual_hours) : undefined,
    laborCost: Number(wo.labor_cost || 0),
    materialCost: Number(wo.material_cost || 0),
    totalCost: Number(wo.total_cost || 0),
    address: wo.address,
    city: wo.city,
    state: wo.state,
    zip: wo.zip,
    notes: wo.notes,
    attachments: wo.attachments || [],
    checklistItems: wo.checklist_items || [],
    createdBy: wo.created_by,
    createdAt: wo.created_at,
    updatedAt: wo.updated_at,
  };
}

// Trial banner shown when subscription_status is 'trialing' (7-day trial).
// With a card on file: when the card will be charged. Without one (companies
// from before cards were taken at sign-up): the 50% off launch offer, then a
// countdown for the last 3 days.
const LAUNCH_PROMO_CODE = 'LAUNCH50';
const BILLING_SETTINGS_VIEW = 'billing';

function TrialBanner({ companyId }: { companyId: string | null }) {
  const [company, setCompany] = useState<DbCompany | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!companyId) return;
    db.getCompany(companyId, { fresh: true }).then((c) => { if (c) setCompany(c); });
  }, [companyId]);

  if (dismissed || !company) return null;
  if (company.subscription_status !== 'trialing') return null;
  if (!company.trial_ends_at) return null;

  const trialEndMs = new Date(company.trial_ends_at).getTime();
  const daysLeft = Math.ceil((trialEndMs - Date.now()) / (1000 * 60 * 60 * 24));
  if (daysLeft <= 0) return null;

  if (hasCardOnTrial(company)) {
    const chargeDate = new Date(company.trial_ends_at).toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
    const planName = company.subscription_plan ? company.subscription_plan.charAt(0).toUpperCase() + company.subscription_plan.slice(1) : 'your';
    return (
      <div className="flex items-center justify-between gap-3 bg-blue-50 border-b border-blue-200 px-4 py-2 text-sm text-blue-900">
        <span>
          <strong>Free trial: {daysLeft} day{daysLeft !== 1 ? 's' : ''} left.</strong>{' '}
          Your card will be charged for the {planName} plan on {chargeDate}. Cancel anytime before then in Settings → Subscription Plan.{' '}
          <a href={TRIAL_INFO_PATH} target="_blank" rel="noopener noreferrer" className="underline">How the trial works</a>
        </span>
        <button
          onClick={() => setDismissed(true)}
          className="flex-shrink-0 p-1 rounded hover:bg-blue-100 transition-colors"
          aria-label="Dismiss"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  // Launch offer for the first part of the trial, then a countdown for the last 3 days.
  const showDiscount = daysLeft > 3;
  const showUrgency = daysLeft <= 3;

  const handleCopy = () => {
    navigator.clipboard.writeText(LAUNCH_PROMO_CODE).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  if (showDiscount) {
    return (
      <div className="flex items-center justify-between gap-3 bg-indigo-600 px-4 py-2 text-sm text-white">
        <div className="flex items-center gap-2 min-w-0">
          <Tag className="w-4 h-4 flex-shrink-0" />
          <span className="truncate">
            <strong>Launch offer:</strong> Get <strong>50% off your first 3 months</strong> on any <strong>monthly</strong> plan — subscribe within your trial week.
          </span>
          <button
            onClick={handleCopy}
            className="flex-shrink-0 flex items-center gap-1 bg-white/20 hover:bg-white/30 border border-white/40 rounded px-2 py-0.5 text-xs font-mono font-bold transition-colors"
            title="Copy promo code"
          >
            {copied ? '✓ Copied!' : LAUNCH_PROMO_CODE}
          </button>
          <span className="text-white/70 text-xs flex-shrink-0">Enter at checkout → Billing</span>
        </div>
        <button
          onClick={() => setDismissed(true)}
          className="flex-shrink-0 p-1 rounded hover:bg-white/20 transition-colors"
          aria-label="Dismiss"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  if (showUrgency) {
    return (
      <div className="flex items-center justify-between gap-3 bg-yellow-50 border-b border-yellow-200 px-4 py-2 text-sm text-yellow-800">
        <div className="flex items-center gap-2 flex-wrap">
          <Zap className="w-4 h-4 flex-shrink-0" />
          <span>
            Your free trial ends in <strong>{daysLeft} day{daysLeft !== 1 ? 's' : ''}</strong>.{' '}
            Use code at checkout for <strong>50% off 3 months</strong> (monthly plans only).
          </span>
          <button
            onClick={handleCopy}
            className="flex-shrink-0 flex items-center gap-1 bg-yellow-200 hover:bg-yellow-300 border border-yellow-400 rounded px-2 py-0.5 text-xs font-mono font-bold transition-colors"
            title="Copy promo code"
          >
            {copied ? '✓ Copied!' : LAUNCH_PROMO_CODE}
          </button>
        </div>
        <button
          onClick={() => setDismissed(true)}
          className="flex-shrink-0 p-1 rounded hover:bg-yellow-100 transition-colors"
          aria-label="Dismiss"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  return null;
}

// Connection status banner shown when WebSocket fails
function ConnectionStatusBanner({ show, onDismiss }: { show: boolean; onDismiss: () => void }) {
  if (!show) return null;

  return (
    <div className="flex items-center justify-between gap-3 bg-orange-600 px-4 py-2 text-sm text-white">
      <div className="flex items-center gap-2 min-w-0">
        <WifiOff className="w-4 h-4 flex-shrink-0" />
        <span className="truncate">
          <strong>Connection unstable</strong> — Using offline mode with auto-sync every 20 seconds. Your data is safe.
        </span>
      </div>
      <button
        onClick={onDismiss}
        className="flex-shrink-0 p-1 rounded hover:bg-white/20 transition-colors"
        aria-label="Dismiss"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

// Expired subscription banner — non-dismissable, shown in read-only mode
function ExpiredBanner({
  companyId,
  onGoToBilling,
}: {
  companyId: string | null;
  onGoToBilling: () => void;
}) {
  const { state } = React.useContext(CRMContext)!;

  const handleExportAll = () => {
    try {
      exportAllData(
        state.contacts,
        state.projects,
        state.workOrders ?? [],
        state.materialOrders ?? [],
        state.quotes ?? [],
        state.suppliers ?? [],
        state.invoices ?? [],
        state.appointments ?? [],
        'TrussCTR-Export',
      );
    } catch (e) {
      console.error('[ExpiredBanner] Export failed', e);
    }
  };

  return (
    <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 bg-amber-50 border-b border-amber-200 px-4 py-3 text-sm">
      <div className="flex items-start gap-2 min-w-0">
        <AlertTriangle className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
        <span className="text-amber-800">
          <strong>Your subscription has ended.</strong>{' '}
          Your data is safe — you can view your contacts and export everything below. Upgrade to re-enable all features.
        </span>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <button
          onClick={handleExportAll}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-white border border-amber-300 text-amber-800 rounded-lg text-xs font-semibold hover:bg-amber-100 transition-colors"
        >
          <Download className="w-3.5 h-3.5" />
          Export All Data
        </button>
        <button
          onClick={onGoToBilling}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-amber-600 text-white rounded-lg text-xs font-semibold hover:bg-amber-700 transition-colors"
        >
          Subscribe Now
        </button>
      </div>
    </div>
  );
}

// CRM App (authenticated view)
function CRMApp() {
  const { profile, user, loading: authLoading } = useAuth();
  const [state, dispatch] = useReducer(crmReducer, initialState, () => {
    // On first render, immediately hydrate state from the last-known cache so the
    // user sees their real data instead of blank/default boards during auth restore.
    const preloaded = preloadCachedData();
    if (preloaded) {
      // Mark as initialized immediately so the loading screen is skipped entirely
      // on refresh when cached data exists. Fresh data will still fetch in the
      // background via loadData() and silently update the UI.
      return {
        ...initialState,
        ...(preloaded as Partial<CRMState>),
        isInitialized: true,
        isLoading: false,
      };
    }
    return initialState;
  });
  // Read-only mode — true when trial is expired, subscription canceled, or past-due.
  // Users can still log in, view contacts, and export data; write actions are blocked.
  const [isExpiredReadOnly, setIsExpiredReadOnly] = useState(false);
  // The company's billing record, for the card step new companies go through.
  const [billingCompany, setBillingCompany] = useState<DbCompany | null>(null);
  const [connectionUnstable, setConnectionUnstable] = useState(false);
  // The TrussCENTER app asked for a board: pick it once the company's boards
  // are loaded (their ids are generated per company, so match by type).
  const inAppBoardApplied = useRef(false);
  useEffect(() => {
    if (!inAppStartBoard || inAppBoardApplied.current) return;
    const board = state.boards.find((b) => b.type === inAppStartBoard);
    if (!board || !state.companyId) return;
    inAppBoardApplied.current = true;
    dispatch({ type: 'SELECT_BOARD', payload: board.id });
  }, [state.boards, state.companyId]);
  useEffect(() => {
    try { localStorage.setItem('crm_current_view', state.currentView); } catch (e) { console.warn('[AppLayout] localStorage write failed (private browsing?):', e); }
  }, [state.currentView]);
  const realtimeFailedRef = useRef(false);
  const realtimeChannelRef = useRef<any>(null);
  const isReloadingRef = useRef(false);
  // Each loadData call takes a number; only the latest one may write its result, so a slow, older load
  // (e.g. the first load overlapping a focus refresh) can never replace newer data with an older list.
  const loadSeqRef = useRef(0);
  const queuedReloadRef = useRef(false);
  const lastHiddenAtRef = useRef<number>(0);
  // Always-current snapshot of state for use inside realtime handler closures.
  // Handlers are created once (on company_id), so without this ref they'd hold
  // stale state (e.g. an empty contacts array for contactName lookups).
  const stateRef = useRef(state);
  useEffect(() => { stateRef.current = state; }, [state]);

  // Race a DB fetch against a per-query timeout; resolves to fallback on timeout instead of
  // blocking the whole Promise.all. Prevents a single slow Supabase query from stalling the UI.
  const withFetchTimeout = <T,>(p: Promise<T>, fallback: T, ms = 8000): Promise<T> =>
    Promise.race([p, new Promise<T>(resolve => setTimeout(() => resolve(fallback), ms))]);

  // Load data from database
  const loadData = useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent ?? false;
    if (!profile?.company_id) {
      // profile.company_id not yet available — keep the loading screen up.
      // The LoadingScreen is now also shown while !profile?.company_id, so we
      // don't need to dispatch SET_LOADING: false here. Dispatching it too early
      // caused a blank-contacts flash before the profile arrived.
      return;
    }

    dispatch({ type: 'SET_COMPANY_ID', payload: profile.company_id });
    const loadSeq = ++loadSeqRef.current;

    // Serve cached data immediately so the UI isn't blank while fresh data loads.
    // On the first-ever load (no cache) we show the loading screen as before.
    const cached = !silent ? readDataCache(profile.company_id) : null;
    // Track whether we already showed data from cache — used below to avoid
    // overwriting good cached data with empty/timed-out Supabase results.
    const loadedFromCache = cached !== null;
    if (cached) {
      dispatch({ type: 'INITIALIZE_DATA', payload: cached as any });
      // Don't show the loading screen — continue fetching fresh data silently.
    } else if (!silent) {
      dispatch({ type: 'SET_LOADING', payload: true });
    }

    try {
      // Load contacts + appointments first (3 s timeout) so customers appear
      // immediately. Everything else loads in the same parallel batch with a
      // longer timeout — they arrive and silently update state when ready.
      const [
        dbContacts,
        dbCommunications,
        dbAppointments,
        dbInvoices,
        dbBoards,
        dbLeadSources,
        dbAutomations,
        dbTeamMembers,
        , // getCompany result — pre-warm only, not used directly
        dbQuotes,
        dbProjects,
        dbWorkOrders,
        dbSuppliers,
        dbMaterialOrders,
      ] = await Promise.all([
        // null = the read failed or timed out (handled below), unlike [] which means no contacts.
        withFetchTimeout(db.getAllContacts(profile.company_id), null, 8000),
        withFetchTimeout(db.getCommunications(profile.company_id), [], 8000),
        withFetchTimeout(db.getAppointments(profile.company_id), null, 8000),
        withFetchTimeout(db.getInvoices(profile.company_id), null, 8000),
        withFetchTimeout(db.getKanbanBoards(profile.company_id), [], 8000),
        withFetchTimeout(db.getLeadSources(profile.company_id), [], 8000),
        withFetchTimeout(db.getAutomations(profile.company_id), [], 8000),
        withFetchTimeout(db.getTeamMembers(profile.company_id), null, 8000),
        withFetchTimeout(db.getCompany(profile.company_id), null, 8000), // pre-warm company cache
        withFetchTimeout(db.getQuoteSummaries(profile.company_id), null, 8000),
        withFetchTimeout(db.getProjects(profile.company_id), [], 8000),
        withFetchTimeout(db.getWorkOrders(profile.company_id), [], 8000),
        withFetchTimeout(db.getSuppliers(profile.company_id), [], 8000),
        withFetchTimeout(db.getMaterialOrders(profile.company_id), [], 8000),
      ]);

      // Convert DB contacts to app contacts. Drop any contact deleted in the
      // last minute — this fetch may have started before that delete
      // committed, and dispatching it below would silently resurrect a row
      // the user just removed (see recentlyDeleted.ts).
      // If the contacts read failed or timed out, keep the contacts already on screen (or the saved copy)
      // rather than replacing them with an empty list while everything else loads.
      const keptContacts: Contact[] = stateRef.current.contacts?.length
        ? stateRef.current.contacts
        : (((cached as any)?.contacts as Contact[] | undefined) ?? []);
      if (dbContacts === null) console.warn('[loadData] Contacts read failed or timed out; keeping the contacts already loaded.');
      const contacts = filterRecentlyDeleted('contact', dbContacts ? dbContacts.map(dbContactToAppContact) : keptContacts);

      // Attach communications to contacts
      const communicationsByContact = (dbCommunications || []).reduce((acc, comm) => {
        if (!acc[comm.contact_id]) {
          acc[comm.contact_id] = [];
        }
        acc[comm.contact_id].push(comm);
        return acc;
      }, {} as Record<string, any[]>);

      const enrichedContacts = contacts.map((contact) => {
        const comms = communicationsByContact[contact.id] || [];

        // Derive inspection state from the appointments for this contact
        const contactInspections = (dbAppointments || []).filter(
          (a) => a.contact_id === contact.id && a.type === 'inspection'
        );
        const hasScheduledInspection = contactInspections.some(
          (a) => a.status === 'scheduled' || a.status === 'confirmed'
        );
        const hasCompletedInspection = contactInspections.some(
          (a) => a.status === 'completed'
        );
        // Pick the most relevant inspection (completed first, then earliest scheduled)
        const scheduledInspection = contactInspections.find(
          (a) => a.status === 'scheduled' || a.status === 'confirmed'
        );
        const completedInspection = contactInspections.find(
          (a) => a.status === 'completed'
        );

        return {
          ...contact,
          communications: comms.map((comm) => dbCommunicationToAppCommunication(comm, 'Team Member')),
          inspectionScheduled: hasScheduledInspection || hasCompletedInspection,
          inspectionDate: scheduledInspection?.date || completedInspection?.date || undefined,
          inspectionCompleted: hasCompletedInspection,
          inspectionCompletedDate: completedInspection?.date || undefined,
          inspectionNotes: (completedInspection?.notes || scheduledInspection?.notes) || undefined,
        };
      });

      // Convert DB appointments to app appointments
      // null = that read failed or timed out: keep what is already on screen (or the saved copy)
      // instead of showing nothing, e.g. Signed Quotes $0 or no appointments until a later refresh.
      const keep = <K extends 'appointments' | 'invoices' | 'quotes'>(key: K) =>
        ((stateRef.current as any)[key]?.length ? (stateRef.current as any)[key] : ((cached as any)?.[key] ?? [])) as CRMState[K];
      const appointments = dbAppointments ? dbAppointments.map(apt => dbAppointmentToAppAppointment(apt, enrichedContacts)) : keep('appointments');

      // Convert DB invoices to app invoices
      const invoices = dbInvoices ? dbInvoices.map(inv => dbInvoiceToAppInvoice(inv, enrichedContacts)) : keep('invoices');

      // Convert DB boards to app boards (with columns)
      // Each getKanbanBoardWithColumns call is individually capped at 6 s so a slow
      // Supabase cold-start on a board column query can't stall the whole loadData.
      const boards: KanbanBoard[] = dbBoards.length > 0
        ? await Promise.all(dbBoards.map(async (board) => {
            const result = await withFetchTimeout(
              db.getKanbanBoardWithColumns(board.id),
              null,
              6000
            );
            return {
              id: board.id,
              name: board.name,
              type: board.type as any,
              visibleTo: board.visible_to as any[],
              createdBy: board.created_by || '',
              isDefault: board.is_default,
              columns: result?.columns.map(col => ({
                id: col.id,
                title: col.title,
                status: col.status as any,
                color: col.color,
                order: col.sort_order,
              })) || [],
            };
          }))
        : defaultBoards;

      // Convert DB lead sources to app lead sources
      const leadSources: LeadSource[] = dbLeadSources.length > 0
        ? dbLeadSources.map(ls => ({
            id: ls.id,
            name: ls.name,
            isActive: true,
            isCustom: ls.is_custom,
            createdBy: ls.created_by,
          }))
        : defaultLeadSources;

      // Convert DB automations to app automations
      const automations: Automation[] = dbAutomations.map(auto => ({
        id: auto.id,
        name: auto.name,
        trigger: auto.trigger_event,
        action: auto.action_type,
        isActive: auto.is_active,
        createdBy: auto.created_by || '',
        messageBody: (auto as any).message_body || undefined,
        triggerDelayHours: (auto as any).trigger_delay_hours || undefined,
      }));

      // Convert DB team members to app team members
      // A failed or slow team read used to come back as [] and wipe the team: the Team
      // page said "0 team members" and every Assign To list was empty. Keep the team
      // already on screen (or the saved copy); with nothing at all, the signed-in user
      // is still a member of their own company.
      const keptTeamMembers: TeamMember[] = stateRef.current.teamMembers?.length
        ? stateRef.current.teamMembers
        : (((cached as any)?.teamMembers as TeamMember[] | undefined) ?? []);
      if (!dbTeamMembers?.length) console.warn('[loadData] Team members read failed, timed out or came back empty; keeping the team already loaded.');
      const teamRows = dbTeamMembers?.length
        ? dbTeamMembers
        : keptTeamMembers.length ? [] : [profile as any];
      const mappedTeamMembers: TeamMember[] = teamRows.map(tm => ({
        id: tm.id,
        name: `${tm.first_name || ''} ${tm.last_name || ''}`.trim() || tm.email,
        email: tm.email,
        role: (tm.role || 'sales') as any,
        avatar: tm.avatar_url || buildFallbackAvatar(tm.first_name, tm.last_name, tm.email),
        phone: tm.phone || '',
        department: tm.department || 'General',
        isActive: tm.is_active ?? true,
        commission_rate: tm.commission_rate,
        commission_rate_self_gen: tm.commission_rate_self_gen,
        commission_rate_company: tm.commission_rate_company,
        commission_rate_custom: tm.commission_rate_custom,
        member_type: tm.member_type,
        subcontractor_company: tm.subcontractor_company,
      }));
      const teamMembers: TeamMember[] = mappedTeamMembers.length ? mappedTeamMembers : keptTeamMembers;
      // What each rep has brought in, from their own customers. A signed contingency is a sale.
      for (const member of teamMembers) {
        const mine = contacts.filter((c) => c.assignedTo === member.id);
        const won = mine.filter((c) => c.status === 'contingency' || (SOLD_STATUSES as readonly string[]).includes(c.status));
        member.performance = {
          leadsGenerated: mine.length,
          dealsClosed: won.length,
          revenue: won.reduce((sum, c) => sum + (c.projectValue || 0), 0),
        };
      }

      const quotes = dbQuotes ? dbQuotes.map(toQuoteSummary) : keep('quotes');

      const projects = (dbProjects || []).map((p: any) => ({
        id: p.id,
        projectNumber: p.project_number,
        name: p.name,
        contactId: p.contact_id,
        contactName: (() => { const _c = enrichedContacts.find(c => c.id === p.contact_id); return _c ? `${_c.firstName} ${_c.lastName}`.trim() : ''; })(),
        estimateId: p.estimate_id,
        description: p.description,
        status: p.status,
        priority: p.priority,
        startDate: p.start_date,
        endDate: p.end_date,
        completedDate: p.completed_date,
        estimatedBudget: Number(p.estimated_budget || 0),
        actualCost: Number(p.actual_cost || 0),
        materialCostGoal: Number(p.material_cost_goal || 0),
        subcontractorCostGoal: Number(p.subcontractor_cost_goal || 0),
        salesRepPayGoal: Number(p.labor_cost_goal || 0),
        otherExpensesGoal: Number(p.other_cost_goal || 0),
        actualMaterialCost: Number(p.material_cost || 0),
        actualSubcontractorCost: Number(p.subcontractor_cost || 0),
        actualSalesRepPay: Number(p.labor_cost || 0),
        actualOtherExpenses: Number(p.other_cost || 0),
        address: p.address,
        city: p.city,
        state: p.state,
        zip: p.zip,
        projectManagerId: p.project_manager_id,
        projectManagerName: '',
        notes: p.notes,
        tags: p.tags || [],
        createdBy: p.created_by,
        createdAt: p.created_at,
        updatedAt: p.updated_at,
      }));

      const workOrders = (dbWorkOrders || []).map((wo: any) => ({
        id: wo.id,
        workOrderNumber: wo.work_order_number,
        projectId: wo.project_id,
        projectName: projects.find((p: any) => p.id === wo.project_id)?.name || '',
        contactId: wo.contact_id,
        contactName: (() => { const _c = enrichedContacts.find(c => c.id === wo.contact_id); return _c ? `${_c.firstName} ${_c.lastName}`.trim() : ''; })(),
        title: wo.title,
        description: wo.description,
        status: wo.status,
        priority: wo.priority,
        scheduledDate: wo.scheduled_date,
        startedAt: wo.started_at,
        completedAt: wo.completed_at,
        assignedTo: wo.assigned_to || [],
        assignedToNames: [],
        estimatedHours: wo.estimated_hours ? Number(wo.estimated_hours) : undefined,
        actualHours: wo.actual_hours ? Number(wo.actual_hours) : undefined,
        laborCost: Number(wo.labor_cost || 0),
        materialCost: Number(wo.material_cost || 0),
        totalCost: Number(wo.total_cost || 0),
        address: wo.address,
        city: wo.city,
        state: wo.state,
        zip: wo.zip,
        notes: wo.notes,
        attachments: wo.attachments || [],
        checklistItems: wo.checklist_items || [],
        createdBy: wo.created_by,
        createdAt: wo.created_at,
        updatedAt: wo.updated_at,
      }));

      const suppliers = (dbSuppliers || []).map((s: any) => ({
        id: s.id,
        name: s.name,
        contactName: s.contact_name,
        email: s.email,
        phone: s.phone,
        address: s.address,
        city: s.city,
        state: s.state,
        zip: s.zip,
        website: s.website,
        accountNumber: s.account_number,
        paymentTerms: s.payment_terms,
        notes: s.notes,
        isActive: s.is_active,
        createdAt: s.created_at,
        updatedAt: s.updated_at,
      }));

      const materialOrders = (dbMaterialOrders || []).map((mo: any) => ({
        id: mo.id,
        orderNumber: mo.order_number || '',
        supplierId: mo.supplier_id,
        supplierName: suppliers.find((s: any) => s.id === mo.supplier_id)?.name || '',
        contactId: mo.contact_id,
        projectId: mo.project_id || mo.job_id,
        jobId: mo.job_id || mo.project_id,
        status: mo.status,
        orderDate: mo.order_date,
        expectedDeliveryDate: mo.expected_delivery_date,
        actualDeliveryDate: mo.actual_delivery_date,
        subtotal: Number(mo.subtotal || mo.total_cost || 0),
        tax: Number(mo.tax || 0),
        shipping: Number(mo.shipping || 0),
        total: Number(mo.total || mo.total_cost || 0),
        items: mo.items || [],
        attachments: mo.attachments || [],
        notes: mo.notes,
        createdBy: mo.created_by,
        createdAt: mo.created_at,
        updatedAt: mo.updated_at,
      }));

      const freshPayload = {
        contacts: enrichedContacts,
        appointments,
        invoices,
        boards,
        leadSources,
        automations,
        teamMembers,
        suppliers,
        materialOrders,
        quotes,
        projects,
        workOrders,
        documentTemplates: [],
        companyGoals: [],
        companyId: profile.company_id,
      };

      // Guard: if we already served from cache and got back zero entities, it
      // means all Supabase queries timed-out. Don't overwrite good cached data
      // with empty results, and don't corrupt the cache for the next refresh.
      // Kept contacts (from a failed read) are not fresh data, so they don't count here.
      const totalEntities = (dbContacts ? freshPayload.contacts.length : 0) + freshPayload.appointments.length +
        freshPayload.invoices.length + freshPayload.teamMembers.length +
        freshPayload.quotes.length + freshPayload.workOrders.length;
      // Never let a refresh (foreground OR background/silent) replace real data
      // with an all-empty result — that is the "everything goes blank until I
      // refresh" bug. Blank only when we genuinely have nothing to preserve.
      const cur = stateRef.current;
      const alreadyHaveData =
        (cur.contacts?.length || 0) + (cur.teamMembers?.length || 0) +
        (cur.quotes?.length || 0) + (cur.appointments?.length || 0) +
        (cur.invoices?.length || 0) + (cur.workOrders?.length || 0) +
        (cur.suppliers?.length || 0) + (cur.projects?.length || 0) > 0;
      if (totalEntities === 0 && (loadedFromCache || alreadyHaveData)) {
        console.warn('[loadData] Fresh fetch returned empty — keeping existing data to avoid data loss.');
        return;
      }
      // A newer load started while this one was running: let that one decide what is shown.
      if (loadSeq !== loadSeqRef.current) return;

      dispatch({ type: 'INITIALIZE_DATA', payload: freshPayload });

      // Persist to localStorage so next refresh shows data instantly
      writeDataCache(profile.company_id, freshPayload);

    } catch (error) {
      console.error('Error loading CRM data:', error);
      // NEVER show empty state if we have cached data — always preserve user's data
      if (!loadedFromCache) {
        // Last resort: try one more time to read from cache
        const emergencyCache = readDataCache(profile.company_id);
        if (emergencyCache) {
          console.warn('[loadData] Using emergency cache fallback after error');
          dispatch({ type: 'INITIALIZE_DATA', payload: emergencyCache as any });
          if (!silent) {
            toast.error('Connection error - showing saved data', {
              description: 'Check your internet connection. Your data is safe.',
              duration: 8000,
            });
          }
        } else {
          // Truly no data anywhere - show empty state but warn user
          dispatch({
            type: 'INITIALIZE_DATA',
            payload: {
              contacts: [],
              appointments: [],
              invoices: [],
              boards: defaultBoards,
              leadSources: defaultLeadSources,
              automations: [],
              teamMembers: [],
              suppliers: [],
              materialOrders: [],
              quotes: [],
              projects: [],
              workOrders: [],
              documentTemplates: [],
              companyGoals: [],
            },
          });
          if (!silent) {
            toast.error('Unable to load data', {
              description: 'Check your connection and try refreshing the page.',
              duration: 10000,
            });
          }
        }
      } else {
        // We already showed cached data - just log the error silently
        console.warn('[loadData] Fresh fetch failed but cached data already displayed');
        if (!silent) {
          toast.warning('Connection issues detected', {
            description: 'Using cached data. Will retry automatically.',
            duration: 4000,
          });
        }
      }
    }
  }, [profile?.company_id, authLoading]);

  const requestSoftReload = useCallback(() => {
    if (isReloadingRef.current) {
      queuedReloadRef.current = true;
      return;
    }

    isReloadingRef.current = true;
    void loadData({ silent: true }).finally(() => {
      isReloadingRef.current = false;
      if (queuedReloadRef.current) {
        queuedReloadRef.current = false;
        window.setTimeout(() => {
          requestSoftReload();
        }, 150);
      }
    });
  }, [loadData]);

  // Set up real-time subscriptions (skipped on static GH Pages to avoid noisy websocket failures)
  useEffect(() => {
    const realtimeDisabled =
      typeof window !== 'undefined' &&
      (window.location.hostname.endsWith('github.io') || import.meta.env.VITE_DISABLE_REALTIME === 'true');

    if (realtimeDisabled) return;
    if (!profile?.company_id) return;

    const channel = db.subscribeToAll(profile.company_id, {
      onContactChange: (payload) => {
        if (payload.eventType === 'INSERT') {
          const newContact = dbContactToAppContact(payload.new);
          dispatch({ type: 'ADD_CONTACT', payload: newContact });
          dispatch({
            type: 'ADD_NOTIFICATION',
            payload: {
              id: `notif-${Date.now()}`,
              type: 'info',
              title: 'New Contact Added',
              message: `${newContact.firstName} ${newContact.lastName} was added by a team member.`,
              timestamp: new Date().toISOString(),
              read: false,
              relatedType: 'contact',
              relatedId: newContact.id,
            },
          });
        } else if (payload.eventType === 'UPDATE') {
          const updatedContact = dbContactToAppContact(payload.new);
          dispatch({ type: 'UPDATE_CONTACT', payload: updatedContact });
        } else if (payload.eventType === 'DELETE') {
          dispatch({ type: 'DELETE_CONTACT', payload: payload.old.id });
        }
      },
      onAppointmentChange: (payload) => {
        if (payload.eventType === 'DELETE') {
          dispatch({ type: 'DELETE_APPOINTMENT', payload: payload.old.id });
        } else {
          const contacts = stateRef.current.contacts;
          const apt = dbAppointmentToAppAppointment(payload.new, contacts);
          dispatch({ type: payload.eventType === 'INSERT' ? 'ADD_APPOINTMENT' : 'UPDATE_APPOINTMENT', payload: apt });
        }
      },
      onInvoiceChange: (payload) => {
        if (payload.eventType === 'DELETE') {
          dispatch({ type: 'DELETE_INVOICE', payload: payload.old.id });
        } else {
          const contacts = stateRef.current.contacts;
          const inv = dbInvoiceToAppInvoice(payload.new, contacts);
          dispatch({ type: payload.eventType === 'INSERT' ? 'ADD_INVOICE' : 'UPDATE_INVOICE', payload: inv });
        }
      },
      onCommunicationChange: () => {
        // Communications are embedded in contact objects — a targeted soft reload
        // is still needed here, but it's rate-limited by isReloadingRef/queuedReloadRef.
        requestSoftReload();
      },
      onLeadSourceChange: () => {
        requestSoftReload();
      },
      onBoardChange: () => {
        // Board changes involve column structures — soft reload is still needed.
        requestSoftReload();
      },
      onTeamMemberChange: (payload) => {
        if (payload.eventType === 'DELETE') {
          requestSoftReload(); // rare; reload to clean up references
        } else {
          const tm = payload.new;
          const teamMember: TeamMember = {
            id: tm.id,
            name: `${tm.first_name || ''} ${tm.last_name || ''}`.trim() || tm.email,
            email: tm.email,
            role: (tm.role || 'sales') as any,
            avatar: tm.avatar_url || buildFallbackAvatar(tm.first_name, tm.last_name, tm.email),
            phone: tm.phone || '',
            department: tm.department || 'General',
            isActive: tm.is_active,
            commission_rate: tm.commission_rate,
            commission_rate_self_gen: tm.commission_rate_self_gen,
            commission_rate_company: tm.commission_rate_company,
            commission_rate_custom: tm.commission_rate_custom,
            member_type: tm.member_type,
          };
          dispatch({ type: payload.eventType === 'INSERT' ? 'ADD_TEAM_MEMBER' : 'UPDATE_TEAM_MEMBER', payload: teamMember });
        }
      },
      // Projects — patch in-place so ProjectsView and Dashboard stay in sync
      onProjectChange: (payload) => {
        if (payload.eventType === 'DELETE') {
          dispatch({ type: 'DELETE_PROJECT', payload: payload.old.id });
        } else {
          const proj = dbProjectToAppProject(payload.new, stateRef.current.contacts);
          dispatch({ type: payload.eventType === 'INSERT' ? 'ADD_PROJECT' : 'UPDATE_PROJECT', payload: proj });
        }
      },
      // Work orders — patch in-place so WorkOrdersView stays current across devices
      onWorkOrderChange: (payload) => {
        if (payload.eventType === 'DELETE') {
          dispatch({ type: 'DELETE_WORK_ORDER', payload: payload.old.id });
        } else {
          const wo = dbWorkOrderToAppWorkOrder(payload.new, stateRef.current.contacts, stateRef.current.projects);
          dispatch({ type: payload.eventType === 'INSERT' ? 'ADD_WORK_ORDER' : 'UPDATE_WORK_ORDER', payload: wo });
        }
      },
      onStatusChange: (status, error) => {
        if ((status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') && !realtimeFailedRef.current) {
          realtimeFailedRef.current = true;
          setConnectionUnstable(true);
          console.warn('Realtime unavailable; continuing with periodic reload fallback.', { status, error });
          // Show user-facing notification
          toast.warning('Connection unstable', {
            description: 'Using offline mode with automatic sync every 20 seconds.',
            duration: 6000,
          });
          // Remove the channel entirely to stop Supabase from retrying the WebSocket connection.
          if (realtimeChannelRef.current) {
            db.unsubscribe(realtimeChannelRef.current);
            realtimeChannelRef.current = null;
          }
        } else if (status === 'SUBSCRIBED') {
          realtimeFailedRef.current = false;
          if (connectionUnstable) {
            setConnectionUnstable(false);
            toast.success('Connection restored', {
              description: 'Real-time updates are working again.',
              duration: 3000,
            });
          }
        }
      },
    });

    realtimeChannelRef.current = channel;

    return () => {
      if (realtimeChannelRef.current) {
        db.unsubscribe(realtimeChannelRef.current);
        realtimeChannelRef.current = null;
      }
    };
  }, [profile?.company_id, loadData, requestSoftReload]);

  // The top bar's refresh button reloads everything in the background.
  // Saving a scope or estimate makes the customer's project in the database; show it without a reload.
  useEffect(() => {
    const companyId = profile?.company_id;
    if (!companyId) return;
    const reload = async () => {
      const rows = await db.getProjects(companyId);
      if (rows.length)
        dispatch({ type: 'SET_PROJECTS', payload: rows.map((p) => dbProjectToAppProject(p, stateRef.current.contacts)) });
    };
    window.addEventListener(ESTIMATE_SAVED, reload);
    return () => window.removeEventListener(ESTIMATE_SAVED, reload);
  }, [profile?.company_id]);

  useEffect(() => {
    const refresh = () => { loadData({ silent: true }); };
    window.addEventListener('crm-force-refresh', refresh);
    return () => window.removeEventListener('crm-force-refresh', refresh);
  }, [loadData]);

  // Polling fallback when realtime websocket is unavailable.
  useEffect(() => {
    if (!profile?.company_id) return;

    const poller = window.setInterval(() => {
      if (realtimeFailedRef.current) {
        requestSoftReload();
      }
    }, 20000); // 20s — matches the "auto-sync every 20 seconds" message in ConnectionStatusBanner

    return () => window.clearInterval(poller);
  }, [profile?.company_id, requestSoftReload]);

// Load data whenever company_id becomes available (fires on mount AND when profile arrives late)
useEffect(() => {
  if (authLoading || !profile?.company_id) return;
  loadData();
  // eslint-disable-next-line react-hooks/exhaustive-deps
}, [profile?.company_id, authLoading]);

  // Track idle time and reload data when the tab regains focus.
  // Two complementary events cover all platforms:
  //   • visibilitychange — fires when switching browser tabs (desktop + mobile)
  //   • window focus     — fires when the browser window regains focus from another app
  //                        (e.g. switching back from Messages on iOS, or from another desktop app)
  // Both use the same lastHiddenAtRef so a rapid tab-switch + app-switch doesn't double-fire.
  // Only reload after the tab/app has been hidden for >5 min to avoid interrupting active editing.
  // After >30 min dormant, re-validate the auth session before refreshing.
  useEffect(() => {
    if (!profile?.company_id) return;

    const maybeSoftReload = () => {
      const idleMs = lastHiddenAtRef.current ? Date.now() - lastHiddenAtRef.current : 0;
      // Skip reload for brief switches — anything under 5 minutes is noise
      if (idleMs < 5 * 60 * 1000) return;
      // Reset the timer so a second consecutive focus event within the window doesn't re-fire
      lastHiddenAtRef.current = Date.now();

      if (idleMs > 30 * 60 * 1000) {
        // Dormant >30 min — re-validate session first, then reload
        supabase.auth.getSession().then(({ data: { session } }) => {
          if (session) requestSoftReload();
          // No session → onAuthStateChange listener handles sign-out automatically
        });
      } else {
        // Dormant 5–30 min — refresh data but skip session re-check
        requestSoftReload();
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        lastHiddenAtRef.current = Date.now();
      } else if (document.visibilityState === 'visible') {
        maybeSoftReload();
      }
    };

    // window focus fires when the OS brings the browser window to the front
    // (covers switching back from a native app on mobile and alt-tab on desktop)
    const handleWindowFocus = () => {
      // Only act if the document is visible — avoids double-fire with visibilitychange
      if (document.visibilityState === 'visible') {
        maybeSoftReload();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleWindowFocus);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleWindowFocus);
    };
  }, [profile?.company_id, requestSoftReload]);

  // Keep the Supabase auth token alive during long page sessions.
  // Supabase auto-refreshes tokens, but this ensures we catch silent expiry.
  useEffect(() => {
    const interval = window.setInterval(async () => {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session && profile?.company_id) {
        await supabase.auth.signOut();
      }
    }, 10 * 60 * 1000); // every 10 minutes
    return () => window.clearInterval(interval);
  }, [profile?.company_id]);

  // Fail-safe: avoid getting stuck on the loading screen if initial data calls stall.
  // This effect resets whenever authLoading toggles (mobile reconnects, token refreshes)
  // which can prevent it from ever firing on unstable connections.
  useEffect(() => {
    if (!state.isLoading || state.isInitialized) return;
    if (authLoading) return;

    const timer = window.setTimeout(() => {
      console.warn('Initial CRM data load timed out after 15 s; showing app shell with empty data.');
      dispatch({
        type: 'INITIALIZE_DATA',
        payload: {
          contacts: [],
          appointments: [],
          invoices: [],
          boards: defaultBoards,
          leadSources: defaultLeadSources,
          automations: [],
          teamMembers: [],
          suppliers: [],
          materialOrders: [],
          quotes: [],
          projects: [],
          workOrders: [],
          documentTemplates: [],
          companyGoals: [],
        },
      });
    }, 15000);

    return () => window.clearTimeout(timer);
  }, [state.isLoading, state.isInitialized, authLoading]);

  // Absolute hard deadline — fires exactly once, 20 s after CRMApp mounts.
  // This cannot be reset by auth events or network toggling, so the app can
  // never be stuck on the loading screen indefinitely (e.g. on mobile with an
  // unstable connection that keeps resetting the soft fail-safe above).
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (state.isInitialized) return; // Already loaded — nothing to do
      console.warn('[AppLayout] Absolute 20 s loading deadline reached — forcing app shell.');
      dispatch({
        type: 'INITIALIZE_DATA',
        payload: {
          contacts: [],
          appointments: [],
          invoices: [],
          boards: defaultBoards,
          leadSources: defaultLeadSources,
          automations: [],
          teamMembers: [],
          suppliers: [],
          materialOrders: [],
          quotes: [],
          projects: [],
          workOrders: [],
          documentTemplates: [],
          companyGoals: [],
        },
      });
    }, 20000);
    return () => window.clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // Empty deps — intentional. Runs once on mount, never resets.

  // Subscription check — sets read-only mode when trial has expired or subscription is inactive.
  useEffect(() => {
    if (!profile?.company_id) return;
    // Fresh from the database: a plan change must show on the next load, not after the
    // browser's 24-hour copy of the company runs out.
    db.getCompany(profile.company_id, { fresh: true }).then((company) => {
      if (!company) return;
      setBillingCompany(company);
      // With a card on file Stripe decides when the trial ends (it charges the
      // card and reports back), so a past date alone doesn't lock the app.
      const trialExpired =
        company.subscription_status === 'trialing' &&
        !company.stripe_subscription_id &&
        !!company.trial_ends_at &&
        new Date(company.trial_ends_at) < new Date();
      const readOnly =
        trialExpired ||
        company.subscription_status === 'canceled' ||
        company.subscription_status === 'past_due';
      setIsExpiredReadOnly(readOnly);
    });
  }, [profile?.company_id]);

  // Set company_id immediately when profile arrives so QuickAddModal / other
  // components that check state.companyId don't race with loadData.
  useEffect(() => {
    if (profile?.company_id) {
      dispatch({ type: 'SET_COMPANY_ID', payload: profile.company_id });
    }
  }, [profile?.company_id]);

  // Set current user from profile
  useEffect(() => {
    if (profile) {
      const currentUser: TeamMember = {
        id: profile.id,
        name: `${profile.first_name || ''} ${profile.last_name || ''}`.trim() || profile.email,
        email: profile.email,
        role: (profile.role || 'sales') as any,
        avatar: profile.avatar_url || buildFallbackAvatar(profile.first_name, profile.last_name, profile.email),
        phone: profile.phone || '',
        department: profile.department || 'General',
        isActive: profile.is_active !== false,
      };
      dispatch({ type: 'SET_CURRENT_USER', payload: currentUser });
    }
  }, [profile]);

  // Automatic stale lead detection system
  useEffect(() => {
    if (!profile?.company_id || !state.isInitialized) return;

    let staleLeadTimer: NodeJS.Timeout;
    let unassignedTimer: NodeJS.Timeout;

    // Run initial detection after app loads (delay to avoid blocking startup)
    const initialDelay = setTimeout(() => {
      console.log('[StaleLeads] Running initial stale lead detection...');
      
      // Run stale lead detection immediately
      runStaleLeadDetection(profile.company_id).catch(error => {
        console.warn('[StaleLeads] Initial stale lead detection failed:', error);
      });

      // Run unassigned contact detection
      detectAndNotifyUnassignedContacts(profile.company_id).catch(error => {
        console.warn('[UnassignedContacts] Initial unassigned contact detection failed:', error);
      });

      // Set up recurring intervals
      // Stale lead detection every 4 hours
      staleLeadTimer = setInterval(() => {
        console.log('[StaleLeads] Running scheduled stale lead detection...');
        runStaleLeadDetection(profile.company_id).catch(error => {
          console.warn('[StaleLeads] Scheduled stale lead detection failed:', error);
        });
      }, 4 * 60 * 60 * 1000); // 4 hours

      // Unassigned contact detection every 2 hours 
      unassignedTimer = setInterval(() => {
        console.log('[UnassignedContacts] Running scheduled unassigned contact detection...');
        detectAndNotifyUnassignedContacts(profile.company_id).catch(error => {
          console.warn('[UnassignedContacts] Scheduled unassigned contact detection failed:', error);
        });
      }, 2 * 60 * 60 * 1000); // 2 hours

    }, 10000); // 10 second delay after app initialization

    return () => {
      clearTimeout(initialDelay);
      if (staleLeadTimer) clearInterval(staleLeadTimer);
      if (unassignedTimer) clearInterval(unassignedTimer);
    };
  }, [profile?.company_id, state.isInitialized]);

  // Keep the loading screen visible while:
  // 1. CRM data is still being fetched (isLoading, not yet initialized), OR
  // 2. Auth finished but profile.company_id hasn't arrived yet (prevents blank-contacts flash).
  //    The 12s auth timeout in authContext is the outer safety net.
  // New companies save a card before using the web app. Not inside the
  // TrussCENTER app: purchases there go through the App Store.
  if (!HIDE_PURCHASES && billingCompany && needsCardForTrial(billingCompany)) {
    return <StartTrialGate company={billingCompany} onReady={setBillingCompany} />;
  }

  if ((state.isLoading && !state.isInitialized) || (!profile?.company_id && !state.isInitialized)) {
    return <LoadingScreen />;
  }

  const goToBilling = () => {
    dispatch({ type: 'SET_VIEW', payload: 'settings' });
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent('crm-open-settings-tab', { detail: { tab: 'billing' } }));
    }, 50);
  };

  return (
    <CRMContext.Provider value={{ state, dispatch }}>
      <SubscriptionProvider value={{ isExpiredReadOnly }}>
      <ResponsiveLayout>
        <div className="flex flex-col h-full">
          {/* Top bar only on desktop (the TrussCENTER app has its own) */}
          {!IN_APP && (
            <div className="hidden md:block">
              <TopBar />
            </div>
          )}

          {/* Expired subscription banner (non-dismissable) — read-only mode notice */}
          {/* Plan banners link to Stripe checkout, which Apple doesn't allow inside
              the TrussCENTER iPhone app (it has its own App Store paywall). */}
          {isExpiredReadOnly && !HIDE_PURCHASES && (
            <ExpiredBanner
              companyId={profile?.company_id ?? state.companyId ?? null}
              onGoToBilling={goToBilling}
            />
          )}
          {/* In TrussCTR's own iPhone app: say why editing is off, without a way to buy. */}
          {isExpiredReadOnly && IS_NATIVE_APP && !IN_APP && (
            <div className="px-4 py-2.5 bg-amber-50 border-b border-amber-200 text-sm text-amber-800">
              This account's plan isn't active, so it's view-only for now.
            </div>
          )}

          {/* Trial banner (shown when trial is active but ending soon) */}
          {!isExpiredReadOnly && !HIDE_PURCHASES && (
            <TrialBanner companyId={profile?.company_id ?? state.companyId ?? null} />
          )}
          
          {/* Main content area. On a phone the page never slides sideways; things that should
              (the boards, wide tables) scroll inside their own boxes. */}
          <main className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden sm:overflow-auto">
            <ViewRouter />
          </main>
        </div>
        
        {/* Modals — QuickAdd blocked in read-only mode */}
        {!isExpiredReadOnly && <QuickAddModal />}
      </ResponsiveLayout>
      </SubscriptionProvider>
    </CRMContext.Provider>
  );
}

// Auth Gate - shows login or CRM based on auth state
function AuthGate() {
  const { session, loading, isPasswordReset } = useAuth();

  if (loading) {
    return <LoadingScreen />;
  }

  if (!session) {
    return <AuthPage />;
  }

  if (isPasswordReset) {
    return <UpdatePassword />;
  }

  return <CRMApp />;
}

// Main App Layout with Auth Provider
export default function AppLayout() {
  return (
    <AuthProvider>
      <PermissionProvider>
        <AuthGate />
      </PermissionProvider>
    </AuthProvider>
  );
}
