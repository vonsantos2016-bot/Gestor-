import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  BellRing,
  Bot,
  CheckCircle2,
  Copy,
  Play,
  RefreshCw,
  Save,
  XCircle,
} from 'lucide-react';
import { api } from '../lib/api';
import type {
  CollectionSequenceResult,
  InvoiceItem,
  InvoiceStage,
  OperatorNotification,
} from '../types';

interface WhatsappPageProps {
  mode?: 'connection' | 'messages';
  tenantId: string;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

const STAGE_LABELS: Record<InvoiceStage, string> = {
  D_MINUS_3: 'Pré-vencimento (D-3)',
  D_MINUS_1: 'Pré-vencimento (D-1)',
  D_ZERO: 'Vence Hoje (D-0)',
  D_PLUS_1: 'Vencido Ontem (D+1)',
  D_PLUS_3: 'Vencido há 3 dias (D+3)',
  MANUAL: 'Cobrança Manual',
  WEBHOOK: 'Webhook Direto',
};

function formatBrl(cents: number): string {
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

export function WhatsappPage({ mode = 'connection', tenantId, onNotify }: WhatsappPageProps) {
  const [apiUrl, setApiUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [instanceName, setInstanceName] = useState('');
  const [active, setActive] = useState(false);
  const [autoCollectionEnabled, setAutoCollectionEnabled] = useState(true);
  const [billingMessageTemplate, setBillingMessageTemplate] = useState('');
  const [renewalReceiptTemplate, setRenewalReceiptTemplate] = useState('');
  const [reminderDaysBefore, setReminderDaysBefore] = useState(3);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [invoices, setInvoices] = useState<InvoiceItem[]>([]);
  const [invoiceStatusFilter, setInvoiceStatusFilter] = useState<string>('ALL');
  const [loadingInvoices, setLoadingInvoices] = useState(false);
  const [runningCron, setRunningCron] = useState(false);
  const [lastRunSummary, setLastRunSummary] = useState<CollectionSequenceResult | null>(null);

  const [supportAlerts, setSupportAlerts] = useState<OperatorNotification[]>([]);
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  const webhookUrl = `${window.location.origin}/api/webhooks/evolution/${tenantId}`;

  const loadInvoices = useCallback(
    async (statusFilter: string) => {
      setLoadingInvoices(true);
      try {
        const res = await api.getInvoices(statusFilter);
        setInvoices(res.items);
      } catch (err) {
        onNotify('error', err instanceof Error ? err.message : 'Erro ao carregar faturas.');
      } finally {
        setLoadingInvoices(false);
      }
    },
    [onNotify],
  );

  const loadAlerts = useCallback(async () => {
    try {
      const res = await api.getSupportAlerts();
      setSupportAlerts(res.items);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    Promise.all([api.getWhatsappConfig(), api.getInvoices('ALL'), api.getSupportAlerts()])
      .then(([cfgRes, invRes, alertRes]) => {
        if (!mounted) return;
        const c = cfgRes.config;
        setApiUrl(c.apiUrl || '');
        setApiKey(c.hasApiKey ? '••••••••' : '');
        setWebhookSecret(c.hasWebhookSecret ? '••••••••' : '');
        setInstanceName(c.instanceName || 'principal');
        setActive(c.active);
        setAutoCollectionEnabled(c.autoCollectionEnabled !== false);
        setBillingMessageTemplate(c.billingMessageTemplate);
        setRenewalReceiptTemplate(c.renewalReceiptTemplate || '');
        setReminderDaysBefore(c.reminderDaysBefore);
        setInvoices(invRes.items);
        setSupportAlerts(alertRes.items);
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

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await api.updateWhatsappConfig({
        apiUrl,
        apiKey,
        webhookSecret,
        instanceName,
        active,
        autoCollectionEnabled,
        billingMessageTemplate,
        renewalReceiptTemplate,
        reminderDaysBefore,
      });
      setApiUrl(res.config.apiUrl);
      setApiKey(res.config.hasApiKey ? '••••••••' : '');
      setWebhookSecret(res.config.hasWebhookSecret ? '••••••••' : '');
      onNotify('success', 'Configurações da Evolution API, Webhook e templates salvos.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Falha ao salvar configuração.');
    } finally {
      setSaving(false);
    }
  };

  const handleRunCollectionSequence = async () => {
    setRunningCron(true);
    try {
      const result = await api.runCollectionSequence();
      setLastRunSummary(result);
      await loadInvoices(invoiceStatusFilter);
      onNotify(
        'success',
        `Régua executada (${result.dispatchDateKey}): ${result.sentCount} fatura(s) gerada(s), ${result.skippedDuplicate} já enviada(s) hoje.`,
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao executar régua de cobrança.');
    } finally {
      setRunningCron(false);
    }
  };

  const handleResolveAlert = async (alertId: string) => {
    setResolvingId(alertId);
    try {
      await api.resolveSupportAlert(alertId, true);
      await loadAlerts();
      onNotify('success', 'Chamado atendido e bot reativado para este cliente.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao resolver chamado.');
    } finally {
      setResolvingId(null);
    }
  };

  const handleFilterChange = (nextFilter: string) => {
    setInvoiceStatusFilter(nextFilter);
    void loadInvoices(nextFilter);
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

  return (
    <div className="space-y-6 max-w-5xl">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900">
            {mode === 'messages'
              ? 'Mensagens, Régua Automática & Chatbot'
              : 'Conectar WhatsApp · Evolution API'}
          </h2>
          <p className="text-sm text-slate-600">
            Régua completa D-{reminderDaysBefore} / D-1 / D-0 / D+1 / D+3 com delay anti-banimento
            (8s–18s), link público de pagamento e chatbot de autoatendimento.
          </p>
        </div>
        {active ? (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 pt-1 whitespace-nowrap">
            <CheckCircle2 className="w-4 h-4" />
            Instância Ativa
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 pt-1 whitespace-nowrap">
            <XCircle className="w-4 h-4" />
            Desativada
          </span>
        )}
      </div>

      {/* Chatbot Webhook Box & Open Human Support Alerts */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <Bot className="w-5 h-5 text-blue-700 shrink-0 mt-0.5" />
            <div>
              <h3 className="font-display text-sm font-bold text-slate-900">
                Webhook do Chatbot de Autoatendimento (Evolution API)
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Configure este URL no evento <code className="font-mono">MESSAGES_UPSERT</code> da
                Evolution API. Opções automáticas: <strong>1</strong> Renovar/PIX,{' '}
                <strong>2</strong> Meus Dados, <strong>3</strong> Teste Grátis (30d),{' '}
                <strong>0</strong> Falar com Atendente (pausa 4h).
              </p>
            </div>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            readOnly
            value={webhookUrl}
            aria-label="URL do Webhook Evolution API"
            className="flex-1 px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg text-slate-700"
          />
          <button
            type="button"
            onClick={() => void handleCopy(webhookUrl, 'URL do webhook copiada!')}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg shrink-0"
          >
            <Copy className="w-3.5 h-3.5" />
            Copiar URL Webhook
          </button>
        </div>

        {openAlerts.length > 0 && (
          <div className="pt-3 border-t border-slate-100 space-y-2">
            <p className="text-xs font-semibold text-amber-800 flex items-center gap-1.5">
              <BellRing className="w-3.5 h-3.5" />
              Solicitações de Atendente Humano (Opção 0):
            </p>
            <div className="divide-y divide-amber-100 border border-amber-200 rounded-lg bg-amber-50/60">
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
      </section>

      <form
        onSubmit={handleSubmit}
        className="bg-white border border-slate-200 rounded-xl p-6 space-y-5"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              URL da Evolution API (HTTPS)
            </label>
            <input
              type="url"
              value={apiUrl}
              onChange={(e) => setApiUrl(e.target.value)}
              placeholder="https://evolution.seudominio.com"
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Nome da Instância
            </label>
            <input
              type="text"
              required
              value={instanceName}
              onChange={(e) => setInstanceName(e.target.value)}
              placeholder="atendimento-principal"
              className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Chave de API (AES-256-GCM)
            </label>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="Global API Key ou Token"
              className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Token/Segredo do Webhook (opcional)
            </label>
            <input
              type="password"
              value={webhookSecret}
              onChange={(e) => setWebhookSecret(e.target.value)}
              placeholder="Valida header apikey / Authorization"
              className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Dias de Antecedência (D-{reminderDaysBefore})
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

        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">
            Template da Mensagem de Cobrança Automática
          </label>
          <textarea
            rows={3}
            value={billingMessageTemplate}
            onChange={(e) => setBillingMessageTemplate(e.target.value)}
            className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
          />
          <p className="mt-1 text-xs text-slate-500 font-mono">
            Variáveis: {'{{nome}}'}, {'{{usuario}}'}, {'{{senha}}'}, {'{{servidor}}'},{' '}
            {'{{plano}}'}, {'{{valor}}'}, {'{{vencimento}}'}, {'{{dias}}'},{' '}
            {'{{pix_copia_cola}}'}, {'{{link_pagamento}}'}
          </p>
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">
            Template do Comprovante de Renovação (Enviado após Webhook Pix Pago)
          </label>
          <textarea
            rows={2}
            value={renewalReceiptTemplate}
            onChange={(e) => setRenewalReceiptTemplate(e.target.value)}
            className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
          />
          <p className="mt-1 text-xs text-slate-500 font-mono">
            Variáveis: {'{{nome}}'}, {'{{usuario}}'}, {'{{plano}}'}, {'{{valor}}'},{' '}
            {'{{vencimento}}'}, {'{{dias}}'}, {'{{txid}}'}
          </p>
        </div>

        <div className="space-y-2 pt-1">
          <label className="flex items-center gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={active}
              onChange={(e) => setActive(e.target.checked)}
              className="w-4 h-4 rounded border-slate-300 text-blue-700"
            />
            <span className="text-sm text-slate-700">
              Ativar integração Evolution API (envio de credenciais, cobranças, loja e chatbot)
            </span>
          </label>

          <label className="flex items-center gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={autoCollectionEnabled}
              onChange={(e) => setAutoCollectionEnabled(e.target.checked)}
              className="w-4 h-4 rounded border-slate-300 text-blue-700"
            />
            <span className="text-sm text-slate-700">
              Permitir disparos automáticos nos horários comerciais (D-{reminderDaysBefore}, D-1,
              D-0, D+1 e D+3)
            </span>
          </label>
        </div>

        <div className="pt-4 border-t border-slate-100 flex justify-end">
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 px-5 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors disabled:opacity-50"
          >
            <Save className="w-4 h-4" />
            {saving ? 'Salvando...' : 'Salvar Configuração'}
          </button>
        </div>
      </form>

      {/* Automated Collection Sequence & Invoices */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h3 className="font-display text-base font-bold text-slate-900">
              Régua de Cobrança & Faturas (Pix + WhatsApp)
            </h3>
            <p className="text-xs text-slate-600 mt-0.5">
              Avalia clientes em D-{reminderDaysBefore}, D-1, D-0, D+1 e D+3 com delay anti-banimento
              (8s–18s), gera o link público e acompanha o bloqueio/renovação automática.
            </p>
            <p className="text-xs text-slate-500 font-mono mt-1">
              Cron automático: 09:00, 14:00 e 18:00 (America/Sao_Paulo) · Endpoint: POST /api/cron/regua-cobranca
            </p>
          </div>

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
            <span>Ignoradas (já enviadas hoje): {lastRunSummary.skippedDuplicate}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
          <div className="flex flex-wrap items-center gap-1.5">
            {[
              { id: 'ALL', label: 'Todas' },
              { id: 'PENDING', label: 'Pendentes' },
              { id: 'PAID', label: 'Pagas' },
              { id: 'EXPIRED', label: 'Expiradas' },
            ].map((tab) => {
              const selected = invoiceStatusFilter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => handleFilterChange(tab.id)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                    selected
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => void loadInvoices(invoiceStatusFilter)}
            disabled={loadingInvoices}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingInvoices ? 'animate-spin' : ''}`} />
            Atualizar Faturas
          </button>
        </div>

        <div className="overflow-x-auto border border-slate-200 rounded-lg">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                <th className="py-2.5 px-3">Cliente · TXID</th>
                <th className="py-2.5 px-3">Estágio</th>
                <th className="py-2.5 px-3">Vencimento</th>
                <th className="py-2.5 px-3">Valor</th>
                <th className="py-2.5 px-3">Status</th>
                <th className="py-2.5 px-3">Orquestração</th>
                <th className="py-2.5 px-3 text-right">Ação</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {invoices.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-500">
                    Nenhuma fatura encontrada para este filtro.
                  </td>
                </tr>
              ) : (
                invoices.map((inv) => {
                  const statusColor =
                    inv.status === 'PAID'
                      ? 'text-emerald-700'
                      : inv.status === 'EXPIRED' || inv.status === 'CANCELED'
                        ? 'text-slate-500'
                        : 'text-amber-700';
                  const statusLabel =
                    inv.status === 'PAID'
                      ? 'Paga'
                      : inv.status === 'EXPIRED'
                        ? 'Expirada'
                        : inv.status === 'CANCELED'
                          ? 'Cancelada'
                          : 'Pendente';

                  return (
                    <tr key={inv.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-slate-900">{inv.customerName}</div>
                        <div className="font-mono text-[11px] text-slate-500">
                          {inv.txid} · {inv.planName || 'Mensal'}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-slate-700">
                        {STAGE_LABELS[inv.stage] || inv.stage}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-slate-600">
                        {new Date(inv.dueDate).toLocaleDateString('pt-BR')}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums font-medium text-slate-900">
                        {formatBrl(inv.amountCents)}
                      </td>
                      <td className={`py-2.5 px-3 font-semibold ${statusColor}`}>{statusLabel}</td>
                      <td className="py-2.5 px-3 text-slate-600">
                        <span>
                          {inv.remoteRenewed
                            ? 'Painel renovado'
                            : inv.status === 'PAID'
                              ? 'Renovação pendente'
                              : 'Aguardando pagamento'}
                        </span>
                        <span className="mx-1 text-slate-300">·</span>
                        <span>{inv.whatsappSent ? 'WhatsApp enviado' : 'Fila local'}</span>
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        {inv.brCode && inv.status === 'PENDING' && (
                          <button
                            type="button"
                            onClick={() => void handleCopy(inv.brCode, 'Código Pix copiado!')}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-md transition-colors"
                          >
                            <Copy className="w-3 h-3" />
                            Copiar Pix
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
