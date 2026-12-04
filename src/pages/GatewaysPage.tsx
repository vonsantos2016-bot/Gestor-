import { useCallback, useEffect, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Download,
  Edit3,
  Plus,
  QrCode,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { api } from '../lib/api';
import type {
  GatewayItem,
  PixCharge,
  PixProvider,
  SupportedProviderMeta,
  Tenant,
} from '../types';
import { PixModal } from '../components/PixModal';
import { SupportBanner } from '../components/SupportBanner';

interface GatewaysPageProps {
  tenant: Tenant;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

export function GatewaysPage({ tenant, onNotify }: GatewaysPageProps) {
  const [gateways, setGateways] = useState<GatewayItem[]>([]);
  const [supportedProviders, setSupportedProviders] = useState<SupportedProviderMeta[]>([]);
  const [loading, setLoading] = useState(true);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<GatewayItem | null>(null);

  const [provider, setProvider] = useState<PixProvider>('MERCADO_PAGO');
  const [label, setLabel] = useState('');
  const [sandbox, setSandbox] = useState(true);
  const [active, setActive] = useState(true);
  const [apiKey, setApiKey] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [certificateData, setCertificateData] = useState('');
  const [certificateFileName, setCertificateFileName] = useState('');
  const [certificatePassword, setCertificatePassword] = useState('');
  const [pixKey, setPixKey] = useState('');
  const [customApiUrl, setCustomApiUrl] = useState('');
  const [customBrCodePath, setCustomBrCodePath] = useState('');
  const [customTxidPath, setCustomTxidPath] = useState('');
  const [fallbackCpfCnpj, setFallbackCpfCnpj] = useState('');
  const [modalError, setModalError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [connectingOAuth, setConnectingOAuth] = useState<'MERCADO_PAGO' | 'PAGBANK' | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [testPixData, setTestPixData] = useState<{
    charge: PixCharge;
    gatewayLabel: string;
  } | null>(null);

  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  const loadGateways = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getGateways();
      setGateways(res.items);
      setSupportedProviders(res.supportedProviders);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao listar gateways.');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    loadGateways();
  }, [loadGateways]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('mp_connected') === '1') {
      onNotify('success', 'Conta do Mercado Pago conectada com sucesso via OAuth!');
      window.history.replaceState({}, '', window.location.pathname);
      loadGateways();
    } else if (params.get('mp_error')) {
      onNotify('error', `Falha na autorização do Mercado Pago (${params.get('mp_error')}).`);
      window.history.replaceState({}, '', window.location.pathname);
    } else if (params.get('pagbank_connected') === '1') {
      onNotify('success', 'Conta do PagBank conectada com sucesso via OAuth!');
      window.history.replaceState({}, '', window.location.pathname);
      loadGateways();
    } else if (params.get('pagbank_error')) {
      onNotify('error', `Falha na autorização do PagBank (${params.get('pagbank_error')}).`);
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, [loadGateways, onNotify]);

  const handleConnectMercadoPagoOAuth = async () => {
    setConnectingOAuth('MERCADO_PAGO');
    try {
      const data = await api.getMercadoPagoOAuthUrl();
      if (!data?.url) {
        throw new Error('URL de autorização do Mercado Pago não foi retornada.');
      }
      window.location.href = data.url;
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Erro ao iniciar conexão OAuth do Mercado Pago.',
      );
      setConnectingOAuth(null);
    }
  };

  const handleDisconnectMercadoPagoOAuth = async () => {
    try {
      await api.disconnectMercadoPagoOAuth();
      onNotify('success', 'Conta do Mercado Pago desconectada.');
      loadGateways();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao desconectar.');
    }
  };

  const handleConnectPagBankOAuth = async () => {
    setConnectingOAuth('PAGBANK');
    try {
      const data = await api.getPagBankOAuthUrl();
      if (!data?.url) {
        throw new Error('URL de autorização do PagBank não foi retornada.');
      }
      window.location.href = data.url;
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Erro ao iniciar conexão OAuth do PagBank.',
      );
      setConnectingOAuth(null);
    }
  };

  const handleDisconnectPagBankOAuth = async () => {
    try {
      await api.disconnectPagBankOAuth();
      onNotify('success', 'Conta do PagBank desconectada.');
      loadGateways();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao desconectar PagBank.');
    }
  };

  const configuredProviders = new Set(gateways.map((g) => g.provider));
  const availableToCreate = supportedProviders.filter((p) => !configuredProviders.has(p.provider));

  const copyText = async (key: string, text: string, successMessage: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 2000);
      onNotify('success', successMessage);
    } catch {
      onNotify('error', 'Não foi possível copiar automaticamente.');
    }
  };

  const handleDownloadAuditReport = async () => {
    try {
      const resp = await fetch('/relatorio-auditoria-pix.md');
      if (!resp.ok) {
        throw new Error('Relatório não encontrado no servidor.');
      }
      const markdownText = await resp.text();
      const blob = new Blob([markdownText], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'relatorio-auditoria-pix.md';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
      onNotify('success', 'Relatório relatorio-auditoria-pix.md baixado!');
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Falha ao baixar o relatório de auditoria.',
      );
    }
  };

  const openCreate = () => {
    const firstAvailable = availableToCreate[0] || supportedProviders[0];
    setEditing(null);
    setModalError(null);
    setProvider(firstAvailable?.provider || 'MERCADO_PAGO');
    setLabel(firstAvailable?.name || '');
    setSandbox(true);
    setActive(true);
    setApiKey('');
    setClientId('');
    setClientSecret('');
    setWebhookSecret('');
    setCertificateData('');
    setCertificateFileName('');
    setCertificatePassword('');
    setPixKey('');
    setCustomApiUrl('');
    setCustomBrCodePath('');
    setCustomTxidPath('');
    setFallbackCpfCnpj('');
    setModalOpen(true);
  };

  const openEdit = (gtw: GatewayItem) => {
    setEditing(gtw);
    setModalError(null);
    setProvider(gtw.provider);
    setLabel(gtw.label);
    setSandbox(gtw.sandbox);
    setActive(gtw.active);
    setApiKey(gtw.hasApiKey ? '••••••••' : '');
    setClientId(gtw.provider === 'EFI_GERENCIANET' && gtw.hasClientId ? '••••••••' : '');
    setClientSecret(gtw.provider === 'EFI_GERENCIANET' && gtw.hasClientSecret ? '••••••••' : '');
    setWebhookSecret(gtw.hasWebhookSecret ? '••••••••' : '');
    setCertificateData(gtw.hasCertificate ? '••••••••' : '');
    setCertificateFileName(gtw.hasCertificate ? 'Certificado armazenado (criptografado)' : '');
    setCertificatePassword(gtw.hasCertificatePassword ? '••••••••' : '');
    setPixKey(gtw.pixKey || '');
    setCustomApiUrl(gtw.customApiUrl || '');
    setCustomBrCodePath(gtw.customBrCodePath || '');
    setCustomTxidPath(gtw.customTxidPath || '');
    setFallbackCpfCnpj(gtw.fallbackCpfCnpj || '');
    setModalOpen(true);
  };

  const handleCertificateUpload = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 512 * 1024) {
      setModalError('O arquivo de certificado deve ter no máximo 512 KB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result === 'string') {
        const base64 = result.includes(',') ? result.split(',')[1] : result;
        setCertificateData(base64);
        setCertificateFileName(file.name);
        setModalError(null);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setModalError(null);
    setSaving(true);
    try {
      if (editing) {
        await api.updateGateway(editing.id, {
          label,
          sandbox,
          active,
          apiKey,
          clientId: requiresClientCredentials ? clientId : '',
          clientSecret: requiresClientCredentials ? clientSecret : '',
          webhookSecret,
          certificateData,
          certificatePassword,
          pixKey,
          customApiUrl,
          customBrCodePath,
          customTxidPath,
          fallbackCpfCnpj,
        });
        onNotify('success', 'Gateway Pix atualizado.');
      } else {
        await api.saveGateway({
          provider,
          label,
          sandbox,
          active,
          apiKey,
          clientId: requiresClientCredentials ? clientId : '',
          clientSecret: requiresClientCredentials ? clientSecret : '',
          webhookSecret,
          certificateData,
          certificatePassword,
          pixKey,
          customApiUrl,
          customBrCodePath,
          customTxidPath,
          fallbackCpfCnpj,
        });
        onNotify('success', 'Gateway Pix configurado.');
      }
      setModalOpen(false);
      await loadGateways();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao salvar gateway.';
      setModalError(msg);
      onNotify('error', msg);
    } finally {
      setSaving(false);
    }
  };

  const handleTestPix = async (gtw: GatewayItem) => {
    setBusyId(gtw.id);
    try {
      const res = await api.testGatewayPix(gtw.id);
      setTestPixData(res);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Falha ao gerar Pix de teste.');
    } finally {
      setBusyId(null);
    }
  };

  const handleVerifyConnection = async (gtw: GatewayItem) => {
    setBusyId(gtw.id);
    try {
      const res = await api.verifyGatewayConnection(gtw.id);
      onNotify('success', res.message);
      await loadGateways();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Falha ao validar conexão do gateway.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteGateway = async (gtw: GatewayItem) => {
    setBusyId(gtw.id);
    try {
      await api.deleteGateway(gtw.id);
      setConfirmDeleteId(null);
      onNotify('success', `Gateway "${gtw.label}" removido.`);
      await loadGateways();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao remover gateway.');
    } finally {
      setBusyId(null);
    }
  };

  const modalWebhookUrl = `${origin}/api/webhooks/pix/${tenant.id}/${provider}`;
  const requiresClientCredentials = provider === 'EFI_GERENCIANET';
  const supportsCertificate =
    provider === 'EFI_GERENCIANET' || provider === 'PAGSEGURO' || provider === 'CUSTOM_API';
  const isAsaas = provider === 'ASAAS';
  const isCustomApi = provider === 'CUSTOM_API';

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900">Gateways Pix Multi-Tenant</h2>
          <p className="text-sm text-slate-600">
            Configure provedores nativos ou APIs Pix customizadas com chaves e certificados criptografados e validação em R$ 1,00.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleDownloadAuditReport()}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-4 h-4" />
            Baixar Relatório (.md)
          </button>
          {gateways.length < 8 && (
            <button
              type="button"
              onClick={openCreate}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-4 h-4" />
              Adicionar Gateway ({gateways.length}/8)
            </button>
          )}
        </div>
      </div>

      <SupportBanner kind="gateway" />

      {/* Tenant Webhook URL Banner */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-slate-900">
            Webhook Exclusivo do Seu Workspace (Multi-Tenant)
          </p>
          <p className="mt-1 text-xs font-mono text-slate-600 break-all">
            POST {origin}/api/webhooks/pix/{tenant.id}/&lt;PROVEDOR&gt;
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            Cole a URL específica do seu provedor no painel do gateway para conciliação automática ao confirmar o Pix.
          </p>
        </div>
        <button
          type="button"
          onClick={() =>
            copyText(
              'base-webhook',
              `${origin}/api/webhooks/pix/${tenant.id}/MERCADO_PAGO`,
              'Modelo de URL de Webhook copiado!',
            )
          }
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
        >
          {copiedKey === 'base-webhook' ? (
            <Check className="w-3.5 h-3.5 text-emerald-600" />
          ) : (
            <Copy className="w-3.5 h-3.5" />
          )}
          {copiedKey === 'base-webhook' ? 'Copiado' : 'Copiar Exemplo'}
        </button>
      </div>

      {/* Mercado Pago OAuth Connected Accounts */}
      {(() => {
        const mpGateway = gateways.find((g) => g.provider === 'MERCADO_PAGO');
        const isOAuthConnected = Boolean(
          mpGateway?.connectionMode === 'OAUTH' ||
            (mpGateway?.modoConexao !== 'manual' && mpGateway?.oauthConnected),
        );
        const status =
          mpGateway?.connectionStatus ||
          (isOAuthConnected
            ? mpGateway?.sandbox
              ? 'SANDBOX'
              : mpGateway?.isTokenExpired
                ? 'TOKEN_EXPIRED'
                : 'PRODUCTION_CONNECTED'
            : mpGateway?.active && mpGateway?.hasApiKey && !mpGateway?.sandbox
              ? 'PRODUCTION_CONNECTED'
              : 'DISCONNECTED');
        const effectiveMode =
          mpGateway?.connectionMode ||
          (isOAuthConnected
            ? 'OAUTH'
            : mpGateway?.hasApiKey
              ? 'MANUAL'
              : 'NONE');
        const statusBadge =
          status === 'PRODUCTION_CONNECTED'
            ? {
                text:
                  effectiveMode === 'OAUTH'
                    ? 'Conectado via Zero Config (OAuth)'
                    : 'Conectado via Token Manual',
                cls: 'bg-emerald-500 text-white',
              }
            : status === 'TOKEN_EXPIRED'
              ? { text: 'Token Expirado · Reconectar', cls: 'bg-red-600 text-white' }
              : status === 'SANDBOX'
                ? { text: 'Modo Sandbox', cls: 'bg-amber-500 text-slate-950' }
                : { text: 'Desconectado', cls: 'bg-slate-700 text-slate-200' };

        return (
          <div className="bg-gradient-to-r from-blue-950 to-indigo-950 text-white rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-blue-700 text-white rounded-full">
                  Zero Config
                </span>
                <span className={`px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded-full ${statusBadge.cls}`}>
                  {statusBadge.text}
                </span>
                <h3 className="font-display text-sm font-bold">
                  Conexão Direta Mercado Pago (OAuth)
                </h3>
              </div>
              <p className="text-xs text-blue-200 max-w-xl">
                Conecte sua conta do Mercado Pago em 1 clique. Os pagamentos Pix caem direto na sua conta com renovação automática de token.
              </p>
              {isOAuthConnected ? (
                <p className="text-xs font-mono text-emerald-300 pt-1">
                  ✓ OAuth Conectado: <strong>{mpGateway?.oauthUserNickname || 'Conta Autorizada'}</strong>
                  {mpGateway?.hasRefreshToken ? ' · Auto-renovação ativa' : ''}
                  {mpGateway?.oauthTokenExpiresAt
                    ? ` · Expira em ${new Date(mpGateway.oauthTokenExpiresAt).toLocaleDateString('pt-BR')}`
                    : ''}
                </p>
              ) : status === 'PRODUCTION_CONNECTED' ? (
                <p className="text-xs font-mono text-emerald-300 pt-1">
                  ✓ Conectado em Produção via Token Manual
                </p>
              ) : (
                <p className="text-xs text-blue-300/80 pt-1">
                  Nenhuma credencial de Produção conectada no momento.
                </p>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {mpGateway && status === 'PRODUCTION_CONNECTED' && (
                <button
                  type="button"
                  disabled={busyId === mpGateway.id}
                  onClick={() => void handleVerifyConnection(mpGateway)}
                  className="px-3 py-2 text-xs font-semibold text-blue-100 border border-blue-400/40 hover:bg-blue-900/50 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  Validar Token
                </button>
              )}
              {isOAuthConnected ? (
                <button
                  type="button"
                  onClick={() => handleDisconnectMercadoPagoOAuth()}
                  className="px-4 py-2 text-xs font-semibold text-red-700 bg-white hover:bg-red-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  Desconectar Conta
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleConnectMercadoPagoOAuth()}
                  disabled={connectingOAuth !== null}
                  className="px-4 py-2 text-xs font-semibold text-blue-950 bg-white hover:bg-blue-50 disabled:opacity-60 rounded-lg transition-colors whitespace-nowrap shrink-0 shadow"
                >
                  {connectingOAuth === 'MERCADO_PAGO' ? 'Redirecionando...' : 'Conectar Mercado Pago'}
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {/* PagBank OAuth Connected Accounts */}
      {(() => {
        const pbkGateway = gateways.find((g) => g.provider === 'PAGBANK');
        const isOAuthConnected = Boolean(
          pbkGateway?.connectionMode === 'OAUTH' ||
            (pbkGateway?.modoConexao !== 'manual' && pbkGateway?.oauthConnected),
        );
        const status =
          pbkGateway?.connectionStatus ||
          (isOAuthConnected
            ? pbkGateway?.sandbox
              ? 'SANDBOX'
              : pbkGateway?.isTokenExpired
                ? 'TOKEN_EXPIRED'
                : 'PRODUCTION_CONNECTED'
            : pbkGateway?.active && pbkGateway?.hasApiKey && !pbkGateway?.sandbox
              ? 'PRODUCTION_CONNECTED'
              : 'DISCONNECTED');
        const effectiveMode =
          pbkGateway?.connectionMode ||
          (isOAuthConnected
            ? 'OAUTH'
            : pbkGateway?.hasApiKey
              ? 'MANUAL'
              : 'NONE');
        const statusBadge =
          status === 'PRODUCTION_CONNECTED'
            ? {
                text:
                  effectiveMode === 'OAUTH'
                    ? 'Conectado via Zero Config (OAuth)'
                    : 'Conectado via Token Manual',
                cls: 'bg-emerald-500 text-white',
              }
            : status === 'TOKEN_EXPIRED'
              ? { text: 'Token Expirado · Reconectar', cls: 'bg-red-600 text-white' }
              : status === 'SANDBOX'
                ? { text: 'Modo Sandbox', cls: 'bg-amber-400 text-slate-950' }
                : { text: 'Desconectado', cls: 'bg-slate-700 text-slate-200' };

        return (
          <div className="bg-gradient-to-r from-amber-950 to-orange-950 text-white rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-amber-600 text-white rounded-full">
                  Zero Config
                </span>
                <span className={`px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded-full ${statusBadge.cls}`}>
                  {statusBadge.text}
                </span>
                <h3 className="font-display text-sm font-bold">
                  Conexão Direta PagBank (OAuth)
                </h3>
              </div>
              <p className="text-xs text-amber-200 max-w-xl">
                Conecte sua conta PagBank em 1 clique. Pix direto na sua conta com renovação automática de token e verificação de pagamento na API PagBank.
              </p>
              {isOAuthConnected ? (
                <p className="text-xs font-mono text-emerald-300 pt-1">
                  ✓ OAuth Conectado: <strong>{pbkGateway?.oauthUserNickname || 'Conta PagBank Autorizada'}</strong>
                  {pbkGateway?.hasRefreshToken ? ' · Auto-renovação ativa' : ''}
                  {pbkGateway?.oauthTokenExpiresAt
                    ? ` · Expira em ${new Date(pbkGateway.oauthTokenExpiresAt).toLocaleDateString('pt-BR')}`
                    : ''}
                </p>
              ) : status === 'PRODUCTION_CONNECTED' ? (
                <p className="text-xs font-mono text-emerald-300 pt-1">
                  ✓ Conectado em Produção via Token Manual
                </p>
              ) : (
                <p className="text-xs text-amber-200/80 pt-1">
                  Nenhuma credencial de Produção conectada no momento.
                </p>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {pbkGateway && status === 'PRODUCTION_CONNECTED' && (
                <button
                  type="button"
                  disabled={busyId === pbkGateway.id}
                  onClick={() => void handleVerifyConnection(pbkGateway)}
                  className="px-3 py-2 text-xs font-semibold text-amber-100 border border-amber-400/40 hover:bg-amber-900/50 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  Validar Token
                </button>
              )}
              {isOAuthConnected ? (
                <button
                  type="button"
                  onClick={() => handleDisconnectPagBankOAuth()}
                  className="px-4 py-2 text-xs font-semibold text-red-700 bg-white hover:bg-red-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  Desconectar PagBank
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleConnectPagBankOAuth()}
                  disabled={connectingOAuth !== null}
                  className="px-4 py-2 text-xs font-semibold text-amber-950 bg-white hover:bg-amber-50 disabled:opacity-60 rounded-lg transition-colors whitespace-nowrap shrink-0 shadow"
                >
                  {connectingOAuth === 'PAGBANK' ? 'Redirecionando...' : 'Conectar PagBank'}
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {loading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {[1, 2].map((n) => (
            <div key={n} className="h-44 bg-white border border-slate-200 rounded-xl animate-pulse" />
          ))}
        </div>
      ) : gateways.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center space-y-3">
          <p className="text-sm font-medium text-slate-900">Nenhum gateway Pix configurado</p>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Adicione Mercado Pago, Asaas, Efí, PagSeguro, OpenPix, Stripe Pix, PushinPay ou uma API Customizada.
          </p>
          <button
            type="button"
            onClick={openCreate}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg"
          >
            <Plus className="w-4 h-4" />
            Configurar Primeiro Gateway
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          {gateways.map((gtw) => {
            const fullWebhookUrl = `${origin}${gtw.webhookPath}`;
            const isConfirmingDelete = confirmDeleteId === gtw.id;

            return (
              <article
                key={gtw.id}
                className="bg-white border border-slate-200 rounded-xl p-6 flex flex-col justify-between gap-4"
              >
                <div className="space-y-2.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="font-display text-base font-semibold text-slate-900 truncate">
                        {gtw.label}
                      </h3>
                      <p className="text-xs text-slate-500">
                        {gtw.providerName} ·{' '}
                        {gtw.connectionMode === 'OAUTH'
                          ? 'Zero Config (OAuth)'
                          : gtw.connectionMode === 'MANUAL'
                            ? 'Token Manual'
                            : 'Sem credenciais reais'}
                        {gtw.hasCertificate ? ' · Certificado .p12/PEM' : ''}
                        {gtw.provider === 'ASAAS' && gtw.fallbackCpfCnpj
                          ? ' · CPF Contingência Ativo'
                          : ''}
                      </p>
                    </div>
                    {gtw.connectionStatus === 'PRODUCTION_CONNECTED' ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-700 whitespace-nowrap shrink-0">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Modo Produção (Real)
                      </span>
                    ) : gtw.connectionStatus === 'TOKEN_EXPIRED' ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-red-50 border border-red-200 text-xs font-semibold text-red-700 whitespace-nowrap shrink-0">
                        <ShieldAlert className="w-3.5 h-3.5" />
                        Token Expirado
                      </span>
                    ) : gtw.connectionStatus === 'SANDBOX' ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-50 border border-amber-200 text-xs font-semibold text-amber-800 whitespace-nowrap shrink-0">
                        Modo Sandbox
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 border border-slate-200 text-xs font-medium text-slate-600 whitespace-nowrap shrink-0">
                        <XCircle className="w-3.5 h-3.5" />
                        Desconectado
                      </span>
                    )}
                  </div>

                  <p className="text-xs text-slate-600">{gtw.providerDescription}</p>

                  <div className="pt-1 text-xs font-mono text-slate-500 space-y-1">
                    <p>
                      Credencial:{' '}
                      {gtw.oauthConnected
                        ? `OAuth (${gtw.oauthUserNickname || 'Conectado'})`
                        : gtw.hasApiKey
                          ? gtw.apiKeyMasked
                          : 'Não informada'}{' '}
                      · Webhook Secret: {gtw.hasWebhookSecret ? gtw.webhookSecretMasked : 'Opcional'}
                    </p>
                    {gtw.customApiUrl && (
                      <p className="truncate text-slate-600">API: {gtw.customApiUrl}</p>
                    )}
                    <p className="truncate text-slate-500">Webhook: {fullWebhookUrl}</p>
                  </div>
                </div>

                {isConfirmingDelete ? (
                  <div className="pt-4 border-t border-slate-100 flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-red-700">
                      Remover este gateway?
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg"
                      >
                        Cancelar
                      </button>
                      <button
                        type="button"
                        disabled={busyId === gtw.id}
                        onClick={() => handleDeleteGateway(gtw)}
                        className="px-3 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg disabled:opacity-50"
                      >
                        Confirmar Remoção
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={busyId === gtw.id}
                        onClick={() => handleTestPix(gtw)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                      >
                        <QrCode className="w-3.5 h-3.5" />
                        {busyId === gtw.id ? 'Gerando...' : 'Testar Pix (R$ 1,00)'}
                      </button>
                      {!gtw.sandbox && gtw.connectionMode !== 'NONE' && (
                        <button
                          type="button"
                          disabled={busyId === gtw.id}
                          onClick={() => void handleVerifyConnection(gtw)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-700 bg-emerald-50 hover:bg-emerald-100 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${busyId === gtw.id ? 'animate-spin' : ''}`} />
                          Validar Conexão
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          copyText(
                            gtw.id,
                            fullWebhookUrl,
                            `URL de Webhook do ${gtw.label} copiada!`,
                          )
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
                      >
                        {copiedKey === gtw.id ? (
                          <Check className="w-3.5 h-3.5 text-emerald-600" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        {copiedKey === gtw.id ? 'Copiado' : 'Copiar Webhook'}
                      </button>
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => openEdit(gtw)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 rounded-lg transition-colors whitespace-nowrap shrink-0"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        Configurar
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(gtw.id)}
                        className="p-1.5 text-slate-500 hover:text-red-700 hover:bg-red-50 rounded-lg transition-colors"
                        aria-label={`Remover ${gtw.label}`}
                        title="Remover gateway"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50">
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-2xl bg-white border border-slate-200 rounded-xl overflow-hidden max-h-[92vh] flex flex-col"
          >
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="font-display text-base font-semibold text-slate-900">
                  {editing ? `Configurar ${editing.providerName}` : 'Adicionar Gateway Pix'}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Todas as credenciais e certificados são criptografados com AES-256-GCM no servidor.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg"
                aria-label="Fechar"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="p-6 space-y-4 overflow-y-auto">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Provedor</label>
                  <select
                    disabled={Boolean(editing)}
                    value={provider}
                    onChange={(e) => {
                      const next = e.target.value as PixProvider;
                      setProvider(next);
                      const meta = supportedProviders.find((p) => p.provider === next);
                      if (meta) setLabel(meta.name);
                    }}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white disabled:bg-slate-50"
                  >
                    {(editing
                      ? supportedProviders
                      : availableToCreate.length > 0
                        ? availableToCreate
                        : supportedProviders
                    ).map((p) => (
                      <option key={p.provider} value={p.provider}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-[11px] text-slate-500">
                    Escolha um provedor nativo ou &ldquo;API Customizada&rdquo; para endpoints próprios.
                  </p>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Nome de Identificação
                  </label>
                  <input
                    type="text"
                    required
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder="Ex: Mercado Pago Principal"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                  <p className="mt-1 text-[11px] text-slate-500">
                    Nome interno exibido ao gerar cobranças Pix de clientes.
                  </p>
                </div>
              </div>

              {/* Tenant Webhook Preview */}
              <div className="p-3 bg-slate-50 rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-[11px] font-semibold text-slate-700">
                    URL de Webhook para configurar neste gateway:
                  </p>
                  <p className="text-xs font-mono text-slate-600 break-all">{modalWebhookUrl}</p>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    copyText('modal-webhook', modalWebhookUrl, 'URL de Webhook copiada!')
                  }
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-md whitespace-nowrap shrink-0"
                >
                  {copiedKey === 'modal-webhook' ? (
                    <Check className="w-3.5 h-3.5" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  Copiar
                </button>
              </div>

              {editing &&
                (editing.provider === 'MERCADO_PAGO' || editing.provider === 'PAGBANK') &&
                (editing.modoConexao === 'oauth' || editing.oauthConnected) && (
                  <div className="p-3 rounded-lg bg-blue-50 border border-blue-200 text-xs text-blue-900">
                    Este gateway está conectado atualmente via <strong>Zero Configuração (OAuth)</strong>.
                    Caso preencha um novo <strong>Access Token</strong> manual abaixo e salve, o modo
                    será alternado para <strong>Token Manual</strong> e as credenciais OAuth serão
                    desvinculadas com segurança.
                  </div>
                )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Access Token / API Key (AES-256-GCM)
                  </label>
                  <input
                    type="password"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder="Chave secreta / Token Bearer"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                  />
                  <p className="mt-1 text-[11px] text-slate-500">
                    Obrigatória em modo Produção (exceto Efí que usa Client ID + Secret, ou conexão Zero Config).
                  </p>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Chave Pix Recebedora (opcional)
                  </label>
                  <input
                    type="text"
                    value={pixKey}
                    onChange={(e) => setPixKey(e.target.value)}
                    placeholder="EVP, CNPJ, e-mail ou +55..."
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                  />
                  <p className="mt-1 text-[11px] text-slate-500">
                    Chave Pix vinculada à conta para referência ou APIs que a exigem no payload.
                  </p>
                </div>
              </div>

              {requiresClientCredentials && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Client ID (Efí / Gerencianet)
                    </label>
                    <input
                      type="text"
                      value={clientId}
                      onChange={(e) => setClientId(e.target.value)}
                      placeholder="Client_Id_..."
                      className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Client Secret (Efí / Gerencianet)
                    </label>
                    <input
                      type="password"
                      value={clientSecret}
                      onChange={(e) => setClientSecret(e.target.value)}
                      placeholder="Client_Secret_..."
                      className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Webhook Secret (validação de assinatura)
                </label>
                <input
                  type="password"
                  value={webhookSecret}
                  onChange={(e) => setWebhookSecret(e.target.value)}
                  placeholder="Segredo enviado em x-webhook-secret / x-asaas-access-token"
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  Quando preenchido em Produção, webhooks sem este segredo válido são rejeitados.
                </p>
              </div>

              {/* Asaas Contingência CPF/CNPJ */}
              {isAsaas && (
                <div className="pt-3 border-t border-slate-100 space-y-2">
                  <label className="block text-xs font-medium text-slate-700">
                    CPF/CNPJ de Contingência (Asaas)
                  </label>
                  <input
                    type="text"
                    value={fallbackCpfCnpj}
                    onChange={(e) => setFallbackCpfCnpj(e.target.value)}
                    placeholder="Somente números (11 dígitos CPF ou 14 CNPJ)"
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                  />
                  <p className="text-[11px] text-slate-500">
                    O Asaas exige CPF/CNPJ do pagador para emitir Pix. Se o cliente importado não
                    tiver CPF/CNPJ cadastrado, o sistema usará este documento de contingência.
                  </p>
                </div>
              )}

              {/* Certificado Digital .p12 / .pem */}
              {supportsCertificate && (
                <div className="pt-3 border-t border-slate-100 space-y-3">
                  <div>
                    <p className="text-xs font-semibold text-slate-900">
                      Certificado Digital mTLS (.p12 / .pfx / .pem)
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Obrigatório para Efí (Gerencianet) em produção. O arquivo é convertido e criptografado antes de salvar.
                    </p>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="inline-flex items-center gap-2 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer transition-colors">
                        <Upload className="w-3.5 h-3.5" />
                        <span>Selecionar .p12 / .pfx / .pem</span>
                        <input
                          type="file"
                          accept=".p12,.pfx,.pem,.crt"
                          onChange={handleCertificateUpload}
                          className="sr-only"
                        />
                      </label>
                      {certificateFileName && (
                        <p className="mt-1.5 text-[11px] font-mono text-emerald-700 truncate">
                          {certificateFileName}
                        </p>
                      )}
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Senha do Certificado (se houver)
                      </label>
                      <input
                        type="password"
                        value={certificatePassword}
                        onChange={(e) => setCertificatePassword(e.target.value)}
                        placeholder="••••••••"
                        className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* API Customizada */}
              {isCustomApi && (
                <div className="pt-3 border-t border-slate-100 space-y-3">
                  <div>
                    <p className="text-xs font-semibold text-slate-900">
                      Endpoint e Mapeamento JSON da API Pix Customizada
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Envia POST JSON com valor, txid e notificationUrl, e lê o Copia e Cola da resposta.
                    </p>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      URL HTTPS de Criação de Cobrança Pix
                    </label>
                    <input
                      type="url"
                      value={customApiUrl}
                      onChange={(e) => setCustomApiUrl(e.target.value)}
                      placeholder="https://api.seugateway.com/v1/pix/charges"
                      className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Caminho JSON do Pix Copia e Cola
                      </label>
                      <input
                        type="text"
                        value={customBrCodePath}
                        onChange={(e) => setCustomBrCodePath(e.target.value)}
                        placeholder="ex: data.pix_copia_cola"
                        className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Caminho JSON do TXID
                      </label>
                      <input
                        type="text"
                        value={customTxidPath}
                        onChange={(e) => setCustomTxidPath(e.target.value)}
                        placeholder="ex: data.txid"
                        className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                      />
                    </div>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap gap-6 pt-2 border-t border-slate-100">
                <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={sandbox}
                    onChange={(e) => setSandbox(e.target.checked)}
                    className="w-4 h-4 rounded border-slate-300 text-blue-700"
                  />
                  Modo Sandbox (emite QR Code simulado sem cobrar API real)
                </label>
                <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={active}
                    onChange={(e) => setActive(e.target.checked)}
                    className="w-4 h-4 rounded border-slate-300 text-blue-700"
                  />
                  Gateway Ativo (padrão para cobranças)
                </label>
              </div>

              {modalError && (
                <div className="flex items-start gap-2 p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-800">
                  <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{modalError}</span>
                </div>
              )}

              <div className="flex justify-end gap-3 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg whitespace-nowrap shrink-0"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  {saving ? 'Salvando...' : 'Salvar Gateway'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <PixModal
        open={Boolean(testPixData)}
        charge={testPixData?.charge || null}
        title={testPixData ? `Teste Pix — ${testPixData.gatewayLabel}` : 'Teste Pix'}
        subtitle="Validação de R$ 1,00"
        onClose={() => setTestPixData(null)}
        onPaymentConfirmed={() => {
          onNotify('success', 'Webhook de teste Pix R$ 1,00 confirmado com sucesso!');
        }}
      />
    </div>
  );
}
