import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  Bot,
  Building2,
  CheckCircle2,
  Download,
  Info,
  Plus,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wrench,
} from 'lucide-react';
import { api } from '../lib/api';
import type { ServerItem, Tenant } from '../types';

interface WorkspaceSectionsPageProps {
  section: 'tools' | 'company' | 'my-plan' | 'about';
  tenant: Tenant;
  onTenantUpdated?: (next: Tenant) => void;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

export function WorkspaceSectionsPage({
  section,
  tenant,
  onTenantUpdated,
  onNotify,
}: WorkspaceSectionsPageProps) {
  const [servers, setServers] = useState<ServerItem[]>([]);
  const [selectedServerId, setSelectedServerId] = useState('');
  const [quickTestResult, setQuickTestResult] = useState<{
    username: string;
    password: string;
    serverUrl: string;
    expiresAt: string;
  } | null>(null);
  const [runningQuickTest, setRunningQuickTest] = useState(false);
  const [exportingCsv, setExportingCsv] = useState(false);

  const [companyName, setCompanyName] = useState(tenant.name);
  const [autoBlockAfterDays, setAutoBlockAfterDays] = useState(tenant.autoBlockAfterDays ?? 0);
  const [savingCompany, setSavingCompany] = useState(false);

  const [aiNumbers, setAiNumbers] = useState<string[]>(tenant.aiSupportNumbers || []);
  const [newAiNumber, setNewAiNumber] = useState('');
  const [savingAiNumbers, setSavingAiNumbers] = useState(false);

  useEffect(() => {
    setAiNumbers(tenant.aiSupportNumbers || []);
  }, [tenant.aiSupportNumbers]);

  const loadServers = useCallback(async () => {
    try {
      const res = await api.getServers();
      const valid = res.items.filter((s): s is ServerItem => Boolean(s?.id));
      setServers(valid);
      if (valid.length > 0 && !selectedServerId) {
        setSelectedServerId(valid[0].id);
      }
    } catch {
      // ignore
    }
  }, [selectedServerId]);

  useEffect(() => {
    if (section === 'tools') {
      void loadServers();
    } else if (section === 'company' || section === 'my-plan') {
      api
        .getCompanySettings()
        .then((res) => {
          setCompanyName(res.tenant.name);
          setAutoBlockAfterDays(res.tenant.autoBlockAfterDays ?? 0);
          setAiNumbers(res.tenant.aiSupportNumbers || []);
          onTenantUpdated?.(res.tenant);
        })
        .catch(() => undefined);
    }
  }, [section, loadServers, onTenantUpdated]);

  const handleQuickTest = async () => {
    if (!selectedServerId) {
      onNotify('error', 'Cadastre ao menos um servidor primeiro.');
      return;
    }
    setRunningQuickTest(true);
    try {
      const res = await api.quickTestServer(selectedServerId);
      setQuickTestResult({
        username: res.username,
        password: res.password,
        serverUrl: res.serverUrl,
        expiresAt: res.expiresAt,
      });
      onNotify('success', 'Teste rápido gerado com sucesso!');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao gerar teste rápido.');
    } finally {
      setRunningQuickTest(false);
    }
  };

  const handleExportCsv = async () => {
    setExportingCsv(true);
    try {
      const res = await api.getCustomers({});
      const header = ['Nome', 'Usuario', 'WhatsApp', 'Status', 'Vencimento', 'Valor_BRL'];
      const rows = res.items.map((c) => [
        `"${(c.name || '').replace(/"/g, '""')}"`,
        `"${(c.username || '').replace(/"/g, '""')}"`,
        `"${(c.whatsapp || '').replace(/"/g, '""')}"`,
        c.status,
        c.expiresAt,
        c.planPriceCents ? (c.planPriceCents / 100).toFixed(2) : '0.00',
      ]);
      const csv = [header.join(','), ...rows.map((r) => r.join(','))].join('\n');
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `clientes-${tenant.slug}-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      onNotify('success', `${res.items.length} clientes exportados em CSV.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao exportar CSV.');
    } finally {
      setExportingCsv(false);
    }
  };

  const handleSaveCompany = async (e: FormEvent) => {
    e.preventDefault();
    setSavingCompany(true);
    try {
      const res = await api.updateCompanySettings({
        name: companyName.trim(),
        autoBlockAfterDays,
      });
      onTenantUpdated?.(res.tenant);
      onNotify('success', 'Dados da empresa e regra de auto-bloqueio salvos.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao atualizar empresa.');
    } finally {
      setSavingCompany(false);
    }
  };

  const persistAiNumbers = async (nextList: string[]) => {
    setSavingAiNumbers(true);
    try {
      const res = await api.updateCompanyAiSupportNumbers(nextList);
      setAiNumbers(res.tenant.aiSupportNumbers || []);
      onTenantUpdated?.(res.tenant);
      onNotify('success', 'Números do Suporte IA (Opção 5) atualizados com sucesso.');
      return true;
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao atualizar números de IA.');
      return false;
    } finally {
      setSavingAiNumbers(false);
    }
  };

  const handleAddAiNumber = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = newAiNumber.trim();
    if (!trimmed) return;
    const maxAllowed = Math.max(1, tenant.aiSupportMaxNumbers ?? 1);
    if (aiNumbers.length >= maxAllowed) {
      onNotify('error', `Você atingiu o limite máximo de ${maxAllowed} número(s) liberado(s).`);
      return;
    }
    const ok = await persistAiNumbers([...aiNumbers, trimmed]);
    if (ok) {
      setNewAiNumber('');
    }
  };

  const handleRemoveAiNumber = async (targetNumber: string) => {
    await persistAiNumbers(aiNumbers.filter((n) => n !== targetNumber));
  };

  const aiSupportCard = tenant.aiSupportEnabled ? (
    <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-center shrink-0">
            <Bot className="w-4 h-4 text-blue-700" />
          </div>
          <div>
            <h3 className="font-display text-base font-bold text-slate-900">
              Suporte Inteligente via WhatsApp (IA)
            </h3>
            <p className="text-xs text-slate-600 mt-0.5">
              Você pode cadastrar até{' '}
              <strong>{Math.max(1, tenant.aiSupportMaxNumbers ?? 1)} número(s)</strong> de WhatsApp
              para utilizar a <strong>Opção 5 ✨</strong> de suporte técnico e integração via IA.
            </p>
          </div>
        </div>
        <span className="px-2.5 py-1 text-xs font-mono font-semibold text-blue-800 bg-blue-50 border border-blue-200 rounded-md tabular-nums">
          {aiNumbers.length} / {Math.max(1, tenant.aiSupportMaxNumbers ?? 1)} número(s)
        </span>
      </div>

      <form onSubmit={handleAddAiNumber} className="flex flex-col sm:flex-row gap-2">
        <input
          type="tel"
          value={newAiNumber}
          onChange={(e) => setNewAiNumber(e.target.value)}
          disabled={
            savingAiNumbers ||
            aiNumbers.length >= Math.max(1, tenant.aiSupportMaxNumbers ?? 1)
          }
          placeholder="Ex: 5571999999999 (DDI + DDD + Número)"
          className="flex-1 px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg bg-white disabled:bg-slate-50"
        />
        <button
          type="submit"
          disabled={
            savingAiNumbers ||
            !newAiNumber.trim() ||
            aiNumbers.length >= Math.max(1, tenant.aiSupportMaxNumbers ?? 1)
          }
          className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50 shrink-0"
        >
          <Plus className="w-3.5 h-3.5" />
          {savingAiNumbers ? 'Salvando...' : 'Adicionar Número'}
        </button>
      </form>

      {aiNumbers.length === 0 ? (
        <p className="text-xs text-slate-500">
          Nenhum número autorizado cadastrado ainda. Adicione seu WhatsApp acima para liberar o uso
          da Opção 5 ✨.
        </p>
      ) : (
        <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
          {aiNumbers.map((num) => (
            <div
              key={num}
              className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs"
            >
              <span className="font-mono font-medium text-slate-800">+{num}</span>
              <button
                type="button"
                disabled={savingAiNumbers}
                onClick={() => void handleRemoveAiNumber(num)}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50 rounded-md disabled:opacity-50"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Remover
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  ) : null;

  if (section === 'tools') {
    return (
      <div className="space-y-6 max-w-4xl">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900">
            Utilidades · Gerador de Teste Rápido & Exportação
          </h2>
          <p className="text-sm text-slate-600">
            Gere acessos temporários instantâneos nos servidores integrados ou exporte sua base em
            planilha CSV.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
            <div className="flex items-center gap-2">
              <Sparkles className="w-5 h-5 text-blue-700" />
              <h3 className="font-display text-base font-bold text-slate-900">
                Gerador de Teste Rápido
              </h3>
            </div>
            <p className="text-xs text-slate-600">
              Cria usuário e senha temporários diretamente no painel conectado selecionado abaixo.
            </p>
            <select
              value={selectedServerId}
              onChange={(e) => setSelectedServerId(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
            >
              {servers.length === 0 ? (
                <option value="">Nenhum servidor disponível</option>
              ) : (
                servers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.integrationMode})
                  </option>
                ))
              )}
            </select>

            <button
              type="button"
              disabled={runningQuickTest || servers.length === 0}
              onClick={() => void handleQuickTest()}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50"
            >
              <Wrench className="w-4 h-4" />
              {runningQuickTest ? 'Gerando no painel...' : 'Gerar Teste Rápido'}
            </button>

            {quickTestResult && (
              <div className="p-4 rounded-lg bg-emerald-50 border border-emerald-200 text-xs space-y-1 font-mono text-emerald-900">
                <div>
                  <strong>Usuário:</strong> {quickTestResult.username}
                </div>
                <div>
                  <strong>Senha:</strong> {quickTestResult.password}
                </div>
                <div>
                  <strong>Validade:</strong>{' '}
                  {new Date(quickTestResult.expiresAt).toLocaleString('pt-BR')}
                </div>
              </div>
            )}
          </section>

          <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
            <div className="flex items-center gap-2">
              <Download className="w-5 h-5 text-emerald-700" />
              <h3 className="font-display text-base font-bold text-slate-900">
                Exportar Clientes (CSV)
              </h3>
            </div>
            <p className="text-xs text-slate-600">
              Baixa todos os clientes ativos, expirando, vencidos e bloqueados com WhatsApp e data
              de vencimento para backup externo.
            </p>
            <button
              type="button"
              disabled={exportingCsv}
              onClick={() => void handleExportCsv()}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg disabled:opacity-50"
            >
              <Download className="w-4 h-4" />
              {exportingCsv ? 'Gerando CSV...' : 'Baixar Planilha CSV'}
            </button>
          </section>
        </div>
      </div>
    );
  }

  if (section === 'company') {
    return (
      <div className="space-y-6 max-w-2xl">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900">Minha Empresa</h2>
          <p className="text-sm text-slate-600">
            Configure a identificação do workspace e a política automática de bloqueio por
            inadimplência.
          </p>
        </div>

        <form
          onSubmit={handleSaveCompany}
          className="bg-white border border-slate-200 rounded-xl p-6 space-y-5"
        >
          <div className="flex items-center gap-2 text-xs font-mono text-slate-500">
            <Building2 className="w-4 h-4 text-blue-700" />
            <span>ID do Tenant: {tenant.id}</span>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Nome da Empresa / Marca (exibido no Checkout PIX)
            </label>
            <input
              type="text"
              required
              value={companyName}
              onChange={(e) => setCompanyName(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Bloqueio Automático no Painel após Vencimento (dias)
            </label>
            <input
              type="number"
              min={0}
              max={60}
              value={autoBlockAfterDays}
              onChange={(e) => {
                const parsed = Number.parseInt(e.target.value, 10);
                setAutoBlockAfterDays(Number.isNaN(parsed) ? 0 : Math.max(0, Math.min(60, parsed)));
              }}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
            />
            <p className="mt-1 text-xs text-slate-500">
              Use <strong>0</strong> para desativar o bloqueio automático ou defina ex.:{' '}
              <strong>3</strong> para bloquear automaticamente no painel externo após 3 dias em
              aberto na régua.
            </p>
          </div>

          <div className="flex justify-end pt-3 border-t border-slate-100">
            <button
              type="submit"
              disabled={savingCompany}
              className="inline-flex items-center gap-2 px-5 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50"
            >
              <Save className="w-4 h-4" />
              {savingCompany ? 'Salvando...' : 'Salvar Empresa'}
            </button>
          </div>
        </form>

        {aiSupportCard || (
          <div className="px-4 py-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-500">
            Suporte Inteligente via WhatsApp (IA): recurso não habilitado pelo administrador para esta conta.
          </div>
        )}
      </div>
    );
  }

  if (section === 'my-plan') {
    return (
      <div className="space-y-6 max-w-3xl">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900">Meu Plano</h2>
          <p className="text-sm text-slate-600">
            Detalhes da sua assinatura PainelSync, franquias de servidores e clientes.
          </p>
        </div>

        <div className="bg-white border border-slate-200 border-t-4 border-t-blue-600 rounded-xl p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <p className="text-xs font-medium text-slate-500 uppercase">Plano Atual</p>
              <h3 className="font-display text-2xl font-bold text-slate-900 mt-0.5">
                {tenant.planType}
              </h3>
            </div>
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700">
              <CheckCircle2 className="w-4 h-4" />
              {tenant.subscriptionStatus}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-4 border-t border-slate-100 text-sm tabular-nums">
            <div>
              <p className="text-xs text-slate-500">Limite de Servidores</p>
              <p className="font-semibold text-slate-900">{tenant.maxServers} servidores</p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Limite de Clientes</p>
              <p className="font-semibold text-slate-900">{tenant.maxClients} clientes</p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Vencimento do Plano</p>
              <p className="font-semibold text-slate-900">
                {new Date(tenant.expiresAt).toLocaleDateString('pt-BR')}
              </p>
            </div>
          </div>
        </div>

        {aiSupportCard}
      </div>
    );
  }

  // About
  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <h2 className="font-display text-xl font-bold text-slate-900">Sobre o Sistema</h2>
        <p className="text-sm text-slate-600">
          PainelSync — Orquestrador Multi-Tenant de Assinaturas, Finanças, Loja e WhatsApp.
        </p>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-4 text-sm text-slate-700">
        <div className="flex items-center gap-2 font-semibold text-slate-900">
          <Info className="w-5 h-5 text-blue-700" />
          <span>Recursos Integrados</span>
        </div>
        <ul className="space-y-2 text-xs text-slate-600 list-disc pl-5">
          <li>Conexão universal via REST API ou Sessão Web autenticada com proteção de rede.</li>
          <li>Régua automática em 5 estágios (D-3, D-1, D-0, D+1 e D+3) com intervalo anti-banimento.</li>
          <li>Checkout público PIX (/pagar/:token) com QR Code, Copia e Cola e conciliação automática.</li>
          <li>Chatbot WhatsApp nativo (Baileys) para renovação, dados de acesso, teste grátis e atendimento humano.</li>
          <li>Loja digital integrada com estoque de vouchers, geração dinâmica e entrega no WhatsApp.</li>
        </ul>
        <div className="pt-3 border-t border-slate-100 flex items-center gap-2 text-xs text-slate-500">
          <ShieldCheck className="w-4 h-4 text-emerald-600" />
          <span>Credenciais criptografadas em repouso com AES-256-GCM e chave mestra persistente.</span>
        </div>
      </div>
    </div>
  );
}
