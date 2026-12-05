import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Copy,
  Edit3,
  Eye,
  EyeOff,
  Globe,
  Key,
  LifeBuoy,
  Loader2,
  Save,
  Server,
  ShieldCheck,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import type { PlanType, SubscriptionStatus, Tenant } from '../types';
import { formatDatePtBr } from '../components/StatusLabel';

interface AdminPanelPageProps {
  onNotify: (type: 'success' | 'error', message: string) => void;
}

type AdminTab = 'TENANTS' | 'GLOBAL_INFRA';

export function AdminPanelPage({ onNotify }: AdminPanelPageProps) {
  const [activeTab, setActiveTab] = useState<AdminTab>('TENANTS');
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<Tenant | null>(null);

  const [planType, setPlanType] = useState<PlanType>('TRIAL');
  const [maxServers, setMaxServers] = useState(2);
  const [maxClients, setMaxClients] = useState(50);
  const [subscriptionStatus, setSubscriptionStatus] = useState<SubscriptionStatus>('ACTIVE');
  const [expiresAt, setExpiresAt] = useState('');
  const [aiSupportEnabled, setAiSupportEnabled] = useState(false);
  const [aiSupportMaxNumbers, setAiSupportMaxNumbers] = useState(1);
  const [saving, setSaving] = useState(false);
  const [updatingAiTenantId, setUpdatingAiTenantId] = useState<string | null>(null);

  const [supportWhatsapp, setSupportWhatsapp] = useState('');
  const [gatewayTutorialUrl, setGatewayTutorialUrl] = useState('');
  const [panelTutorialUrl, setPanelTutorialUrl] = useState('');
  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [remoteBrowserWsUrl, setRemoteBrowserWsUrl] = useState('');
  const [globalProxyUrl, setGlobalProxyUrl] = useState('');
  const [mpClientId, setMpClientId] = useState('');
  const [mpClientSecret, setMpClientSecret] = useState('');
  const [pagbankClientId, setPagbankClientId] = useState('');
  const [pagbankClientSecret, setPagbankClientSecret] = useState('');

  const [showGemini, setShowGemini] = useState(false);
  const [showRemoteWs, setShowRemoteWs] = useState(false);
  const [showGlobalProxy, setShowGlobalProxy] = useState(false);
  const [showMpSecret, setShowMpSecret] = useState(false);
  const [showPagbankSecret, setShowPagbankSecret] = useState(false);
  const [copiedRedirect, setCopiedRedirect] = useState<'mp' | 'pagbank' | null>(null);

  const [detectedWhatsappFormatted, setDetectedWhatsappFormatted] = useState('');
  const [loadingSupport, setLoadingSupport] = useState(true);
  const [savingSupport, setSavingSupport] = useState(false);
  const [testingAi, setTestingAi] = useState(false);
  const [aiTestResult, setAiTestResult] = useState<{
    success: boolean;
    model: string;
    latencyMs?: number;
    reply?: string;
    error?: string;
  } | null>(null);
  const [testingRemoteBrowser, setTestingRemoteBrowser] = useState(false);
  const [remoteBrowserTestResult, setRemoteBrowserTestResult] = useState<{
    ok: boolean;
    engine?: string;
    latencyMs?: number;
    browserVersion?: string;
    message: string;
  } | null>(null);

  const loadTenants = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getAdminTenants();
      setTenants(res.items);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao listar tenants.');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  const loadSupportSettings = useCallback(async () => {
    setLoadingSupport(true);
    try {
      const cfg = await api.getAdminSupportSettings();
      setSupportWhatsapp(cfg.supportWhatsapp || '');
      setGatewayTutorialUrl(cfg.gatewayTutorialUrl || '');
      setPanelTutorialUrl(cfg.panelTutorialUrl || '');
      setGeminiApiKey(cfg.geminiApiKeyMasked || (cfg.hasGeminiApiKey ? '••••••••' : ''));
      setRemoteBrowserWsUrl(cfg.remoteBrowserWsMasked || (cfg.hasRemoteBrowserWs ? '••••••••' : ''));
      setGlobalProxyUrl(cfg.globalProxyMasked || (cfg.hasGlobalProxy ? '••••••••' : ''));
      setMpClientId(cfg.mpClientId || '');
      setMpClientSecret(cfg.mpClientSecretMasked || (cfg.hasMpClientSecret ? '••••••••' : ''));
      setPagbankClientId(cfg.pagbankClientId || '');
      setPagbankClientSecret(cfg.pagbankClientSecretMasked || (cfg.hasPagbankSecret ? '••••••••' : ''));
      setDetectedWhatsappFormatted(cfg.detectedWhatsappFormatted || '');
    } catch {
      // ignore initial support fetch error
    } finally {
      setLoadingSupport(false);
    }
  }, []);

  useEffect(() => {
    loadTenants();
    loadSupportSettings();
  }, [loadTenants, loadSupportSettings]);

  const mpRedirectUri = `${window.location.origin}/api/gateway/mercadopago/callback`;
  const pagbankRedirectUri = `${window.location.origin}/api/gateway/pagbank/callback`;
  const handleCopyRedirect = (key: 'mp' | 'pagbank', uri: string) => {
    navigator.clipboard.writeText(uri);
    setCopiedRedirect(key);
    onNotify('success', 'URL de Callback copiada para a área de transferência.');
    setTimeout(() => setCopiedRedirect(null), 2000);
  };

  const handleSaveSupportSettings = async (e?: FormEvent) => {
    e?.preventDefault();
    setSavingSupport(true);
    try {
      const saved = await api.updateAdminSupportSettings({
        supportWhatsapp,
        gatewayTutorialUrl,
        panelTutorialUrl,
        geminiApiKey,
        remoteBrowserWsUrl,
        globalProxyUrl,
        mpClientId,
        mpClientSecret,
        pagbankClientId,
        pagbankClientSecret,
      });
      setSupportWhatsapp(saved.supportWhatsapp);
      setGatewayTutorialUrl(saved.gatewayTutorialUrl);
      setPanelTutorialUrl(saved.panelTutorialUrl);
      setGeminiApiKey(saved.geminiApiKeyMasked || (saved.hasGeminiApiKey ? '••••••••' : ''));
      setRemoteBrowserWsUrl(
        saved.remoteBrowserWsMasked || (saved.hasRemoteBrowserWs ? '••••••••' : ''),
      );
      setGlobalProxyUrl(saved.globalProxyMasked || (saved.hasGlobalProxy ? '••••••••' : ''));
      setMpClientId(saved.mpClientId || '');
      setMpClientSecret(saved.mpClientSecretMasked || (saved.hasMpClientSecret ? '••••••••' : ''));
      setPagbankClientId(saved.pagbankClientId || '');
      setPagbankClientSecret(saved.pagbankClientSecretMasked || (saved.hasPagbankSecret ? '••••••••' : ''));
      setDetectedWhatsappFormatted(saved.detectedWhatsappFormatted);
      onNotify('success', 'Configurações globais, anti-bloqueio e credenciais salvas com sucesso.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao salvar configurações globais.');
    } finally {
      setSavingSupport(false);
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
      onNotify(
        'success',
        `IA Operacional (${result.model}) em ${result.latencyMs ?? 0}ms!`,
      );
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

  const handleTestRemoteBrowser = async () => {
    setTestingRemoteBrowser(true);
    setRemoteBrowserTestResult(null);
    try {
      const trimmed = remoteBrowserWsUrl.trim();
      const wsParam = trimmed && trimmed !== '••••••••' ? trimmed : undefined;
      const result = await api.testRemoteBrowser(wsParam);
      setRemoteBrowserTestResult({
        ok: true,
        engine: result.engine,
        latencyMs: result.latencyMs,
        browserVersion: result.browserVersion,
        message: result.message,
      });
      onNotify('success', result.message);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Falha ao conectar no Navegador Remoto WebSocket.';
      setRemoteBrowserTestResult({
        ok: false,
        message,
      });
      onNotify('error', message);
    } finally {
      setTestingRemoteBrowser(false);
    }
  };

  const openEdit = (t: Tenant) => {
    setEditing(t);
    setPlanType(t.planType);
    setMaxServers(t.maxServers);
    setMaxClients(t.maxClients);
    setSubscriptionStatus(t.subscriptionStatus);
    setExpiresAt(t.expiresAt.slice(0, 10));
    setAiSupportEnabled(Boolean(t.aiSupportEnabled));
    setAiSupportMaxNumbers(Math.max(1, t.aiSupportMaxNumbers ?? 1));
  };

  const handleQuickAiUpdate = async (
    t: Tenant,
    patch: { aiSupportEnabled?: boolean; aiSupportMaxNumbers?: number },
  ) => {
    const previousTenant = t;
    setTenants((prev) => prev.map((item) => (item.id === t.id ? { ...item, ...patch } : item)));
    setUpdatingAiTenantId(t.id);
    try {
      const res = await api.updateAdminTenant(t.id, patch);
      setTenants((prev) => prev.map((item) => (item.id === t.id ? res.item : item)));
      onNotify(
        'success',
        `Suporte IA (Opção 5) de "${t.name}" atualizado (${res.item.aiSupportEnabled ? 'Liberado' : 'Desativado'} · máx. ${res.item.aiSupportMaxNumbers ?? 1} número(s)).`,
      );
    } catch (err) {
      setTenants((prev) => prev.map((item) => (item.id === t.id ? previousTenant : item)));
      onNotify('error', err instanceof Error ? err.message : 'Erro ao atualizar Suporte IA.');
    } finally {
      setUpdatingAiTenantId(null);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    setSaving(true);
    try {
      await api.updateAdminTenant(editing.id, {
        planType,
        maxServers,
        maxClients,
        subscriptionStatus,
        expiresAt: expiresAt ? new Date(`${expiresAt}T23:59:59Z`).toISOString() : undefined,
        aiSupportEnabled,
        aiSupportMaxNumbers: Math.max(1, aiSupportMaxNumbers || 1),
      });
      onNotify('success', `Tenant "${editing.name}" atualizado.`);
      setEditing(null);
      await loadTenants();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao atualizar tenant.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900">
            Admin Panel · Gestão SaaS &amp; Infraestrutura Global
          </h2>
          <p className="text-sm text-slate-600">
            Área exclusiva SUPER_ADMIN para controle de assinantes e infraestrutura global anti-bloqueio / IA.
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 pt-1 whitespace-nowrap">
          <ShieldCheck className="w-4 h-4" />
          SUPER_ADMIN
        </span>
      </div>

      {/* Abas exclusivas SUPER_ADMIN */}
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 pb-3">
        <button
          type="button"
          onClick={() => setActiveTab('TENANTS')}
          className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg border transition-colors ${
            activeTab === 'TENANTS'
              ? 'bg-blue-700 text-white border-blue-700 shadow-sm'
              : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
          }`}
        >
          <Users className="w-4 h-4" />
          Tenants &amp; Assinaturas
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('GLOBAL_INFRA')}
          className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg border transition-colors ${
            activeTab === 'GLOBAL_INFRA'
              ? 'bg-indigo-700 text-white border-indigo-700 shadow-sm'
              : 'bg-white text-slate-700 border-slate-200 hover:bg-indigo-50/60'
          }`}
        >
          <Server className="w-4 h-4" />
          Configurações Globais &amp; Anti-Bloqueio (Infraestrutura SaaS)
        </button>
      </div>

      {activeTab === 'GLOBAL_INFRA' && (
        <div className="space-y-6">
          {/* Configurações Globais & Anti-Bloqueio (Infraestrutura SaaS) */}
          <div className="bg-white border border-indigo-200 rounded-xl p-5 space-y-5 shadow-xs">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-lg bg-indigo-50 text-indigo-700 flex items-center justify-center shrink-0">
                  <Globe className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-display text-sm font-bold text-slate-900">
                    Configurações Globais &amp; Anti-Bloqueio
                  </h3>
                  <p className="text-xs text-slate-500">
                    Configure uma única vez os motores globais para que todos os assinantes usem o Modo Avançado informando apenas URL, Usuário e Senha.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleSaveSupportSettings()}
                disabled={savingSupport || loadingSupport}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-indigo-700 hover:bg-indigo-800 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap self-start sm:self-auto"
              >
                <Save className="w-3.5 h-3.5" />
                {savingSupport ? 'Salvando...' : 'Salvar Configurações Globais'}
              </button>
            </div>

            <div className="space-y-4">
              {/* Chave API Global Gemini */}
              <div className="space-y-2">
                <label className="block text-xs font-semibold text-slate-700">
                  Chave API Global Gemini (GEMINI_API_KEY)
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <div className="relative flex-1">
                    <input
                      type={showGemini ? 'text' : 'password'}
                      value={geminiApiKey}
                      onChange={(e) => setGeminiApiKey(e.target.value)}
                      disabled={loadingSupport}
                      placeholder="Ex: AQ... ou AIzaSy..."
                      className="w-full px-3 py-2 pr-10 text-xs font-mono border border-slate-200 rounded-lg bg-white"
                    />
                    <button
                      type="button"
                      onClick={() => setShowGemini(!showGemini)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                    >
                      {showGemini ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={handleTestAiConnection}
                    disabled={loadingSupport || testingAi}
                    className="inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-indigo-700 hover:bg-indigo-800 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    {testingAi ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5" />
                    )}
                    {testingAi ? 'Testando IA...' : 'Testar IA'}
                  </button>
                </div>
                <p className="text-[11px] text-slate-500">
                  Utilizada pelo cérebro especialista IPTV (<code className="font-mono">gemini-3.1-flash-lite</code>) no Modo Avançado e pelo suporte IA WhatsApp.
                </p>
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

              {/* Navegador Remoto WebSocket Global */}
              <div className="space-y-2">
                <label className="block text-xs font-semibold text-slate-700">
                  Navegador Remoto WebSocket Global (BROWSER_WS_ENDPOINT)
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <div className="relative flex-1">
                    <input
                      type={showRemoteWs ? 'text' : 'password'}
                      value={remoteBrowserWsUrl}
                      onChange={(e) => setRemoteBrowserWsUrl(e.target.value)}
                      disabled={loadingSupport}
                      placeholder="wss://production-sfo.browserless.io/chromium?token=...&stealth=true"
                      className="w-full px-3 py-2 pr-10 text-xs font-mono border border-slate-200 rounded-lg bg-white"
                    />
                    <button
                      type="button"
                      onClick={() => setShowRemoteWs(!showRemoteWs)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                    >
                      {showRemoteWs ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={handleTestRemoteBrowser}
                    disabled={loadingSupport || testingRemoteBrowser}
                    className="inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-800 hover:bg-slate-900 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    {testingRemoteBrowser ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Globe className="w-3.5 h-3.5" />
                    )}
                    {testingRemoteBrowser ? 'Testando WebSocket...' : 'Testar Navegador Remoto'}
                  </button>
                </div>
                <p className="text-[11px] text-slate-500">
                  Criptografado em AES-256-GCM. Permite ao Estágio 2 contornar Cloudflare/SPAs sem exigir Chromium local no container.
                </p>
                {remoteBrowserTestResult && (
                  <div
                    className={`p-3 rounded-lg border text-xs flex items-start gap-2.5 ${
                      remoteBrowserTestResult.ok
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                        : 'bg-rose-50 border-rose-200 text-rose-900'
                    }`}
                  >
                    {remoteBrowserTestResult.ok ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    ) : (
                      <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                    )}
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="font-semibold">
                        {remoteBrowserTestResult.ok
                          ? `Navegador Remoto Operacional${remoteBrowserTestResult.browserVersion ? ` · ${remoteBrowserTestResult.browserVersion}` : ''}${typeof remoteBrowserTestResult.latencyMs === 'number' ? ` (${remoteBrowserTestResult.latencyMs}ms)` : ''}`
                          : 'Falha ao conectar no Navegador Remoto'}
                      </div>
                      <div className="text-[11px] break-words opacity-90">
                        {remoteBrowserTestResult.message}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Proxy Residencial Global */}
              <div className="space-y-2">
                <label className="block text-xs font-semibold text-slate-700">
                  Proxy Residencial Global (Opcional - HTTP/SOCKS5)
                </label>
                <div className="relative">
                  <input
                    type={showGlobalProxy ? 'text' : 'password'}
                    value={globalProxyUrl}
                    onChange={(e) => setGlobalProxyUrl(e.target.value)}
                    disabled={loadingSupport}
                    placeholder="http://usuario:senha@proxy-br.com:8080"
                    className="w-full px-3 py-2 pr-10 text-xs font-mono border border-slate-200 rounded-lg bg-white"
                  />
                  <button
                    type="button"
                    onClick={() => setShowGlobalProxy(!showGlobalProxy)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                  >
                    {showGlobalProxy ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                <p className="text-[11px] text-slate-500">
                  Usado automaticamente como contorno geográfico/WAF nos Estágios 1, 1.5 e 3 para painéis que bloqueiam IPs de datacenter.
                </p>
              </div>
            </div>
          </div>

          {/* Configurações Globais de Suporte (WhatsApp & Vídeo Tutoriais) */}
          <form
            onSubmit={handleSaveSupportSettings}
            className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-blue-50 text-blue-700 flex items-center justify-center shrink-0">
                  <LifeBuoy className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-display text-sm font-semibold text-slate-900">
                    Suporte Dinâmico &amp; Tutoriais (Painel do Cliente)
                  </h3>
                  <p className="text-xs text-slate-500">
                    Exibido nos banners de ajuda das telas de Gateway de Pagamento e Painéis Externos.
                  </p>
                </div>
              </div>
              <button
                type="submit"
                disabled={savingSupport || loadingSupport}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap self-start sm:self-auto"
              >
                <Save className="w-3.5 h-3.5" />
                {savingSupport ? 'Salvando...' : 'Salvar Suporte'}
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  WhatsApp de Suporte (opcional)
                </label>
                <input
                  type="text"
                  value={supportWhatsapp}
                  onChange={(e) => setSupportWhatsapp(e.target.value)}
                  disabled={loadingSupport}
                  placeholder={
                    detectedWhatsappFormatted
                      ? `Automático: ${detectedWhatsappFormatted}`
                      : 'Ex: 71999999999'
                  }
                  className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-white"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  {detectedWhatsappFormatted
                    ? `Se vazio, usa automaticamente o número detectado (${detectedWhatsappFormatted}).`
                    : 'Informe DDD + número (ex: 71999999999) ou deixe vazio para detectar do WhatsApp Admin.'}
                </p>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Link Vídeo Tutorial — Gateway de Pagamento
                </label>
                <input
                  type="url"
                  value={gatewayTutorialUrl}
                  onChange={(e) => setGatewayTutorialUrl(e.target.value)}
                  disabled={loadingSupport}
                  placeholder="https://youtube.com/watch?v=..."
                  className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  Opcional. Se preenchido, exibe o botão &ldquo;Assistir Tutorial&rdquo; em Gateways.
                </p>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Link Vídeo Tutorial — Integração de Painel Externo
                </label>
                <input
                  type="url"
                  value={panelTutorialUrl}
                  onChange={(e) => setPanelTutorialUrl(e.target.value)}
                  disabled={loadingSupport}
                  placeholder="https://youtube.com/watch?v=..."
                  className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  Opcional. Se preenchido, exibe o botão &ldquo;Assistir Tutorial&rdquo; em Servidores.
                </p>
              </div>
            </div>
          </form>

          {/* Credenciais Globais da Plataforma (OAuth Zero Configuração) */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-indigo-50 text-indigo-700 flex items-center justify-center shrink-0">
                <Key className="w-4 h-4" />
              </div>
              <div>
                <h3 className="font-display text-sm font-semibold text-slate-900">
                  Credenciais OAuth Zero Configuração (Mercado Pago &amp; PagBank)
                </h3>
                <p className="text-xs text-slate-500">
                  Chaves globais de aplicativo usadas pelos botões de conexão em 1 clique dos assinantes.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-3 p-3.5 rounded-lg bg-slate-50 border border-slate-200">
                <h4 className="text-xs font-semibold text-slate-800">Mercado Pago · Zero Configuração (OAuth)</h4>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Client ID</label>
                  <input
                    type="text"
                    value={mpClientId}
                    onChange={(e) => setMpClientId(e.target.value)}
                    disabled={loadingSupport}
                    placeholder="Ex: 779949869755"
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Client Secret</label>
                  <div className="relative">
                    <input
                      type={showMpSecret ? 'text' : 'password'}
                      value={mpClientSecret}
                      onChange={(e) => setMpClientSecret(e.target.value)}
                      disabled={loadingSupport}
                      placeholder="Ex: mp_client_secret..."
                      className="w-full px-3 py-2 pr-10 text-xs font-mono border border-slate-200 rounded-lg bg-white"
                    />
                    <button
                      type="button"
                      onClick={() => setShowMpSecret(!showMpSecret)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                    >
                      {showMpSecret ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
              </div>

              <div className="space-y-3 p-3.5 rounded-lg bg-slate-50 border border-slate-200">
                <h4 className="text-xs font-semibold text-slate-800">PagBank · Zero Configuração (OAuth)</h4>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Client ID</label>
                  <input
                    type="text"
                    value={pagbankClientId}
                    onChange={(e) => setPagbankClientId(e.target.value)}
                    disabled={loadingSupport}
                    placeholder="Ex: client_id_pagbank..."
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Client Secret</label>
                  <div className="relative">
                    <input
                      type={showPagbankSecret ? 'text' : 'password'}
                      value={pagbankClientSecret}
                      onChange={(e) => setPagbankClientSecret(e.target.value)}
                      disabled={loadingSupport}
                      placeholder="Ex: client_secret_pagbank..."
                      className="w-full px-3 py-2 pr-10 text-xs font-mono border border-slate-200 rounded-lg bg-white"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPagbankSecret(!showPagbankSecret)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                    >
                      {showPagbankSecret ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
              </div>

              <div className="md:col-span-2 space-y-2.5">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Redirect URI — Mercado Pago (Somente Leitura)
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      readOnly
                      value={mpRedirectUri}
                      className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-slate-100 text-slate-700 select-all"
                    />
                    <button
                      type="button"
                      onClick={() => handleCopyRedirect('mp', mpRedirectUri)}
                      className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      {copiedRedirect === 'mp' ? 'Copiado!' : 'Copiar URL'}
                    </button>
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Redirect URI — PagBank (Somente Leitura)
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      readOnly
                      value={pagbankRedirectUri}
                      className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-slate-100 text-slate-700 select-all"
                    />
                    <button
                      type="button"
                      onClick={() => handleCopyRedirect('pagbank', pagbankRedirectUri)}
                      className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      {copiedRedirect === 'pagbank' ? 'Copiado!' : 'Copiar URL'}
                    </button>
                  </div>
                </div>
                <p className="text-[11px] text-slate-500">
                  Cadastre cada URL exata de redirecionamento no painel de desenvolvedor correspondente (Mercado Pago e PagBank).
                </p>
              </div>
            </div>

            <div className="flex justify-end pt-3 border-t border-slate-100">
              <button
                type="button"
                onClick={() => void handleSaveSupportSettings()}
                disabled={savingSupport || loadingSupport}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                {savingSupport ? 'Salvando...' : 'Salvar Configurações Globais'}
              </button>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'TENANTS' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          {loading ? (
            <div className="p-6 space-y-3">
              {[1, 2, 3].map((n) => (
                <div key={n} className="h-12 bg-slate-100 rounded animate-pulse" />
              ))}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                    <th className="py-3 px-4">Tenant</th>
                    <th className="py-3 px-4">Plano</th>
                    <th className="py-3 px-4">Assinatura</th>
                    <th className="py-3 px-4 text-right">Usuários</th>
                    <th className="py-3 px-4 text-right">Servidores</th>
                    <th className="py-3 px-4 text-right">Clientes</th>
                    <th className="py-3 px-4">Liberar Suporte IA (Opção 5)</th>
                    <th className="py-3 px-4">Expira em</th>
                    <th className="py-3 px-4 text-right">Ações</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {tenants.map((t) => {
                    const isAiOn = Boolean(t.aiSupportEnabled);
                    const maxNums = Math.max(1, t.aiSupportMaxNumbers ?? 1);
                    const busy = updatingAiTenantId === t.id;
                    return (
                      <tr key={t.id} className="hover:bg-slate-50/70">
                        <td className="py-3 px-4">
                          <p className="font-medium text-slate-900">{t.name}</p>
                          <p className="text-xs font-mono text-slate-500">{t.slug}</p>
                        </td>
                        <td className="py-3 px-4 font-mono text-xs font-medium text-slate-800">
                          {t.planType}
                        </td>
                        <td className="py-3 px-4 text-xs font-medium text-slate-700">
                          {t.subscriptionStatus}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-slate-700">
                          {t.counts?.users ?? 0}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-slate-700">
                          {t.counts?.servers ?? 0} / {t.maxServers}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-slate-700">
                          {t.counts?.customers ?? 0} / {t.maxClients}
                        </td>
                        <td className="py-3 px-4">
                          <div className="flex items-center gap-2.5 whitespace-nowrap">
                            <button
                              type="button"
                              role="switch"
                              aria-checked={isAiOn}
                              aria-label={`Liberar Suporte IA (Opção 5) para ${t.name}`}
                              disabled={busy}
                              onClick={() =>
                                void handleQuickAiUpdate(t, { aiSupportEnabled: !isAiOn })
                              }
                              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors disabled:opacity-50 ${
                                isAiOn ? 'bg-blue-700' : 'bg-slate-300'
                              }`}
                            >
                              <span
                                className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${
                                  isAiOn ? 'translate-x-4' : 'translate-x-0'
                                }`}
                              />
                            </button>
                            <div className="flex items-center gap-1.5">
                              <span className="text-[11px] text-slate-500">Máx. Números:</span>
                              <input
                                type="number"
                                min={1}
                                max={50}
                                aria-label={`Máx. Números WhatsApp para ${t.name}`}
                                defaultValue={maxNums}
                                key={`${t.id}-max-${maxNums}`}
                                disabled={busy}
                                onBlur={(e) => {
                                  const parsed = Math.max(
                                    1,
                                    Math.min(50, Number.parseInt(e.target.value, 10) || 1),
                                  );
                                  if (parsed !== maxNums) {
                                    void handleQuickAiUpdate(t, { aiSupportMaxNumbers: parsed });
                                  }
                                }}
                                className="w-14 px-2 py-1 text-xs font-mono tabular-nums border border-slate-200 rounded-md bg-white"
                              />
                            </div>
                          </div>
                        </td>
                        <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-600 whitespace-nowrap">
                          {formatDatePtBr(t.expiresAt)}
                        </td>
                        <td className="py-3 px-4 text-right">
                          <button
                            type="button"
                            onClick={() => openEdit(t)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50 rounded-md"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                            Editar
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50">
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-md bg-white border border-slate-200 rounded-xl overflow-hidden"
          >
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Editar Tenant — {editing.name}
              </h3>
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSubmit} className="p-6 space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Tipo de Plano
                  </label>
                  <select
                    value={planType}
                    onChange={(e) => setPlanType(e.target.value as PlanType)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="TRIAL">TRIAL</option>
                    <option value="STARTER">STARTER</option>
                    <option value="PRO">PRO</option>
                    <option value="ENTERPRISE">ENTERPRISE</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Status da Assinatura
                  </label>
                  <select
                    value={subscriptionStatus}
                    onChange={(e) => setSubscriptionStatus(e.target.value as SubscriptionStatus)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="ACTIVE">ACTIVE</option>
                    <option value="TRIAL">TRIAL</option>
                    <option value="PAST_DUE">PAST_DUE</option>
                    <option value="SUSPENDED">SUSPENDED</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Max Servidores
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={maxServers}
                    onChange={(e) => setMaxServers(Number.parseInt(e.target.value, 10) || 1)}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Max Clientes
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={maxClients}
                    onChange={(e) => setMaxClients(Number.parseInt(e.target.value, 10) || 1)}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Expiração da Assinatura
                </label>
                <input
                  type="date"
                  value={expiresAt}
                  onChange={(e) => setExpiresAt(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                />
              </div>

              <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-semibold text-slate-800">
                    Liberar Suporte IA (Opção 5)
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={aiSupportEnabled}
                    onClick={() => setAiSupportEnabled((prev) => !prev)}
                    className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors ${
                      aiSupportEnabled ? 'bg-blue-700' : 'bg-slate-300'
                    }`}
                  >
                    <span
                      className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${
                        aiSupportEnabled ? 'translate-x-4' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Máx. Números WhatsApp
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={aiSupportMaxNumbers}
                    onChange={(e) =>
                      setAiSupportMaxNumbers(
                        Math.max(1, Math.min(50, Number.parseInt(e.target.value, 10) || 1)),
                      )
                    }
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg bg-white"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-3 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setEditing(null)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50"
                >
                  {saving ? 'Salvando...' : 'Salvar Tenant'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
