import { useCallback, useEffect, useState } from 'react';
import type { Dispatch, FormEvent, SetStateAction } from 'react';
import {
  AlertCircle,
  BellRing,
  Bot,
  Brain,
  CheckCircle2,
  Clock,
  Copy,
  CreditCard,
  Eye,
  EyeOff,
  Gift,
  Headphones,
  KeyRound,
  Loader2,
  LogOut,
  MessageSquareText,
  Play,
  Power,
  QrCode,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  ShieldCheck,
  Smartphone,
  Sparkles,
  UserCheck,
  XCircle,
} from 'lucide-react';
import { api } from '../lib/api';
import { InvoicesTableCard } from '../components/InvoicesTableCard';
import type {
  BaileysSessionStatus,
  BaileysSessionSummary,
  BillingFeedbackCategory,
  BillingFeedbackSummaryResponse,
  BotDiagnosticsResponse,
  BotMessageTemplate,
  BotTriggerRule,
  CollectionSequenceResult,
  InvoiceItem,
  OperatorNotification,
} from '../types';

interface WhatsappPageProps {
  mode?: 'connection' | 'messages';
  tenantId: string;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

type ToggleableBooleanField =
  | 'active'
  | 'botEnabled'
  | 'botOption1Enabled'
  | 'botOption2Enabled'
  | 'botOption3Enabled'
  | 'botTrialFollowupEnabled'
  | 'botOption0Enabled'
  | 'botOption9Enabled'
  | 'botAiEnabled'
  | 'autoCollectionEnabled'
  | 'aiBillingMutationEnabled'
  | 'billingFeedbackEnabled';

function getBrazilNinthDigitVariants(
  rawPhone: string,
): { withNine: string; withoutNine: string } | null {
  const digits = rawPhone.replace(/\D/g, '');
  if (!digits) return null;
  const full =
    digits.startsWith('55') && (digits.length === 12 || digits.length === 13)
      ? digits
      : !digits.startsWith('55') && (digits.length === 10 || digits.length === 11)
        ? `55${digits}`
        : null;

  if (!full) return null;
  const ddd = full.slice(2, 4);
  const subscriber = full.slice(4);
  if (subscriber.length === 9 && subscriber.startsWith('9')) {
    return {
      withNine: `55${ddd}${subscriber}`,
      withoutNine: `55${ddd}${subscriber.slice(1)}`,
    };
  }
  if (subscriber.length === 8) {
    return {
      withNine: `55${ddd}9${subscriber}`,
      withoutNine: `55${ddd}${subscriber}`,
    };
  }
  return null;
}

interface FeatureSwitchProps {
  checked: boolean;
  label: string;
  busy?: boolean;
  tone?: 'blue' | 'emerald' | 'indigo';
  onChange: () => void;
}

function FeatureSwitch({
  checked,
  label,
  busy = false,
  tone = 'emerald',
  onChange,
}: FeatureSwitchProps) {
  const activeBg =
    tone === 'indigo'
      ? 'bg-indigo-700'
      : tone === 'blue'
        ? 'bg-blue-700'
        : 'bg-emerald-600';

  return (
    <div className="flex items-center gap-2.5 shrink-0">
      <span
        className={`text-xs font-semibold tabular-nums ${
          checked ? 'text-slate-900' : 'text-slate-500'
        }`}
      >
        {checked ? 'Ligado' : 'Desligado'}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={busy}
        onClick={onChange}
        className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors disabled:opacity-50 ${
          checked ? activeBg : 'bg-slate-300'
        }`}
      >
        <span
          className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${
            checked ? 'translate-x-5' : 'translate-x-0'
          }`}
        />
      </button>
    </div>
  );
}

export function WhatsappPage({ mode = 'connection', tenantId, onNotify }: WhatsappPageProps) {
  const [baileysSession, setBaileysSession] = useState<BaileysSessionStatus>({
    tenantId,
    status: 'DISCONNECTED',
    qrCodeDataUrl: null,
    pairingCode: null,
    phoneNumber: null,
    pushName: null,
    lastError: null,
    updatedAt: new Date().toISOString(),
  });
  const [connectMethod, setConnectMethod] = useState<'qr' | 'pairing'>('qr');
  const [pairingPhone, setPairingPhone] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  const [testPhone, setTestPhone] = useState('');
  const [testMessage, setTestMessage] = useState(
    'Teste PainelSync: conexão WhatsApp via Baileys ativa!',
  );
  const [sendingTest, setSendingTest] = useState(false);

  const [instanceName, setInstanceName] = useState('atendimento-principal');
  const [active, setActive] = useState(false);
  const [botEnabled, setBotEnabled] = useState(true);
  const [autoCollectionEnabled, setAutoCollectionEnabled] = useState(true);
  const [botOption1Enabled, setBotOption1Enabled] = useState(true);
  const [botOption2Enabled, setBotOption2Enabled] = useState(true);
  const [botOption3Enabled, setBotOption3Enabled] = useState(true);
  const [botTrialFollowupEnabled, setBotTrialFollowupEnabled] = useState(true);
  const [botOption0Enabled, setBotOption0Enabled] = useState(true);
  const [botOption9Enabled, setBotOption9Enabled] = useState(true);
  const [botAiEnabled, setBotAiEnabled] = useState(false);
  const [aiBillingMutationEnabled, setAiBillingMutationEnabled] = useState(false);
  const [billingFeedbackEnabled, setBillingFeedbackEnabled] = useState(true);

  const [togglingField, setTogglingField] = useState<ToggleableBooleanField | null>(null);

  const [botTriggerRule, setBotTriggerRule] = useState<BotTriggerRule>(
    'AFTER_COLLECTION_OR_EXACT_MATCH',
  );
  const [botExactMatchKeywords, setBotExactMatchKeywords] = useState(
    'menu, oi, olá, ola, bom dia, boa tarde, boa noite, start, ajuda, help, inicio, início, voltar, teste, teste grátis',
  );
  const [billingMessageTemplate, setBillingMessageTemplate] = useState('');
  const [defaultBillingMessageTemplate, setDefaultBillingMessageTemplate] = useState('');
  const [renewalReceiptTemplate, setRenewalReceiptTemplate] = useState('');
  const [invoiceCanceledTemplate, setInvoiceCanceledTemplate] = useState('');
  const [reminderDaysBefore, setReminderDaysBefore] = useState(3);
  const [antiBanLevel, setAntiBanLevel] = useState<'MODERATE' | 'REINFORCED' | 'MAX_SECURITY'>(
    'REINFORCED',
  );

  const [botWelcomeMessage, setBotWelcomeMessage] = useState<BotMessageTemplate>({
    text: '',
    mediaType: 'text',
    mediaUrl: '',
  });
  const [botOption1Renew, setBotOption1Renew] = useState<BotMessageTemplate>({
    text: '',
    mediaType: 'text',
    mediaUrl: '',
  });
  const [botOption2Data, setBotOption2Data] = useState<BotMessageTemplate>({
    text: '',
    mediaType: 'text',
    mediaUrl: '',
  });
  const [botOption3Trial, setBotOption3Trial] = useState<BotMessageTemplate>({
    text: '',
    mediaType: 'text',
    mediaUrl: '',
  });
  const [botOption3TrialBlocked, setBotOption3TrialBlocked] = useState<BotMessageTemplate>({
    text: '',
    mediaType: 'text',
    mediaUrl: '',
  });
  const [botTrialActionName, setBotTrialActionName] = useState('create_test');
  const [botTrialPackageId, setBotTrialPackageId] = useState('');
  const [botTrialBlockDays, setBotTrialBlockDays] = useState(30);
  const [botOption0Handoff, setBotOption0Handoff] = useState<BotMessageTemplate>({
    text: '',
    mediaType: 'text',
    mediaUrl: '',
  });
  const [humanAgentWhatsapp, setHumanAgentWhatsapp] = useState('');
  const [humanAgentTemplate, setHumanAgentTemplate] = useState<BotMessageTemplate>({
    text: '',
    mediaType: 'text',
    mediaUrl: '',
  });
  const [botOption9Close, setBotOption9Close] = useState<BotMessageTemplate>({
    text: '',
    mediaType: 'text',
    mediaUrl: '',
  });
  const [botFallback, setBotFallback] = useState<BotMessageTemplate>({
    text: '',
    mediaType: 'text',
    mediaUrl: '',
  });
  const [botAiPrimarySessionTenantId, setBotAiPrimarySessionTenantId] = useState('CURRENT');
  const [botAiPrimaryPhoneNumber, setBotAiPrimaryPhoneNumber] = useState('');
  const [botAiAdminNumbers, setBotAiAdminNumbers] = useState('');
  const [botAiDailyLimit, setBotAiDailyLimit] = useState(30);
  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [showGeminiKey, setShowGeminiKey] = useState(false);
  const [testingAi, setTestingAi] = useState(false);
  const [aiTestResult, setAiTestResult] = useState<{
    success: boolean;
    model: string;
    latencyMs?: number;
    reply?: string;
    error?: string;
  } | null>(null);
  const [botOption5DeniedMessage, setBotOption5DeniedMessage] = useState<BotMessageTemplate>({
    text: '',
    mediaType: 'text',
    mediaUrl: '',
  });
  const [botAiWelcomeMessage, setBotAiWelcomeMessage] = useState<BotMessageTemplate>({
    text: '',
    mediaType: 'text',
    mediaUrl: '',
  });
  const [botAiSystemContext, setBotAiSystemContext] = useState('');
  const [defaultAiSystemContext, setDefaultAiSystemContext] = useState('');
  const [baileysSessions, setBaileysSessions] = useState<BaileysSessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [botDiagnostics, setBotDiagnostics] = useState<BotDiagnosticsResponse | null>(null);
  const [loadingDiagnostics, setLoadingDiagnostics] = useState(false);
  const [unpausingPhone, setUnpausingPhone] = useState<string | null>(null);

  const [invoices, setInvoices] = useState<InvoiceItem[]>([]);
  const [invoiceStatusFilter, setInvoiceStatusFilter] = useState<string>('ALL');
  const [invoicePage, setInvoicePage] = useState(1);
  const [invoiceTotalPages, setInvoiceTotalPages] = useState(1);
  const [invoiceTotal, setInvoiceTotal] = useState(0);
  const [loadingInvoices, setLoadingInvoices] = useState(false);
  const [runningCron, setRunningCron] = useState(false);
  const [lastRunSummary, setLastRunSummary] = useState<CollectionSequenceResult | null>(null);

  const [supportAlerts, setSupportAlerts] = useState<OperatorNotification[]>([]);
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  const [feedbackSummary, setFeedbackSummary] = useState<BillingFeedbackSummaryResponse | null>(
    null,
  );
  const [feedbackCategoryFilter, setFeedbackCategoryFilter] = useState<
    'ALL' | BillingFeedbackCategory
  >('ALL');
  const [loadingFeedbacks, setLoadingFeedbacks] = useState(false);
  const [generatingInsights, setGeneratingInsights] = useState(false);
  const [aiInsights, setAiInsights] = useState<{
    summary: string;
    suggestions: string[];
    generatedByAi: boolean;
  } | null>(null);
  const [reactivatingCustomerId, setReactivatingCustomerId] = useState<string | null>(null);

  const loadDiagnostics = useCallback(async () => {
    setLoadingDiagnostics(true);
    try {
      const res = await api.getBotDiagnostics();
      setBotDiagnostics(res);
    } catch {
      // ignore transient polling failure
    } finally {
      setLoadingDiagnostics(false);
    }
  }, []);

  const loadInvoices = useCallback(
    async (statusFilter: string, pageNum = 1) => {
      setLoadingInvoices(true);
      try {
        const res = await api.getInvoices(statusFilter, { page: pageNum, limit: 50 });
        setInvoices(res.items);
        setInvoiceTotalPages(res.totalPages ?? 1);
        setInvoiceTotal(res.total ?? res.items.length);
      } catch (err) {
        onNotify('error', err instanceof Error ? err.message : 'Erro ao carregar faturas.');
      } finally {
        setLoadingInvoices(false);
      }
    },
    [onNotify],
  );

  const renderBotEditor = (
    title: string,
    desc: string,
    tpl: BotMessageTemplate,
    setTpl: Dispatch<SetStateAction<BotMessageTemplate>>,
  ) => (
    <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="font-semibold text-xs text-slate-900">{title}</h4>
          <p className="text-[11px] text-slate-500">{desc}</p>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-[11px] font-medium text-slate-600">Mídia:</label>
          <select
            value={tpl.mediaType}
            onChange={(e) =>
              setTpl({
                ...tpl,
                mediaType: e.target.value as 'text' | 'image' | 'audio',
              })
            }
            className="px-2 py-1 text-xs font-medium bg-white border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
          >
            <option value="text">Texto Simples</option>
            <option value="image">Texto + Imagem</option>
            <option value="audio">Áudio PTT (Voz)</option>
          </select>
        </div>
      </div>
      <div>
        <textarea
          rows={3}
          value={tpl.text}
          onChange={(e) => setTpl({ ...tpl, text: e.target.value })}
          className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
        />
      </div>
      {tpl.mediaType !== 'text' && (
        <div>
          <label className="block text-[11px] font-medium text-slate-600 mb-1">
            URL da Mídia (
            {tpl.mediaType === 'image' ? 'Imagem JPG/PNG/WEBP' : 'Áudio MP3/OGG/M4A/PTT'}):
          </label>
          <input
            type="url"
            value={tpl.mediaUrl || ''}
            onChange={(e) => setTpl({ ...tpl, mediaUrl: e.target.value })}
            placeholder={
              tpl.mediaType === 'image'
                ? 'https://exemplo.com/banner.jpg'
                : 'https://exemplo.com/audio-voz.ogg'
            }
            className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
          />
        </div>
      )}
    </div>
  );

  const loadAlerts = useCallback(async () => {
    try {
      const res = await api.getSupportAlerts();
      setSupportAlerts(res.items);
    } catch {
      // ignore
    }
  }, []);

  const loadBillingFeedbacks = useCallback(async () => {
    setLoadingFeedbacks(true);
    try {
      const res = await api.getBillingFeedbacks();
      setFeedbackSummary(res);
    } catch {
      // ignore
    } finally {
      setLoadingFeedbacks(false);
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    Promise.all([
      api.getWhatsappConfig(),
      api.getBaileysStatus(),
      api.getBaileysSessions().catch(() => ({ sessions: [] as BaileysSessionSummary[] })),
      api.getInvoices('ALL', { page: 1, limit: 50 }),
      api.getSupportAlerts(),
      api.getBillingFeedbacks().catch(() => null),
      api.getBotDiagnostics().catch(() => null),
    ])
      .then(([cfgRes, baileysRes, sessionsRes, invRes, alertRes, fbRes, diagRes]) => {
        if (!mounted) return;
        const c = cfgRes.config;
        setInstanceName(c.instanceName || 'atendimento-principal');
        setActive(c.active);
        setBotEnabled(c.botEnabled !== false);
        setAutoCollectionEnabled(c.autoCollectionEnabled !== false);
        setBotOption1Enabled(c.botOption1Enabled !== false);
        setBotOption2Enabled(c.botOption2Enabled !== false);
        setBotOption3Enabled(c.botOption3Enabled !== false);
        setBotTrialFollowupEnabled(c.botTrialFollowupEnabled !== false);
        setBotOption0Enabled(c.botOption0Enabled !== false);
        setBotOption9Enabled(c.botOption9Enabled !== false);
        setBotAiEnabled(Boolean(c.botAiEnabled));
        setAiBillingMutationEnabled(Boolean(c.aiBillingMutationEnabled));
        setBillingFeedbackEnabled(c.billingFeedbackEnabled !== false);

        setBotTriggerRule(c.botTriggerRule || 'AFTER_COLLECTION_OR_EXACT_MATCH');
        if (typeof c.botExactMatchKeywords === 'string') {
          setBotExactMatchKeywords(c.botExactMatchKeywords);
        }
        setBillingMessageTemplate(c.billingMessageTemplate);
        setDefaultBillingMessageTemplate(c.defaultBillingMessageTemplate || '');
        setRenewalReceiptTemplate(c.renewalReceiptTemplate || '');
        setInvoiceCanceledTemplate(c.invoiceCanceledTemplate || '');
        setReminderDaysBefore(c.reminderDaysBefore);
        setAntiBanLevel(c.antiBanLevel || 'REINFORCED');
        if (c.botWelcomeMessage) {
          setBotWelcomeMessage({
            ...c.botWelcomeMessage,
            text: c.botWelcomeMessage.text.replace(/\n*5\s*✨[^\n]*/gi, '').trim(),
          });
        }
        if (c.botOption1Renew) setBotOption1Renew(c.botOption1Renew);
        if (c.botOption2Data) setBotOption2Data(c.botOption2Data);
        if (c.botOption3Trial) setBotOption3Trial(c.botOption3Trial);
        if (c.botOption3TrialBlocked) setBotOption3TrialBlocked(c.botOption3TrialBlocked);
        if (typeof c.botTrialActionName === 'string' && c.botTrialActionName.trim()) {
          setBotTrialActionName(c.botTrialActionName);
        }
        if (typeof c.botTrialPackageId === 'string') {
          setBotTrialPackageId(c.botTrialPackageId);
        }
        if (typeof c.botTrialBlockDays === 'number' && c.botTrialBlockDays >= 1) {
          setBotTrialBlockDays(c.botTrialBlockDays);
        }
        if (c.botOption0Handoff) setBotOption0Handoff(c.botOption0Handoff);
        setHumanAgentWhatsapp(c.humanAgentWhatsapp || '');
        if (c.humanAgentTemplate) setHumanAgentTemplate(c.humanAgentTemplate);
        if (c.botOption9Close) setBotOption9Close(c.botOption9Close);
        if (c.botFallback) setBotFallback(c.botFallback);
        setBotAiPrimarySessionTenantId(c.botAiPrimarySessionTenantId || 'CURRENT');
        setBotAiPrimaryPhoneNumber(c.botAiPrimaryPhoneNumber || '');
        setBotAiAdminNumbers(c.botAiAdminNumbers || '');
        setBotAiDailyLimit(c.botAiDailyLimit ?? 30);
        setGeminiApiKey(c.geminiApiKeyMasked || (c.hasGeminiApiKey ? '••••••••' : ''));
        if (c.botOption5DeniedMessage) setBotOption5DeniedMessage(c.botOption5DeniedMessage);
        if (c.botAiWelcomeMessage) setBotAiWelcomeMessage(c.botAiWelcomeMessage);
        setBotAiSystemContext(c.botAiSystemContext || c.defaultAiSystemContext || '');
        setDefaultAiSystemContext(c.defaultAiSystemContext || c.botAiSystemContext || '');
        setBaileysSessions(sessionsRes.sessions || []);
        setBaileysSession(baileysRes.session);
        if (baileysRes.session.status === 'CONNECTED') {
          setActive(true);
        }
        setInvoices(invRes.items);
        setInvoiceTotalPages(invRes.totalPages ?? 1);
        setInvoiceTotal(invRes.total ?? invRes.items.length);
        setSupportAlerts(alertRes.items);
        if (fbRes) setFeedbackSummary(fbRes);
        if (diagRes) setBotDiagnostics(diagRes);
      })
      .catch((err) => {
        if (mounted) {
          onNotify('error', err instanceof Error ? err.message : 'Erro ao carregar WhatsApp.');
        }
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, [onNotify]);

  useEffect(() => {
    if (baileysSession.status !== 'CONNECTING' && baileysSession.status !== 'QR_READY') {
      return;
    }

    const pollOnce = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      api
        .getBaileysStatus()
        .then((res) => {
          setBaileysSession(res.session);
          if (res.session.status === 'CONNECTED') {
            setActive(true);
            onNotify(
              'success',
              `WhatsApp conectado com sucesso${res.session.phoneNumber ? ` (+${res.session.phoneNumber})` : ''}!`,
            );
            void loadDiagnostics();
          }
        })
        .catch(() => undefined);
    };

    const timer = window.setInterval(pollOnce, 3000);
    const onVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        pollOnce();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [baileysSession.status, loadDiagnostics, onNotify]);

  const getBooleanFlagValue = (field: ToggleableBooleanField): boolean => {
    switch (field) {
      case 'active':
        return active;
      case 'botEnabled':
        return botEnabled;
      case 'botOption1Enabled':
        return botOption1Enabled;
      case 'botOption2Enabled':
        return botOption2Enabled;
      case 'botOption3Enabled':
        return botOption3Enabled;
      case 'botTrialFollowupEnabled':
        return botTrialFollowupEnabled;
      case 'botOption0Enabled':
        return botOption0Enabled;
      case 'botOption9Enabled':
        return botOption9Enabled;
      case 'botAiEnabled':
        return botAiEnabled;
      case 'autoCollectionEnabled':
        return autoCollectionEnabled;
      case 'aiBillingMutationEnabled':
        return aiBillingMutationEnabled;
      case 'billingFeedbackEnabled':
        return billingFeedbackEnabled;
    }
  };

  const setBooleanFlagValue = (field: ToggleableBooleanField, value: boolean) => {
    switch (field) {
      case 'active':
        setActive(value);
        break;
      case 'botEnabled':
        setBotEnabled(value);
        break;
      case 'botOption1Enabled':
        setBotOption1Enabled(value);
        break;
      case 'botOption2Enabled':
        setBotOption2Enabled(value);
        break;
      case 'botOption3Enabled':
        setBotOption3Enabled(value);
        break;
      case 'botTrialFollowupEnabled':
        setBotTrialFollowupEnabled(value);
        break;
      case 'botOption0Enabled':
        setBotOption0Enabled(value);
        break;
      case 'botOption9Enabled':
        setBotOption9Enabled(value);
        break;
      case 'botAiEnabled':
        setBotAiEnabled(value);
        break;
      case 'autoCollectionEnabled':
        setAutoCollectionEnabled(value);
        break;
      case 'aiBillingMutationEnabled':
        setAiBillingMutationEnabled(value);
        break;
      case 'billingFeedbackEnabled':
        setBillingFeedbackEnabled(value);
        break;
    }
  };

  const handleToggleFeature = async (field: ToggleableBooleanField, label: string) => {
    const prev = getBooleanFlagValue(field);
    const next = !prev;
    setBooleanFlagValue(field, next);
    setTogglingField(field);
    try {
      await api.updateWhatsappConfig({ [field]: next });
      onNotify('success', `${label}: ${next ? 'Ligado' : 'Desligado'}.`);
      void loadDiagnostics();
    } catch (err) {
      setBooleanFlagValue(field, prev);
      onNotify(
        'error',
        err instanceof Error ? err.message : `Erro ao alterar estado de "${label}".`,
      );
    } finally {
      setTogglingField(null);
    }
  };

  const handleUnpauseSessions = async (whatsappNormalized?: string) => {
    setUnpausingPhone(whatsappNormalized || '__ALL__');
    try {
      const res = await api.unpauseBotSessions(whatsappNormalized);
      await Promise.all([loadDiagnostics(), loadAlerts()]);
      onNotify(
        'success',
        res.clearedCount > 0
          ? `${res.clearedCount} sessão(ões) despausada(s). O bot voltará a responder imediatamente.`
          : 'Nenhuma sessão pausada encontrada para limpar.',
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao despausar sessões.');
    } finally {
      setUnpausingPhone(null);
    }
  };

  const handleSwitchRecommendedRule = async () => {
    setBotTriggerRule('AFTER_COLLECTION_OR_EXACT_MATCH');
    try {
      await api.updateWhatsappConfig({ botTriggerRule: 'AFTER_COLLECTION_OR_EXACT_MATCH' });
      onNotify('success', 'Regra alterada para "Após cobrança + Combinação exata".');
      void loadDiagnostics();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao atualizar regra.');
    }
  };

  const handleConnectQr = async (forceNew = true) => {
    setConnecting(true);
    try {
      const res = await api.connectBaileys({ forceNew });
      setBaileysSession(res.session);
      if (res.session.status === 'CONNECTED') {
        setActive(true);
        onNotify('success', 'Sessão WhatsApp já está conectada.');
        void loadDiagnostics();
      } else {
        onNotify('success', 'Gerando QR Code do WhatsApp... Aguarde alguns segundos.');
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Falha ao iniciar conexão Baileys.');
    } finally {
      setConnecting(false);
    }
  };

  const requestPairingForNumber = async (rawNumber: string) => {
    const digits = rawNumber.replace(/\D/g, '');
    if (digits.length < 10) {
      onNotify('error', 'Digite o número com DDI e DDD (ex: 5571999999999).');
      return;
    }
    setPairingPhone(digits);
    setConnecting(true);
    try {
      const res = await api.connectBaileys({ pairingPhone: digits, forceNew: true });
      setBaileysSession(res.session);
      onNotify('success', `Solicitando código para ${digits}... Aguarde ~3 segundos.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao gerar código de pareamento.');
    } finally {
      setConnecting(false);
    }
  };

  const handleConnectPairingCode = async (e: FormEvent) => {
    e.preventDefault();
    await requestPairingForNumber(pairingPhone);
  };

  const handleDisconnect = async () => {
    setDisconnecting(true);
    try {
      const res = await api.disconnectBaileys();
      setBaileysSession(res.session);
      setActive(false);
      onNotify('success', 'WhatsApp desconectado e sessão encerrada.');
      void loadDiagnostics();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Falha ao desconectar WhatsApp.');
    } finally {
      setDisconnecting(false);
    }
  };

  const handleTestSend = async (e: FormEvent) => {
    e.preventDefault();
    setSendingTest(true);
    try {
      const res = await api.testBaileysSend({ phone: testPhone, text: testMessage });
      if (res.delivered) {
        onNotify('success', 'Mensagem de teste enviada via Baileys!');
      } else {
        onNotify('error', res.reason || 'Não foi possível enviar a mensagem de teste.');
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao enviar teste.');
    } finally {
      setSendingTest(false);
    }
  };

  const saveWhatsappSettings = async () => {
    setSaving(true);
    try {
      const cleanWelcomeMessage = {
        ...botWelcomeMessage,
        text: botWelcomeMessage.text.replace(/\n*5\s*✨[^\n]*/gi, '').trim(),
      };
      const res = await api.updateWhatsappConfig({
        instanceName,
        active,
        botEnabled,
        autoCollectionEnabled,
        botTriggerRule,
        botExactMatchKeywords,
        billingMessageTemplate,
        renewalReceiptTemplate,
        invoiceCanceledTemplate,
        reminderDaysBefore,
        antiBanLevel,
        botWelcomeMessage: cleanWelcomeMessage,
        botOption1Enabled,
        botOption1Renew,
        botOption2Enabled,
        botOption2Data,
        botOption3Enabled,
        botTrialFollowupEnabled,
        botOption3Trial,
        botOption3TrialBlocked,
        botTrialActionName: botTrialActionName.trim() || 'create_test',
        botTrialPackageId: botTrialPackageId.trim(),
        botTrialBlockDays: Math.max(1, Number(botTrialBlockDays) || 30),
        botOption0Enabled,
        botOption0Handoff,
        humanAgentWhatsapp: humanAgentWhatsapp.replace(/\D/g, ''),
        humanAgentTemplate,
        botOption9Enabled,
        botOption9Close,
        botFallback,
        botAiEnabled,
        aiBillingMutationEnabled,
        billingFeedbackEnabled,
        botAiPrimarySessionTenantId: botAiPrimarySessionTenantId || 'CURRENT',
        botAiPrimaryPhoneNumber: botAiPrimaryPhoneNumber.replace(/\D/g, ''),
        botAiAdminNumbers: botAiAdminNumbers.trim(),
        botAiDailyLimit: Math.max(1, Number(botAiDailyLimit) || 30),
        geminiApiKey: geminiApiKey.trim(),
        botOption5DeniedMessage,
        botAiWelcomeMessage,
        botAiSystemContext,
      });
      if (res.config.baileys) {
        setBaileysSession(res.config.baileys);
      }
      if (res.config.defaultBillingMessageTemplate) {
        setDefaultBillingMessageTemplate(res.config.defaultBillingMessageTemplate);
      }
      if (res.config.botAiSystemContext) {
        setBotAiSystemContext(res.config.botAiSystemContext);
      }
      setGeminiApiKey(res.config.geminiApiKeyMasked || (res.config.hasGeminiApiKey ? '••••••••' : ''));
      onNotify('success', 'Configurações e templates de WhatsApp (Baileys) salvos.');
      void loadDiagnostics();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Falha ao salvar configuração.');
    } finally {
      setSaving(false);
    }
  };

  const handleTestAiConnection = async () => {
    setTestingAi(true);
    setAiTestResult(null);
    try {
      const trimmed = geminiApiKey.trim();
      const keyParam = trimmed && trimmed !== '••••••••' ? trimmed : undefined;
      const result = await api.testAiConnection(keyParam);
      setAiTestResult(result);
      onNotify('success', `IA Operacional (${result.model}) em ${result.latencyMs ?? 0}ms!`);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Falha ao testar conexão com o Gemini.';
      setAiTestResult({
        success: false,
        model: 'gemini-3.1-flash-lite',
        error: message,
      });
      onNotify('error', message);
    } finally {
      setTestingAi(false);
    }
  };

  const handleRunCollectionSequence = async () => {
    setRunningCron(true);
    try {
      const result = await api.runCollectionSequence();
      setLastRunSummary(result);
      setInvoicePage(1);
      await Promise.all([loadInvoices(invoiceStatusFilter, 1), loadBillingFeedbacks()]);
      onNotify(
        'success',
        `Régua executada (${result.dispatchDateKey}): ${result.sentCount} fatura(s) gerada(s), ${result.skippedDuplicate} já enviada(s) hoje${result.skippedOptOut ? `, ${result.skippedOptOut} opt-out ignorado(s)` : ''}.`,
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao executar régua de cobrança.');
    } finally {
      setRunningCron(false);
    }
  };

  const handleGenerateFeedbackInsights = async () => {
    setGeneratingInsights(true);
    try {
      const res = await api.generateBillingFeedbackInsights();
      setAiInsights(res);
      onNotify('success', 'Resumo e sugestões gerados com sucesso.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao gerar resumo de feedbacks.');
    } finally {
      setGeneratingInsights(false);
    }
  };

  const handleReactivateOptOut = async (customerId: string, customerName: string) => {
    setReactivatingCustomerId(customerId);
    try {
      await api.setCustomerBillingOptOut(customerId, false);
      await loadBillingFeedbacks();
      onNotify('success', `Avisos da régua reativados para ${customerName}.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao reativar avisos do cliente.');
    } finally {
      setReactivatingCustomerId(null);
    }
  };

  const handleResolveAlert = async (alertId: string) => {
    setResolvingId(alertId);
    try {
      await api.resolveSupportAlert(alertId, true);
      await Promise.all([loadAlerts(), loadDiagnostics()]);
      onNotify('success', 'Chamado atendido e bot reativado para este cliente.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao resolver chamado.');
    } finally {
      setResolvingId(null);
    }
  };

  const handleFilterChange = (nextFilter: string) => {
    setInvoiceStatusFilter(nextFilter);
    setInvoicePage(1);
    void loadInvoices(nextFilter, 1);
  };

  const handleInvoicePageChange = (nextPage: number) => {
    setInvoicePage(nextPage);
    void loadInvoices(invoiceStatusFilter, nextPage);
  };

  const handleCopy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify('success', label);
    } catch {
      onNotify('error', 'Não foi possível copiar.');
    }
  };

  if (loading) {
    return <div className="h-80 bg-white border border-slate-200 rounded-xl animate-pulse" />;
  }

  const openAlerts = supportAlerts.filter((a) => a.status === 'OPEN');
  const isConnected = baileysSession.status === 'CONNECTED';
  const pausedSessions = botDiagnostics?.pausedSessions || [];
  const diagnosticLogs = botDiagnostics?.diagnostics || [];

  const statusIndicator = (() => {
    switch (baileysSession.status) {
      case 'CONNECTED':
        return (
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 whitespace-nowrap">
            <CheckCircle2 className="w-4 h-4" />
            Conectado{baileysSession.phoneNumber ? ` (+${baileysSession.phoneNumber})` : ''}
          </span>
        );
      case 'QR_READY':
        return (
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-700 whitespace-nowrap">
            <QrCode className="w-4 h-4" />
            Aguardando leitura do QR Code
          </span>
        );
      case 'CONNECTING':
        return (
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-700 whitespace-nowrap">
            <Loader2 className="w-4 h-4 animate-spin" />
            Conectando ao WhatsApp...
          </span>
        );
      case 'ERROR':
        return (
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-700 whitespace-nowrap">
            <AlertCircle className="w-4 h-4" />
            Erro na Conexão
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 whitespace-nowrap">
            <XCircle className="w-4 h-4" />
            Desconectado
          </span>
        );
    }
  })();

  const saveBar = (
    <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-slate-200 rounded-xl px-5 py-3.5">
      <p className="text-xs text-slate-600">
        Os interruptores <strong className="text-slate-900">Ligado / Desligado</strong> salvam
        automaticamente ao clicar. Para salvar textos, templates e parâmetros numéricos editados,
        clique em salvar.
      </p>
      <button
        type="button"
        disabled={saving}
        onClick={() => void saveWhatsappSettings()}
        className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors disabled:opacity-50 shrink-0"
      >
        <Save className="w-4 h-4" />
        {saving ? 'Salvando...' : 'Salvar Textos e Configurações'}
      </button>
    </div>
  );

  return (
    <div className="space-y-6 max-w-5xl">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900">
            {mode === 'messages'
              ? 'Mensagens, Régua Automática & Chatbot'
              : 'Conectar WhatsApp · Baileys Nativo'}
          </h2>
          <p className="text-sm text-slate-600">
            Cada função do WhatsApp e do Chatbot possui seu próprio cartão com interruptor
            independente de Liga/Desliga, evitando conflitos e redundâncias.
          </p>
        </div>
        <div className="pt-1">{statusIndicator}</div>
      </div>

      {/* Card 1: Conexão Direta WhatsApp (Canal Baileys) & Diagnóstico ao Vivo */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-lg bg-emerald-50 border border-emerald-200 flex items-center justify-center shrink-0">
              <Smartphone className="w-5 h-5 text-emerald-700" />
            </div>
            <div>
              <h3 className="font-display text-base font-bold text-slate-900">
                Canal de Envio WhatsApp (Baileys Nativo)
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Conecta seu número diretamente via QR Code ou Código de Pareamento e controla a
                liberação de envios no canal.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-4">
            <FeatureSwitch
              checked={active}
              label="Ativar ou Desativar Canal de Envios WhatsApp"
              busy={togglingField === 'active'}
              onChange={() => void handleToggleFeature('active', 'Canal WhatsApp (Baileys)')}
            />
          </div>
        </div>

        {baileysSession.lastError && (
          <div className="px-4 py-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-800 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{baileysSession.lastError}</span>
          </div>
        )}

        {isConnected ? (
          <div className="space-y-4">
            <div className="p-4 rounded-lg bg-emerald-50/70 border border-emerald-200 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-0.5">
                <p className="text-sm font-semibold text-emerald-950">
                  Sessão WhatsApp conectada ao servidor
                </p>
                <p className="text-xs text-emerald-800 font-mono">
                  Número: +{baileysSession.phoneNumber || 'Desconhecido'}
                  {baileysSession.pushName ? ` · Nome: ${baileysSession.pushName}` : ''}
                </p>
              </div>
              <button
                type="button"
                disabled={disconnecting}
                onClick={() => void handleDisconnect()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-lg transition-colors disabled:opacity-50"
              >
                <LogOut className="w-3.5 h-3.5" />
                {disconnecting ? 'Desconectando...' : 'Desconectar WhatsApp'}
              </button>
            </div>

            <form
              onSubmit={handleTestSend}
              className="p-4 rounded-lg bg-slate-50 border border-slate-200 space-y-3"
            >
              <p className="text-xs font-semibold text-slate-800">Testar Envio de Mensagem</p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <input
                  type="text"
                  required
                  value={testPhone}
                  onChange={(e) => setTestPhone(e.target.value)}
                  placeholder="5511999998888"
                  className="px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-white focus:outline-none focus:border-blue-600"
                />
                <input
                  type="text"
                  required
                  value={testMessage}
                  onChange={(e) => setTestMessage(e.target.value)}
                  placeholder="Mensagem de teste..."
                  className="sm:col-span-2 px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white focus:outline-none focus:border-blue-600"
                />
              </div>
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={sendingTest}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors disabled:opacity-50"
                >
                  <Send className="w-3.5 h-3.5" />
                  {sendingTest ? 'Enviando...' : 'Enviar Mensagem de Teste'}
                </button>
              </div>
            </form>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2 border-b border-slate-200 pb-3">
              <button
                type="button"
                onClick={() => setConnectMethod('qr')}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg border transition-colors ${
                  connectMethod === 'qr'
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                <QrCode className="w-3.5 h-3.5" />
                Conectar via QR Code
              </button>
              <button
                type="button"
                onClick={() => setConnectMethod('pairing')}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg border transition-colors ${
                  connectMethod === 'pairing'
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                <KeyRound className="w-3.5 h-3.5" />
                Conectar por Número (Mesmo Celular)
              </button>
            </div>

            {connectMethod === 'qr' ? (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-center">
                <div className="space-y-3">
                  <ol className="text-xs text-slate-700 space-y-1.5 list-decimal pl-4">
                    <li>
                      Clique em <strong>Gerar QR Code</strong> ao lado.
                    </li>
                    <li>Abra o WhatsApp no seu celular.</li>
                    <li>
                      Toque em <strong>Aparelhos conectados</strong> &gt;{' '}
                      <strong>Conectar aparelho</strong>.
                    </li>
                    <li>Aponte a câmera para o QR Code na tela.</li>
                  </ol>
                  <div className="flex flex-wrap gap-2 pt-1">
                    <button
                      type="button"
                      disabled={connecting}
                      onClick={() => void handleConnectQr(true)}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors disabled:opacity-50"
                    >
                      <QrCode className="w-4 h-4" />
                      {connecting
                        ? 'Iniciando...'
                        : baileysSession.qrCodeDataUrl
                          ? 'Atualizar QR Code'
                          : 'Gerar QR Code'}
                    </button>
                    {(baileysSession.status === 'CONNECTING' ||
                      baileysSession.status === 'QR_READY') && (
                      <button
                        type="button"
                        disabled={disconnecting}
                        onClick={() => void handleDisconnect()}
                        className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
                      >
                        Cancelar
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-center p-4 rounded-xl bg-slate-50 border border-slate-200 min-h-[240px]">
                  {baileysSession.qrCodeDataUrl ? (
                    <div className="text-center space-y-2">
                      <img
                        src={baileysSession.qrCodeDataUrl}
                        alt="QR Code de conexão WhatsApp Baileys"
                        className="w-56 h-56 mx-auto rounded-lg border border-slate-200 bg-white p-2"
                      />
                      <p className="text-[11px] text-slate-500">
                        Atualizando automaticamente a cada 3s...
                      </p>
                    </div>
                  ) : baileysSession.status === 'CONNECTING' ? (
                    <div className="text-center space-y-2 text-slate-500">
                      <Loader2 className="w-8 h-8 animate-spin mx-auto text-blue-600" />
                      <p className="text-xs">Gerando QR Code com servidores do WhatsApp...</p>
                    </div>
                  ) : (
                    <div className="text-center space-y-1.5 text-slate-400">
                      <QrCode className="w-10 h-10 mx-auto" />
                      <p className="text-xs">Clique em &ldquo;Gerar QR Code&rdquo; para parear</p>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <form onSubmit={handleConnectPairingCode} className="space-y-4">
                <p className="text-xs text-slate-600">
                  Informe seu WhatsApp com DDI e DDD (ex.:{' '}
                  <code className="font-mono">5571999999999</code>) e digite o código gerado em{' '}
                  <strong>Aparelhos conectados &gt; Conectar com número de telefone</strong>.
                </p>

                <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-1">
                  <p className="font-semibold">Atenção ao 9º dígito (Brasil):</p>
                  <p>
                    Se o WhatsApp exibir <em>&ldquo;Não foi possível conectar o dispositivo&rdquo;</em>
                    , teste <strong>com</strong> e <strong>sem o 9º dígito</strong>.
                  </p>
                </div>

                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="tel"
                    required
                    value={pairingPhone}
                    onChange={(e) => setPairingPhone(e.target.value)}
                    placeholder="5571999999999"
                    className="flex-1 px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                  />
                  <button
                    type="submit"
                    disabled={connecting}
                    className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors disabled:opacity-50 shrink-0"
                  >
                    <KeyRound className="w-4 h-4" />
                    {connecting ? 'Gerando...' : 'Gerar Código de Pareamento'}
                  </button>
                </div>

                {(() => {
                  const variants = getBrazilNinthDigitVariants(pairingPhone);
                  if (!variants) return null;
                  return (
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="text-slate-500">Testar formato rápido:</span>
                      <button
                        type="button"
                        disabled={connecting}
                        onClick={() => void requestPairingForNumber(variants.withNine)}
                        className="px-2.5 py-1.5 font-mono font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-md disabled:opacity-50"
                      >
                        Com 9º dígito ({variants.withNine})
                      </button>
                      <button
                        type="button"
                        disabled={connecting}
                        onClick={() => void requestPairingForNumber(variants.withoutNine)}
                        className="px-2.5 py-1.5 font-mono font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-md disabled:opacity-50"
                      >
                        Sem 9º dígito ({variants.withoutNine})
                      </button>
                    </div>
                  );
                })()}

                {(baileysSession.status === 'CONNECTING' || baileysSession.status === 'QR_READY') &&
                  !baileysSession.pairingCode && (
                    <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 flex items-center gap-3 text-xs text-slate-600">
                      <Loader2 className="w-4 h-4 animate-spin text-blue-600 shrink-0" />
                      <span>
                        Iniciando sessão limpa e aguardando 3 segundos para solicitar o código de
                        pareamento ao WhatsApp...
                      </span>
                    </div>
                  )}

                {baileysSession.pairingCode && (
                  <div className="p-4 rounded-xl bg-slate-900 text-white space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-4">
                      <div>
                        <p className="text-[11px] uppercase tracking-wider text-slate-400">
                          Código de Pareamento WhatsApp
                        </p>
                        <p className="font-mono text-2xl font-bold tracking-[0.25em] mt-1">
                          {baileysSession.pairingCode}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopy(baileysSession.pairingCode!, 'Código de pareamento copiado!')
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white/10 hover:bg-white/20 rounded-lg"
                      >
                        <Copy className="w-3.5 h-3.5" />
                        Copiar Código
                      </button>
                    </div>
                  </div>
                )}
              </form>
            )}
          </div>
        )}

        {/* Diagnóstico em Tempo Real & Sessões Pausadas */}
        <div className="pt-4 border-t border-slate-100 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h4 className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-slate-700" />
                Auditoria ao Vivo &amp; Sessões Pausadas
              </h4>
              <p className="text-[11px] text-slate-500">
                Exibe clientes com bot pausado (atendimento humano / encerrado) e o motivo exato das
                últimas mensagens recebidas.
              </p>
            </div>
            <div className="flex items-center gap-2">
              {pausedSessions.length > 0 && (
                <button
                  type="button"
                  disabled={unpausingPhone !== null}
                  onClick={() => void handleUnpauseSessions()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 rounded-lg disabled:opacity-50"
                >
                  <Power className="w-3.5 h-3.5" />
                  {unpausingPhone === '__ALL__'
                    ? 'Despausando...'
                    : `Despausar Todas (${pausedSessions.length})`}
                </button>
              )}
              <button
                type="button"
                disabled={loadingDiagnostics}
                onClick={() => void loadDiagnostics()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingDiagnostics ? 'animate-spin' : ''}`} />
                Atualizar Auditoria
              </button>
            </div>
          </div>

          {pausedSessions.length > 0 && (
            <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 space-y-2">
              <p className="text-xs font-semibold text-amber-900 tabular-nums">
                {pausedSessions.length} contato(s) com resposta automática pausada:
              </p>
              <div className="divide-y divide-amber-100 bg-white border border-amber-200 rounded-lg overflow-hidden">
                {pausedSessions.slice(0, 8).map((s) => (
                  <div
                    key={s.id}
                    className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <div>
                      <span className="font-semibold text-slate-900">{s.customerName}</span>{' '}
                      <span className="font-mono text-slate-500">({s.whatsappNormalized})</span>{' '}
                      <span className="text-amber-800">· {s.reason}</span>
                    </div>
                    <button
                      type="button"
                      disabled={unpausingPhone !== null}
                      onClick={() => void handleUnpauseSessions(s.whatsappNormalized)}
                      className="px-2.5 py-1 text-[11px] font-semibold text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded"
                    >
                      {unpausingPhone === s.whatsappNormalized ? 'Liberando...' : 'Despausar'}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {diagnosticLogs.length > 0 && (
            <div className="border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 text-[11px] font-semibold text-slate-700">
                Últimas mensagens recebidas no Baileys (motivo de resposta ou bloqueio)
              </div>
              <div className="divide-y divide-slate-100 max-h-48 overflow-y-auto">
                {diagnosticLogs.slice(0, 10).map((entry) => (
                  <div
                    key={entry.id}
                    className="px-3 py-2 text-[11px] flex flex-wrap items-center justify-between gap-2"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`font-bold ${
                            entry.outcome === 'REPLIED'
                              ? 'text-emerald-700'
                              : entry.outcome === 'ERROR'
                                ? 'text-red-700'
                                : 'text-amber-700'
                          }`}
                        >
                          {entry.outcome}
                        </span>
                        <span className="font-mono text-slate-600">{entry.resolvedPhone}</span>
                        {entry.textPreview && (
                          <span className="text-slate-700 truncate">
                            &ldquo;{entry.textPreview}&rdquo;
                          </span>
                        )}
                      </div>
                      <p className="text-slate-500">{entry.reason}</p>
                    </div>
                    <span className="font-mono text-slate-400 shrink-0 tabular-nums">
                      {new Date(entry.at).toLocaleTimeString('pt-BR')}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Card 2: Chatbot de Autoatendimento — Motor Geral & Regras de Disparo */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-center shrink-0">
              <Bot className="w-4 h-4 text-blue-700" />
            </div>
            <div>
              <h3 className="font-display text-base font-bold text-slate-900">
                Chatbot de Autoatendimento — Motor Geral &amp; Regras
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Interruptor mestre das respostas automáticas do menu, palavras-chave de entrada e
                cadência anti-banimento.
              </p>
            </div>
          </div>

          <FeatureSwitch
            checked={botEnabled}
            label="Ativar ou Desativar Chatbot de Autoatendimento"
            busy={togglingField === 'botEnabled'}
            tone="blue"
            onChange={() => void handleToggleFeature('botEnabled', 'Chatbot de Autoatendimento')}
          />
        </div>

        <div className={`space-y-4 ${botEnabled ? '' : 'opacity-60'}`}>
          {botTriggerRule === 'AFTER_COLLECTION_ONLY' && botExactMatchKeywords.trim().length > 0 && (
            <div className="p-3.5 rounded-lg bg-amber-50 border border-amber-200 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-950">
              <div>
                <p className="font-bold">
                  Atenção: Regra atual é &ldquo;Somente após cobrança&rdquo;
                </p>
                <p className="text-[11px] text-amber-800 mt-0.5">
                  Com esta opção marcada, mensagens com suas palavras-chave (
                  <code className="font-mono">{botExactMatchKeywords}</code>) são ignoradas se o
                  contato ainda não tiver recebido uma cobrança pendente hoje.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleSwitchRecommendedRule()}
                className="px-3 py-1.5 text-xs font-semibold text-white bg-amber-700 hover:bg-amber-800 rounded-lg shrink-0"
              >
                Ativar Combinação Exata (Recomendado)
              </button>
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Identificação da Sessão Baileys
            </label>
            <input
              type="text"
              required
              value={instanceName}
              onChange={(e) => setInstanceName(e.target.value)}
              placeholder="atendimento-principal"
              className="w-full sm:max-w-sm px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
            />
          </div>

          {/* Regras de Disparo */}
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
            <label className="block text-xs font-semibold text-slate-900">
              Regras de Disparo do Chatbot
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {[
                {
                  id: 'AFTER_COLLECTION_OR_EXACT_MATCH',
                  label: 'Após cobrança + Combinação exata [Recomendado]',
                  desc: 'Responde clientes após cobrança ou quem enviar suas palavras-chave / números do menu',
                },
                {
                  id: 'AFTER_COLLECTION_ONLY',
                  label: 'Somente após cobrança',
                  desc: 'Ignora contatos sem fatura pendente enviada (exceto Opção 5 se ativa)',
                },
                {
                  id: 'ALWAYS_ACTIVE',
                  label: 'Sempre ativo (Qualquer mensagem)',
                  desc: 'Responde qualquer mensagem recebida no privado com o menu ou fallback',
                },
              ].map((rule) => {
                const selected = botTriggerRule === rule.id;
                return (
                  <button
                    key={rule.id}
                    type="button"
                    onClick={() => setBotTriggerRule(rule.id as BotTriggerRule)}
                    className={`p-3 text-left rounded-lg border transition-all ${
                      selected
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-800 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    <p className="text-xs font-bold">{rule.label}</p>
                    <p
                      className={`text-[10px] mt-0.5 ${
                        selected ? 'text-slate-300' : 'text-slate-500'
                      }`}
                    >
                      {rule.desc}
                    </p>
                  </button>
                );
              })}
            </div>

            <div className="pt-1">
              <label
                htmlFor="bot-exact-match-keywords"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Palavras / Frases de Combinação Exata
              </label>
              <input
                id="bot-exact-match-keywords"
                type="text"
                value={botExactMatchKeywords}
                onChange={(e) => setBotExactMatchKeywords(e.target.value)}
                placeholder="Ex: oi, menu, teste, IPTV, suporte"
                className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
              />
              <p className="mt-1 text-[11px] text-slate-500">
                Separe múltiplos termos por vírgula. O robô compara ignorando maiúsculas, minúsculas
                e acentos.
              </p>
            </div>
          </div>

          {/* Blindagem Anti-Ban */}
          <div className="p-4 rounded-xl bg-blue-50/60 border border-blue-200 space-y-2">
            <label className="block text-xs font-semibold text-blue-900">
              Cadência &amp; Blindagem Anti-Banimento (Baileys)
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {[
                {
                  id: 'MODERATE',
                  label: 'Moderado',
                  desc: 'Respostas mais rápidas (foco em velocidade)',
                },
                {
                  id: 'REINFORCED',
                  label: 'Reforçado [Recomendado]',
                  desc: 'Simulação de leitura, digitação natural e fila FIFO',
                },
                {
                  id: 'MAX_SECURITY',
                  label: 'Máxima Segurança',
                  desc: 'Delays estendidos e respiro prolongado entre mensagens',
                },
              ].map((lvl) => {
                const selected = antiBanLevel === lvl.id;
                return (
                  <button
                    key={lvl.id}
                    type="button"
                    onClick={() =>
                      setAntiBanLevel(lvl.id as 'MODERATE' | 'REINFORCED' | 'MAX_SECURITY')
                    }
                    className={`p-3 text-left rounded-lg border transition-all ${
                      selected
                        ? 'bg-blue-700 text-white border-blue-700'
                        : 'bg-white text-slate-800 border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <p className="text-xs font-bold">{lvl.label}</p>
                    <p
                      className={`text-[10px] mt-0.5 ${
                        selected ? 'text-blue-100' : 'text-slate-500'
                      }`}
                    >
                      {lvl.desc}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Variáveis Rápidas */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-medium text-slate-500">
              Variáveis para copiar nos templates:
            </span>
            {[
              '{{nome}}',
              '{{usuario}}',
              '{{senha}}',
              '{{servidor}}',
              '{{plano}}',
              '{{valor}}',
              '{{vencimento}}',
              '{{pix_copia_cola}}',
              '{{link_pagamento}}',
              '{{dias}}',
            ].map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => void handleCopy(v, `Variável ${v} copiada!`)}
                className="px-2 py-0.5 text-[11px] font-mono text-blue-800 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md transition-colors"
              >
                {v}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {renderBotEditor(
              'Menu Principal / Boas-vindas',
              'Exibido quando o cliente envia oi/menu. Opções desligadas abaixo são ocultadas automaticamente deste menu.',
              botWelcomeMessage,
              setBotWelcomeMessage,
            )}
            {renderBotEditor(
              'Opção Inválida / Fallback',
              'Enviada quando o cliente digita algo fora das opções ativas após o menu ter sido exibido.',
              botFallback,
              setBotFallback,
            )}
          </div>
        </div>
      </section>

      {/* Card 3: Opção 1 — Renovar / PIX */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-emerald-50 border border-emerald-200 flex items-center justify-center shrink-0">
              <CreditCard className="w-4 h-4 text-emerald-700" />
            </div>
            <div>
              <h3 className="font-display text-sm font-bold text-slate-900">
                Opção 1 — Renovação &amp; Pagamento PIX
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Quando o cliente digita 1, gera cobrança PIX automática no gateway ativo e responde
                com o link + Copia e Cola.
              </p>
            </div>
          </div>

          <FeatureSwitch
            checked={botOption1Enabled}
            label="Ativar ou Desativar Opção 1 Renovação PIX"
            busy={togglingField === 'botOption1Enabled'}
            onChange={() =>
              void handleToggleFeature('botOption1Enabled', 'Opção 1 (Renovação PIX)')
            }
          />
        </div>

        <div className={botOption1Enabled ? '' : 'opacity-60'}>
          {renderBotEditor(
            'Template da Opção 1 — Renovar / PIX',
            'Variáveis suportadas: {{nome}}, {{plano}}, {{valor}}, {{link_pagamento}}, {{pix_copia_cola}}.',
            botOption1Renew,
            setBotOption1Renew,
          )}
        </div>
      </section>

      {/* Card 4: Opção 2 — Meus Dados de Acesso */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-slate-100 border border-slate-200 flex items-center justify-center shrink-0">
              <KeyRound className="w-4 h-4 text-slate-700" />
            </div>
            <div>
              <h3 className="font-display text-sm font-bold text-slate-900">
                Opção 2 — Meus Dados de Acesso
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Envia usuário, senha, servidor e vencimento do cliente (também utilizado pelo
                botão Reenviar Acesso).
              </p>
            </div>
          </div>

          <FeatureSwitch
            checked={botOption2Enabled}
            label="Ativar ou Desativar Opção 2 Meus Dados"
            busy={togglingField === 'botOption2Enabled'}
            tone="blue"
            onChange={() =>
              void handleToggleFeature('botOption2Enabled', 'Opção 2 (Meus Dados)')
            }
          />
        </div>

        <div className={botOption2Enabled ? '' : 'opacity-60'}>
          {renderBotEditor(
            'Template da Opção 2 — Meus Dados de Acesso',
            'Variáveis: {{nome}}, {{usuario}}, {{senha}}, {{servidor}}, {{plano}}, {{vencimento}}.',
            botOption2Data,
            setBotOption2Data,
          )}
        </div>
      </section>

      {/* Card 5: Opção 3 — Teste Grátis Automático + Follow-up Pós-Teste */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-amber-50 border border-amber-200 flex items-center justify-center shrink-0">
              <Gift className="w-4 h-4 text-amber-700" />
            </div>
            <div>
              <h3 className="font-display text-sm font-bold text-slate-900">
                Opção 3 — Teste Grátis Automático (manager-api)
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Cria acesso temporário automático no servidor online com trava anti-abuso por
                número.
              </p>
            </div>
          </div>

          <FeatureSwitch
            checked={botOption3Enabled}
            label="Ativar ou Desativar Opção 3 Teste Grátis"
            busy={togglingField === 'botOption3Enabled'}
            onChange={() =>
              void handleToggleFeature('botOption3Enabled', 'Opção 3 (Teste Grátis)')
            }
          />
        </div>

        <div className={`space-y-4 ${botOption3Enabled ? '' : 'opacity-60'}`}>
          <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-xs font-semibold text-slate-900">
                Follow-up automático pós-teste (após 3 horas)
              </p>
              <p className="text-[11px] text-slate-500">
                Envia mensagem perguntando como foi a experiência de teste com opção rápida de
                assinar (Opção 1).
              </p>
            </div>
            <FeatureSwitch
              checked={botTrialFollowupEnabled}
              label="Ativar ou Desativar Follow-up Pós-Teste 3h"
              busy={togglingField === 'botTrialFollowupEnabled'}
              tone="blue"
              onChange={() =>
                void handleToggleFeature('botTrialFollowupEnabled', 'Follow-up Pós-Teste (3h)')
              }
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-slate-700 mb-1">
                Parâmetro <code className="font-mono">action</code> de teste
              </label>
              <input
                type="text"
                value={botTrialActionName}
                onChange={(e) => setBotTrialActionName(e.target.value)}
                placeholder="create_test"
                className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-700 mb-1">
                ID do Pacote / Plano de Teste (opcional)
              </label>
              <input
                type="text"
                value={botTrialPackageId}
                onChange={(e) => setBotTrialPackageId(e.target.value)}
                placeholder="Ex: 1 (vazio se padrão)"
                className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-700 mb-1">
                Dias de bloqueio por número
              </label>
              <input
                type="number"
                min={1}
                max={365}
                value={botTrialBlockDays}
                onChange={(e) =>
                  setBotTrialBlockDays(Math.max(1, Number.parseInt(e.target.value, 10) || 30))
                }
                className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {renderBotEditor(
              'Entrega do Teste Grátis',
              'Enviada após gerar usuário e senha na manager-api.',
              botOption3Trial,
              setBotOption3Trial,
            )}
            {renderBotEditor(
              'Trava Anti-Abuso (Teste Já Utilizado)',
              `Enviada se o número já utilizou teste nos últimos ${botTrialBlockDays} dias.`,
              botOption3TrialBlocked,
              setBotOption3TrialBlocked,
            )}
          </div>
        </div>
      </section>

      {/* Card 6: Opção 0 — Atendente Humano */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-slate-100 border border-slate-200 flex items-center justify-center shrink-0">
              <Headphones className="w-4 h-4 text-slate-700" />
            </div>
            <div>
              <h3 className="font-display text-sm font-bold text-slate-900">
                Opção 0 — Falar com Atendente Humano (Redirecionamento)
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Abre chamado no painel, pausa o bot temporariamente para esse contato e envia o
                link do atendente.
              </p>
            </div>
          </div>

          <FeatureSwitch
            checked={botOption0Enabled}
            label="Ativar ou Desativar Opção 0 Atendente Humano"
            busy={togglingField === 'botOption0Enabled'}
            tone="blue"
            onChange={() =>
              void handleToggleFeature('botOption0Enabled', 'Opção 0 (Atendente Humano)')
            }
          />
        </div>

        {openAlerts.length > 0 && (
          <div className="p-3 rounded-lg bg-amber-50/70 border border-amber-200 space-y-2">
            <p className="text-xs font-semibold text-amber-800 flex items-center gap-1.5">
              <BellRing className="w-3.5 h-3.5" />
              Chamados Abertos (Opção 0):
            </p>
            <div className="divide-y divide-amber-100 border border-amber-200 rounded-lg bg-white overflow-hidden">
              {openAlerts.map((alert) => (
                <div
                  key={alert.id}
                  className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs"
                >
                  <div>
                    <p className="font-semibold text-slate-900">
                      {alert.customerName}{' '}
                      <span className="font-mono text-slate-500">({alert.whatsappNormalized})</span>
                    </p>
                    <p className="text-slate-600">{alert.message}</p>
                  </div>
                  <button
                    type="button"
                    disabled={resolvingId === alert.id}
                    onClick={() => void handleResolveAlert(alert.id)}
                    className="px-3 py-1.5 text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-800 rounded-md disabled:opacity-50"
                  >
                    {resolvingId === alert.id ? 'Retomando...' : 'Marcar como Atendido / Retomar Bot'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className={`space-y-3 ${botOption0Enabled ? '' : 'opacity-60'}`}>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-slate-700 mb-1">
                WhatsApp do Atendente Humano
              </label>
              <input
                type="text"
                value={humanAgentWhatsapp}
                onChange={(e) => setHumanAgentWhatsapp(e.target.value)}
                placeholder="5571999998888 (vazio usa suporte padrão)"
                className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>
            <div className="flex items-end gap-2">
              <div className="flex-1">
                <label className="block text-[11px] font-medium text-slate-700 mb-1">
                  Mídia da Opção 0
                </label>
                <select
                  value={humanAgentTemplate.mediaType}
                  onChange={(e) =>
                    setHumanAgentTemplate({
                      ...humanAgentTemplate,
                      mediaType: e.target.value as 'text' | 'image' | 'audio',
                    })
                  }
                  className="w-full px-3 py-2 text-xs font-medium bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                >
                  <option value="text">Texto Simples</option>
                  <option value="image">Texto + Imagem</option>
                  <option value="audio">Áudio PTT (Voz)</option>
                </select>
              </div>
            </div>
          </div>

          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
              <label className="block text-[11px] font-medium text-slate-700">
                Template da Mensagem da Opção 0
              </label>
              <div className="flex flex-wrap items-center gap-1">
                {['{{nome}}', '{{whatsapp_atendente}}', '{{link_atendente}}'].map((v) => (
                  <button
                    key={v}
                    type="button"
                    onClick={() => void handleCopy(v, `Variável ${v} copiada!`)}
                    className="px-1.5 py-0.5 text-[10px] font-mono text-blue-800 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded"
                  >
                    {v}
                  </button>
                ))}
              </div>
            </div>
            <textarea
              rows={4}
              value={humanAgentTemplate.text}
              onChange={(e) =>
                setHumanAgentTemplate({ ...humanAgentTemplate, text: e.target.value })
              }
              className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
            />
          </div>

          {humanAgentTemplate.mediaType !== 'text' && (
            <div>
              <label className="block text-[11px] font-medium text-slate-600 mb-1">
                URL da Mídia (Opção 0):
              </label>
              <input
                type="url"
                value={humanAgentTemplate.mediaUrl || ''}
                onChange={(e) =>
                  setHumanAgentTemplate({ ...humanAgentTemplate, mediaUrl: e.target.value })
                }
                placeholder="https://exemplo.com/suporte.jpg"
                className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>
          )}
        </div>
      </section>

      {/* Card 7: Opção 9 — Encerrar Atendimento */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-slate-100 border border-slate-200 flex items-center justify-center shrink-0">
              <LogOut className="w-4 h-4 text-slate-700" />
            </div>
            <div>
              <h3 className="font-display text-sm font-bold text-slate-900">
                Opção 9 — Encerrar Atendimento
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Envia despedida e fecha a sessão atual até o cliente chamar por palavra-chave ou
                receber nova cobrança.
              </p>
            </div>
          </div>

          <FeatureSwitch
            checked={botOption9Enabled}
            label="Ativar ou Desativar Opção 9 Encerrar"
            busy={togglingField === 'botOption9Enabled'}
            tone="blue"
            onChange={() =>
              void handleToggleFeature('botOption9Enabled', 'Opção 9 (Encerrar Atendimento)')
            }
          />
        </div>

        <div className={botOption9Enabled ? '' : 'opacity-60'}>
          {renderBotEditor(
            'Template da Opção 9 — Encerrar Atendimento',
            'Variável disponível: {{nome}}.',
            botOption9Close,
            setBotOption9Close,
          )}
        </div>
      </section>

      {/* Card 8: Opção 5 (5 ✨) — Assistente IA (Suporte Painel & Gateway) */}
      <section className="bg-white border border-indigo-200 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-indigo-50 border border-indigo-200 flex items-center justify-center shrink-0">
              <Sparkles className="w-4 h-4 text-indigo-700" />
            </div>
            <div>
              <h3 className="font-display text-sm font-bold text-indigo-950">
                Opção 5 (5 ✨) — Assistente IA de Suporte e Integração
              </h3>
              <p className="text-xs text-indigo-800 mt-0.5">
                Módulo opcional anexado ao menu principal para tirar dúvidas técnicas de painel e
                gateway com leitura de prints (Gemini Vision).
              </p>
            </div>
          </div>

          <FeatureSwitch
            checked={botAiEnabled}
            label="Ativar ou Desativar Opção 5 Assistente IA"
            busy={togglingField === 'botAiEnabled'}
            tone="indigo"
            onChange={() => void handleToggleFeature('botAiEnabled', 'Opção 5 (Assistente IA)')}
          />
        </div>

        <div className={`space-y-4 ${botAiEnabled ? '' : 'opacity-60'}`}>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-slate-700 mb-1">
                Sessão / Número Baileys Principal
              </label>
              <select
                value={botAiPrimarySessionTenantId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setBotAiPrimarySessionTenantId(nextId);
                  const matched = baileysSessions.find((s) => s.tenantId === nextId);
                  if (matched?.phoneNumber) {
                    setBotAiPrimaryPhoneNumber(matched.phoneNumber);
                  }
                }}
                className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-indigo-600"
              >
                <option value="CURRENT">
                  Sessão atual (
                  {baileysSession.phoneNumber ? `+${baileysSession.phoneNumber}` : instanceName})
                </option>
                {baileysSessions.map((s) => (
                  <option key={s.tenantId} value={s.tenantId}>
                    {s.instanceName} {s.phoneNumber ? `(+${s.phoneNumber})` : ''} · {s.status}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-700 mb-1">
                Número(s) Extra(s) do Admin/Dono (sem cota)
              </label>
              <input
                type="text"
                value={botAiAdminNumbers}
                onChange={(e) => setBotAiAdminNumbers(e.target.value)}
                placeholder="Ex: 5571999999999, 5511988887777"
                className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-indigo-600"
              />
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-700 mb-1">
                Limite Diário de Mensagens IA por Tenant
              </label>
              <input
                type="number"
                min={1}
                max={1000}
                value={botAiDailyLimit}
                onChange={(e) =>
                  setBotAiDailyLimit(
                    Math.max(1, Math.min(1000, Number.parseInt(e.target.value, 10) || 30)),
                  )
                }
                className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-indigo-600"
              />
            </div>
          </div>

          <div className="p-4 rounded-xl bg-slate-50 border border-indigo-200 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-end gap-3">
              <div className="flex-1">
                <label className="block text-[11px] font-semibold text-slate-800 mb-1">
                  Chave API do Google Gemini (Opcional por Tenant)
                </label>
                <div className="relative">
                  <input
                    type={showGeminiKey ? 'text' : 'password'}
                    value={geminiApiKey}
                    onChange={(e) => setGeminiApiKey(e.target.value)}
                    placeholder="Deixe vazio para usar chave global/Super Admin"
                    className="w-full px-3 py-2 pr-10 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-indigo-600"
                  />
                  <button
                    type="button"
                    onClick={() => setShowGeminiKey(!showGeminiKey)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                  >
                    {showGeminiKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>
              <button
                type="button"
                onClick={handleTestAiConnection}
                disabled={testingAi}
                className="inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-indigo-700 hover:bg-indigo-800 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                {testingAi ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5" />
                )}
                {testingAi ? 'Testando IA...' : 'Testar Conexão IA'}
              </button>
            </div>

            {aiTestResult && (
              <div
                className={`p-3 rounded-lg border text-xs flex items-start gap-2.5 ${
                  aiTestResult.success
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : 'bg-rose-50 border-rose-200 text-rose-900'
                }`}
              >
                {aiTestResult.success ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                )}
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="font-semibold">
                    {aiTestResult.success
                      ? `Conexão IA Operacional · Modelo ${aiTestResult.model} (${aiTestResult.latencyMs ?? 0}ms)`
                      : `Falha na Conexão IA (${aiTestResult.model})`}
                  </div>
                  <div className="text-[11px] break-words opacity-90">
                    {aiTestResult.success
                      ? `Resposta do modelo: "${aiTestResult.reply}"`
                      : aiTestResult.error}
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {renderBotEditor(
              'Opção 5 — Acesso Não Liberado',
              'Enviada quando o número não possui suporte IA liberado.',
              botOption5DeniedMessage,
              setBotOption5DeniedMessage,
            )}
            {renderBotEditor(
              'Opção 5 — Saudação Inicial no Modo IA',
              'Primeira pergunta quando o usuário digita 5.',
              botAiWelcomeMessage,
              setBotAiWelcomeMessage,
            )}
          </div>

          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="font-semibold text-xs text-slate-900">
                  Contexto / Base de Conhecimento da IA (System Instruction)
                </h4>
              </div>
              {defaultAiSystemContext && (
                <button
                  type="button"
                  onClick={() => {
                    setBotAiSystemContext(defaultAiSystemContext);
                    onNotify('success', 'Base de conhecimento padrão restaurada no editor.');
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 rounded-md"
                >
                  <RotateCcw className="w-3 h-3" />
                  Restaurar Base PainelSync
                </button>
              )}
            </div>
            <textarea
              rows={5}
              value={botAiSystemContext}
              onChange={(e) => setBotAiSystemContext(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-indigo-600"
            />
          </div>
        </div>
      </section>

      {/* Card 9: Régua de Cobrança Automática, Mutação Anti-Ban IA & Faturas */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-emerald-50 border border-emerald-200 flex items-center justify-center shrink-0">
              <Clock className="w-4 h-4 text-emerald-700" />
            </div>
            <div>
              <h3 className="font-display text-base font-bold text-slate-900">
                Régua de Cobrança Automática (D-{reminderDaysBefore}, D-1, D-0, D+1, D+3) &amp;
                Faturas
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Cron diário às 09:00 (America/Sao_Paulo) com delay anti-banimento (8s–18s), geração
                de PIX e link público de pagamento.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <FeatureSwitch
              checked={autoCollectionEnabled}
              label="Ativar ou Desativar Disparos Automáticos da Régua"
              busy={togglingField === 'autoCollectionEnabled'}
              onChange={() =>
                void handleToggleFeature(
                  'autoCollectionEnabled',
                  'Régua de Cobrança Automática',
                )
              }
            />
            <button
              type="button"
              onClick={handleRunCollectionSequence}
              disabled={runningCron}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" />
              {runningCron ? 'Processando Régua...' : 'Executar Régua Agora'}
            </button>
          </div>
        </div>

        {/* Subcontrole unificado: Mutação Anti-Ban + Remarketing IA */}
        <div className="p-4 rounded-xl bg-indigo-50/70 border border-indigo-200 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-start gap-2.5 flex-1 min-w-[240px]">
            <Brain className="w-4 h-4 text-indigo-700 shrink-0 mt-0.5" />
            <div>
              <p className="text-xs font-bold text-indigo-950">
                Mutação Anti-Ban &amp; Remarketing por IA (Gemini 3.1 Flash Lite)
              </p>
              <p className="text-[11px] text-indigo-800 mt-0.5">
                Varia saudação e redação em cada disparo da régua preservando nome, valor,
                vencimento, link e PIX Copia e Cola intactos, adaptando o tom conforme o estágio
                (D- ou D+).
              </p>
            </div>
          </div>
          <FeatureSwitch
            checked={aiBillingMutationEnabled}
            label="Ativar ou Desativar Mutação Anti-Ban IA na Régua"
            busy={togglingField === 'aiBillingMutationEnabled'}
            tone="indigo"
            onChange={() =>
              void handleToggleFeature(
                'aiBillingMutationEnabled',
                'Mutação Anti-Ban por IA (Régua)',
              )
            }
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Dias de Antecedência da Régua (D-{reminderDaysBefore})
            </label>
            <input
              type="number"
              min={1}
              max={15}
              value={reminderDaysBefore}
              onChange={(e) => setReminderDaysBefore(Number.parseInt(e.target.value, 10) || 3)}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
              <label className="block text-xs font-medium text-slate-700">
                Template de Cobrança Automática
              </label>
              {defaultBillingMessageTemplate && (
                <button
                  type="button"
                  onClick={() => {
                    setBillingMessageTemplate(defaultBillingMessageTemplate);
                    onNotify('success', 'Template padrão de cobrança restaurado.');
                  }}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-md"
                >
                  <RotateCcw className="w-3 h-3" />
                  Restaurar Padrão
                </button>
              )}
            </div>
            <textarea
              rows={6}
              value={billingMessageTemplate}
              onChange={(e) => setBillingMessageTemplate(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Comprovante de Renovação (PIX Pago)
            </label>
            <textarea
              rows={6}
              value={renewalReceiptTemplate}
              onChange={(e) => setRenewalReceiptTemplate(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Mensagem de Fatura Cancelada
            </label>
            <textarea
              rows={6}
              value={invoiceCanceledTemplate}
              onChange={(e) => setInvoiceCanceledTemplate(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
            />
          </div>
        </div>

        {lastRunSummary && (
          <div className="px-4 py-3 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-700 flex flex-wrap items-center gap-x-4 gap-y-1 tabular-nums">
            <span className="font-semibold text-slate-900">
              Resumo ({lastRunSummary.dispatchDateKey}):
            </span>
            <span>Avaliados: {lastRunSummary.evaluated}</span>
            <span>·</span>
            <span className="text-emerald-700 font-medium">
              Enviadas: {lastRunSummary.sentCount} (D-3: {lastRunSummary.dMinus3Sent}, D-1:{' '}
              {lastRunSummary.dMinus1Sent}, D-0: {lastRunSummary.dZeroSent}, D+1:{' '}
              {lastRunSummary.dPlus1Sent}, D+3: {lastRunSummary.dPlus3Sent})
            </span>
            <span>·</span>
            <span>Já enviadas hoje: {lastRunSummary.skippedDuplicate}</span>
            {typeof lastRunSummary.skippedOptOut === 'number' && lastRunSummary.skippedOptOut > 0 && (
              <>
                <span>·</span>
                <span className="text-amber-700 font-medium">
                  Opt-Out ignorados: {lastRunSummary.skippedOptOut}
                </span>
              </>
            )}
          </div>
        )}

        <div className="pt-2 border-t border-slate-100">
          <InvoicesTableCard
            invoices={invoices}
            loading={loadingInvoices}
            statusFilter={invoiceStatusFilter}
            onFilterChange={handleFilterChange}
            onRefresh={() => loadInvoices(invoiceStatusFilter, invoicePage)}
            onNotify={onNotify}
            showOrchestration
            refreshLabel="Atualizar Faturas"
            page={invoicePage}
            totalPages={invoiceTotalPages}
            totalCount={invoiceTotal}
            onPageChange={handleInvoicePageChange}
          />
        </div>
      </section>

      {/* Barra unificada para salvar textos/templates editados */}
      {saveBar}

      {/* Card 10: Captura de Feedbacks & Opt-Outs (SAIR) */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-slate-100 border border-slate-200 flex items-center justify-center shrink-0">
              <MessageSquareText className="w-4 h-4 text-slate-700" />
            </div>
            <div>
              <h3 className="font-display text-base font-bold text-slate-900">
                Captura de Feedbacks &amp; Gestão de Opt-Outs (SAIR)
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Classifica motivos de não renovação respondidos na cobrança e respeita pedidos de
                interrupção automática.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <FeatureSwitch
              checked={billingFeedbackEnabled}
              label="Ativar ou Desativar Captura de Feedbacks de Cobrança"
              busy={togglingField === 'billingFeedbackEnabled'}
              tone="blue"
              onChange={() =>
                void handleToggleFeature(
                  'billingFeedbackEnabled',
                  'Captura Automática de Feedbacks',
                )
              }
            />
            <button
              type="button"
              onClick={() => void loadBillingFeedbacks()}
              disabled={loadingFeedbacks}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingFeedbacks ? 'animate-spin' : ''}`} />
              Atualizar
            </button>
            <button
              type="button"
              onClick={() => void handleGenerateFeedbackInsights()}
              disabled={generatingInsights}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-indigo-700 hover:bg-indigo-800 rounded-lg transition-colors disabled:opacity-50"
            >
              {generatingInsights ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              {generatingInsights ? 'Analisando...' : 'Gerar Resumo IA'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          {[
            {
              label: 'Total Feedbacks',
              value: feedbackSummary?.stats.totalFeedbacks ?? 0,
              tone: 'text-slate-900',
            },
            {
              label: 'Sinal Travando',
              value: feedbackSummary?.stats.byCategory.SINAL_TRAVANDO ?? 0,
              tone: 'text-rose-700',
            },
            {
              label: 'Financeiro',
              value: feedbackSummary?.stats.byCategory.FINANCEIRO ?? 0,
              tone: 'text-amber-700',
            },
            {
              label: 'Preço',
              value: feedbackSummary?.stats.byCategory.PRECO ?? 0,
              tone: 'text-orange-700',
            },
            {
              label: 'Atendimento',
              value: feedbackSummary?.stats.byCategory.ATENDIMENTO ?? 0,
              tone: 'text-indigo-700',
            },
            {
              label: 'Opt-Outs Ativos',
              value: feedbackSummary?.stats.totalOptOuts ?? 0,
              tone: 'text-slate-800',
            },
          ].map((stat) => (
            <div key={stat.label} className="p-3 rounded-lg bg-slate-50 border border-slate-200">
              <p className="text-[11px] font-medium text-slate-500">{stat.label}</p>
              <p className={`text-lg font-bold tabular-nums mt-0.5 ${stat.tone}`}>{stat.value}</p>
            </div>
          ))}
        </div>

        {aiInsights && (
          <div className="p-4 rounded-xl bg-indigo-50/70 border border-indigo-200 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-bold text-indigo-950 flex items-center gap-1.5">
                <Brain className="w-4 h-4 text-indigo-700" />
                Diagnóstico &amp; Recomendações Práticas
              </p>
              <span className="text-[10px] font-mono font-semibold text-indigo-700 bg-white border border-indigo-200 px-2 py-0.5 rounded">
                {aiInsights.generatedByAi ? 'Gemini 3.1 Flash Lite' : 'Análise Consolidada'}
              </span>
            </div>
            <p className="text-xs text-indigo-950 leading-relaxed">{aiInsights.summary}</p>
            {aiInsights.suggestions.length > 0 && (
              <ul className="space-y-1 text-xs text-indigo-900 list-disc pl-4">
                {aiInsights.suggestions.map((suggestion, idx) => (
                  <li key={idx}>{suggestion}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div className="space-y-3 pt-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'ALL', label: 'Todos' },
                { id: 'SINAL_TRAVANDO', label: 'Sinal Travando' },
                { id: 'FINANCEIRO', label: 'Financeiro' },
                { id: 'PRECO', label: 'Preço' },
                { id: 'ATENDIMENTO', label: 'Atendimento' },
                { id: 'OUTRO', label: 'Outro' },
              ] as const
            ).map((tab) => {
              const activeTab = feedbackCategoryFilter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFeedbackCategoryFilter(tab.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md border transition-colors ${
                    activeTab
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          {(() => {
            const items = (feedbackSummary?.feedbacks || []).filter(
              (fb) => feedbackCategoryFilter === 'ALL' || fb.category === feedbackCategoryFilter,
            );
            if (items.length === 0) {
              return (
                <div className="p-5 rounded-lg bg-slate-50 border border-slate-200 text-center text-xs text-slate-500">
                  Nenhum feedback registrado nesta categoria até o momento.
                </div>
              );
            }
            const categoryLabel: Record<BillingFeedbackCategory, string> = {
              SINAL_TRAVANDO: 'Sinal Travando',
              FINANCEIRO: 'Financeiro',
              PRECO: 'Preço',
              ATENDIMENTO: 'Atendimento',
              OUTRO: 'Outro',
            };
            const categoryTone: Record<BillingFeedbackCategory, string> = {
              SINAL_TRAVANDO: 'bg-rose-50 text-rose-800 border-rose-200',
              FINANCEIRO: 'bg-amber-50 text-amber-800 border-amber-200',
              PRECO: 'bg-orange-50 text-orange-800 border-orange-200',
              ATENDIMENTO: 'bg-indigo-50 text-indigo-800 border-indigo-200',
              OUTRO: 'bg-slate-100 text-slate-700 border-slate-200',
            };

            return (
              <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
                {items.slice(0, 30).map((fb) => (
                  <div key={fb.id} className="p-4 bg-white space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-semibold text-slate-900">{fb.customerName}</span>
                        <span className="font-mono text-slate-500">({fb.whatsappNormalized})</span>
                        <span
                          className={`px-2 py-0.5 text-[10px] font-semibold border rounded ${categoryTone[fb.category]}`}
                        >
                          {categoryLabel[fb.category]}
                        </span>
                        {fb.stage && (
                          <span className="px-1.5 py-0.5 text-[10px] font-mono bg-slate-100 text-slate-600 rounded">
                            {fb.stage}
                          </span>
                        )}
                      </div>
                      <span className="text-[11px] font-mono text-slate-400">
                        {new Date(fb.createdAt).toLocaleString('pt-BR')}
                      </span>
                    </div>
                    <p className="text-xs text-slate-800">
                      <span className="font-medium text-slate-500">Cliente:</span> &ldquo;{fb.message}
                      &rdquo;
                    </p>
                    {fb.aiReply && (
                      <p className="text-[11px] text-slate-600 bg-slate-50 border border-slate-100 rounded-md px-2.5 py-1.5">
                        <span className="font-semibold text-slate-700">Resposta enviada:</span>{' '}
                        {fb.aiReply}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            );
          })()}
        </div>

        <div className="pt-3 border-t border-slate-100 space-y-2.5">
          <h4 className="text-xs font-bold text-slate-900">
            Clientes em Opt-Out (Não recebem cobranças no WhatsApp)
          </h4>
          {!feedbackSummary?.optOutCustomers || feedbackSummary.optOutCustomers.length === 0 ? (
            <p className="text-xs text-slate-500">
              Nenhum cliente solicitou interrupção dos avisos automáticos até o momento.
            </p>
          ) : (
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
              {feedbackSummary.optOutCustomers.map((cust) => (
                <div
                  key={cust.id}
                  className="px-4 py-3 bg-slate-50/70 flex flex-wrap items-center justify-between gap-3 text-xs"
                >
                  <div>
                    <p className="font-semibold text-slate-900">
                      {cust.name}{' '}
                      <span className="font-mono font-normal text-slate-500">
                        ({cust.whatsapp || 'Sem WhatsApp'})
                      </span>
                    </p>
                    {cust.optOutBillingAt && (
                      <p className="text-[11px] text-slate-500">
                        Solicitado em {new Date(cust.optOutBillingAt).toLocaleString('pt-BR')}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={reactivatingCustomerId === cust.id}
                    onClick={() => void handleReactivateOptOut(cust.id, cust.name)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-md disabled:opacity-50"
                  >
                    <UserCheck className="w-3.5 h-3.5" />
                    {reactivatingCustomerId === cust.id ? 'Reativando...' : 'Reativar Avisos'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
