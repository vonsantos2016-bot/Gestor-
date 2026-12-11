import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  AlertTriangle,
  Ban,
  CalendarPlus,
  DownloadCloud,
  Edit3,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import type {
  CustomerItem,
  PixCharge,
  PlanItem,
  ServerItem,
  SyncJobProgress,
} from '../types';
import { AddCustomerModal, EditCustomerModal } from '../components/CustomerModals';
import { PixModal } from '../components/PixModal';
import { CustomerStatusLabel, formatDatePtBr } from '../components/StatusLabel';

interface CustomersPageProps {
  onNotify: (type: 'success' | 'error', message: string) => void;
}

const STATUS_TABS = [
  { key: 'ALL', label: 'Todos' },
  { key: 'ACTIVE', label: 'Ativos' },
  { key: 'EXPIRING', label: 'Expirando' },
  { key: 'EXPIRED', label: 'Expirados' },
  { key: 'BLOCKED', label: 'Bloqueados' },
  { key: 'PENDING_REVIEW', label: 'Revisão Pendente' },
];

interface TooltipActionButtonProps {
  label: string;
  tooltip: string;
  icon: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  className: string;
}

function TooltipActionButton({
  label,
  tooltip,
  icon,
  onClick,
  disabled,
  className,
}: TooltipActionButtonProps) {
  return (
    <div className="relative group/tip inline-flex">
      <button
        type="button"
        disabled={disabled}
        onClick={onClick}
        title={tooltip}
        aria-label={`${label}: ${tooltip}`}
        className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${className}`}
      >
        {icon}
        <span>{label}</span>
      </button>
      <div
        role="tooltip"
        className="pointer-events-none opacity-0 group-hover/tip:opacity-100 group-focus-within/tip:opacity-100 transition-opacity absolute bottom-full right-0 mb-1.5 z-30 w-56 px-2.5 py-1.5 rounded-md bg-slate-900 text-white text-[11px] leading-snug shadow-sm"
      >
        {tooltip}
      </div>
    </div>
  );
}

export function CustomersPage({ onNotify }: CustomersPageProps) {
  const [customers, setCustomers] = useState<CustomerItem[]>([]);
  const [servers, setServers] = useState<ServerItem[]>([]);
  const [plans, setPlans] = useState<PlanItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [page, setPage] = useState(1);
  const [totalCustomers, setTotalCustomers] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [busyId, setBusyId] = useState<string | null>(null);
  const activeLockRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  const [selectedSyncServerId, setSelectedSyncServerId] = useState('');
  const [syncAllJob, setSyncAllJob] = useState<SyncJobProgress | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);

  const [addOpen, setAddOpen] = useState(false);
  const [editCustomer, setEditCustomer] = useState<CustomerItem | null>(null);
  const [renewTarget, setRenewTarget] = useState<CustomerItem | null>(null);
  const [blockTarget, setBlockTarget] = useState<CustomerItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CustomerItem | null>(null);
  const [deleteError, setDeleteError] = useState<{ message: string; canForceLocal: boolean } | null>(
    null,
  );
  const [pixData, setPixData] = useState<{
    charge: PixCharge;
    customerName: string;
    planName: string;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Debounce search input (300ms) and reset to page 1 on filter change
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(search);
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  // Load servers & plans once on mount instead of re-fetching on every search/filter change
  useEffect(() => {
    let active = true;
    Promise.all([api.getServers(), api.getPlans()])
      .then(([srvRes, plnRes]) => {
        if (!active) return;
        const validServers = (srvRes.items || []).filter((s): s is ServerItem => Boolean(s?.id));
        setServers(validServers);
        setPlans(plnRes.items || []);
        if (validServers.length > 0) {
          setSelectedSyncServerId((prev) =>
            prev && validServers.some((s) => s.id === prev) ? prev : validServers[0].id,
          );
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const loadCustomers = useCallback(async () => {
    setLoading(true);
    try {
      const cusRes = await api.getCustomers({
        search: debouncedSearch,
        status: statusFilter === 'PENDING_REVIEW' ? 'ALL' : statusFilter,
        pendingReview: statusFilter === 'PENDING_REVIEW',
        page,
        limit: 50,
      });
      if (!mountedRef.current) return;
      setCustomers(cusRes.items || []);
      setTotalCustomers(cusRes.total ?? (cusRes.items || []).length);
      setTotalPages(cusRes.totalPages ?? 1);
    } catch (err) {
      if (mountedRef.current) {
        onNotify('error', err instanceof Error ? err.message : 'Erro ao carregar clientes.');
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [debouncedSearch, statusFilter, page, onNotify]);

  useEffect(() => {
    void loadCustomers();
  }, [loadCustomers]);

  const pollSyncUntilDone = useCallback(
    async (initialJob: SyncJobProgress) => {
      let currentJob = initialJob;
      setSyncAllJob(currentJob);
      setSyncingAll(true);
      try {
        while (
          mountedRef.current &&
          (currentJob.status === 'PENDING' || currentJob.status === 'RUNNING')
        ) {
          await new Promise((resolve) => setTimeout(resolve, document.hidden ? 2500 : 1200));
          if (!mountedRef.current) break;
          if (typeof document !== 'undefined' && document.hidden) continue;
          const poll = await api.getSyncStatus({ jobId: currentJob.jobId });
          if (!mountedRef.current || !poll.job) break;
          currentJob = poll.job;
          setSyncAllJob(currentJob);
          if (currentJob.status === 'COMPLETED' || currentJob.status === 'FAILED') {
            onNotify(currentJob.status === 'COMPLETED' ? 'success' : 'error', currentJob.summary);
            await loadCustomers();
            break;
          }
        }
      } finally {
        if (mountedRef.current) {
          setSyncingAll(false);
        }
      }
    },
    [loadCustomers, onNotify],
  );

  // Resume active sync progress bar if user navigates back while a sync job is running
  useEffect(() => {
    api
      .getSyncStatus()
      .then((res) => {
        if (!mountedRef.current || !res.job) return;
        if (res.status === 'syncing') {
          void pollSyncUntilDone(res.job);
        }
      })
      .catch(() => undefined);
  }, [pollSyncUntilDone]);

  const serverMap = useMemo(() => new Map(servers.map((s) => [s.id, s])), [servers]);
  const planMap = useMemo(() => new Map(plans.map((p) => [p.id, p])), [plans]);

  const handleSyncAllFromPanel = async () => {
    const targetServer =
      servers.find((s) => s.id === selectedSyncServerId) || servers[0];
    if (!targetServer) {
      onNotify('error', 'Cadastre ao menos um servidor para sincronizar clientes.');
      return;
    }

    setSyncingAll(true);
    try {
      const startRes = await api.syncServerAsync(targetServer.id);
      await pollSyncUntilDone(startRes.job);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao sincronizar do painel externo.');
      if (mountedRef.current) {
        setSyncingAll(false);
      }
    }
  };

  const handleSyncSingle = async (cus: CustomerItem) => {
    if (activeLockRef.current.has(cus.id)) return;
    activeLockRef.current.add(cus.id);
    setBusyId(cus.id);
    try {
      const res = await api.syncCustomer(cus.id);
      if (res.item) {
        setCustomers((prev) => prev.map((row) => (row.id === cus.id ? res.item : row)));
      }
      onNotify('success', res.log.summary);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao sincronizar cliente.');
    } finally {
      activeLockRef.current.delete(cus.id);
      setBusyId(null);
    }
  };

  const handleConfirmRenew = async () => {
    if (!renewTarget) return;
    const cus = renewTarget;
    if (activeLockRef.current.has(cus.id)) return;
    activeLockRef.current.add(cus.id);
    setBusyId(cus.id);
    try {
      const res = await api.renewCustomer(cus.id, 30);
      if (res.item) {
        setCustomers((prev) => prev.map((row) => (row.id === cus.id ? res.item : row)));
      }
      onNotify('success', res.log.summary);
      setRenewTarget(null);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao renovar cliente.');
    } finally {
      activeLockRef.current.delete(cus.id);
      setBusyId(null);
    }
  };

  const handleChargeWhatsapp = async (cus: CustomerItem) => {
    if (activeLockRef.current.has(cus.id)) return;
    activeLockRef.current.add(cus.id);
    setBusyId(cus.id);
    try {
      const res = await api.chargeCustomerWhatsapp(cus.id);
      setPixData({
        charge: res.charge,
        customerName: res.customerName,
        planName: res.planName,
      });
      onNotify('success', res.log.summary);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao gerar cobrança via WhatsApp.');
    } finally {
      activeLockRef.current.delete(cus.id);
      setBusyId(null);
    }
  };

  const handleSendWhatsapp = async (cus: CustomerItem) => {
    if (activeLockRef.current.has(cus.id)) return;
    activeLockRef.current.add(cus.id);
    setBusyId(cus.id);
    try {
      const res = await api.sendCustomerWhatsapp(cus.id);
      onNotify('success', res.log.summary);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao enviar WhatsApp.');
    } finally {
      activeLockRef.current.delete(cus.id);
      setBusyId(null);
    }
  };

  const handleBlockToggle = async (cus: CustomerItem) => {
    if (activeLockRef.current.has(cus.id)) return;
    activeLockRef.current.add(cus.id);
    setBusyId(cus.id);
    const previous = cus;
    const optimisticStatus = cus.status === 'BLOCKED' ? 'ACTIVE' : 'BLOCKED';
    setCustomers((prev) =>
      prev.map((row) => (row.id === cus.id ? { ...row, status: optimisticStatus } : row)),
    );
    try {
      const res = await api.blockCustomer(cus.id, cus.status === 'BLOCKED');
      if (res.item) {
        setCustomers((prev) => prev.map((row) => (row.id === cus.id ? res.item : row)));
      }
      onNotify('success', res.log.summary);
      setBlockTarget(null);
    } catch (err) {
      setCustomers((prev) => prev.map((row) => (row.id === cus.id ? previous : row)));
      onNotify('error', err instanceof Error ? err.message : 'Erro ao alterar bloqueio.');
    } finally {
      activeLockRef.current.delete(cus.id);
      setBusyId(null);
    }
  };

  const handleConfirmDelete = async (forceLocal = false) => {
    if (!deleteTarget) return;
    const targetId = deleteTarget.id;
    if (activeLockRef.current.has(targetId)) return;
    activeLockRef.current.add(targetId);
    setBusyId(targetId);
    setDeleteError(null);
    try {
      const res = await api.deleteCustomer(targetId, forceLocal);
      setCustomers((prev) => prev.filter((row) => row.id !== targetId));
      setTotalCustomers((prev) => Math.max(0, prev - 1));
      onNotify('success', res.log.summary);
      setDeleteTarget(null);
    } catch (err) {
      const e = err as Error & { canForceLocal?: boolean };
      setDeleteError({
        message: e.message || 'Erro ao excluir cliente.',
        canForceLocal: Boolean(e.canForceLocal),
      });
    } finally {
      activeLockRef.current.delete(targetId);
      setBusyId(null);
    }
  };

  const syncPercent = syncAllJob
    ? syncAllJob.progressPercent ??
      (syncAllJob.status === 'COMPLETED' || syncAllJob.status === 'FAILED'
        ? 100
        : Math.min(92, Math.max(12, syncAllJob.batchesProcessed * 18)))
    : 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900">Gerenciar Clientes</h2>
          <p className="text-sm text-slate-600">
            Sincronização com extração automática de nomes, cobrança Pix via WhatsApp e ações External-First.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {servers.length > 1 && (
            <select
              aria-label="Servidor para sincronização"
              value={selectedSyncServerId}
              onChange={(e) => setSelectedSyncServerId(e.target.value)}
              disabled={syncingAll}
              className="px-3 py-2 text-xs font-medium border border-slate-200 rounded-lg bg-white text-slate-700"
            >
              {servers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          )}

          <div className="relative group/tip inline-flex">
            <button
              type="button"
              disabled={syncingAll || servers.length === 0}
              onClick={handleSyncAllFromPanel}
              title="Importa todos os clientes em lotes de 50 do painel externo, atualiza vencimentos e extrai os nomes automaticamente."
              className="inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium text-slate-800 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              {syncingAll ? (
                <Loader2 className="w-4 h-4 animate-spin text-blue-700" />
              ) : (
                <DownloadCloud className="w-4 h-4 text-blue-700" />
              )}
              <span>
                {syncingAll ? 'Sincronizando Todos...' : 'Sincronizar Todos do Painel Externo'}
              </span>
            </button>
            <div
              role="tooltip"
              className="pointer-events-none opacity-0 group-hover/tip:opacity-100 group-focus-within/tip:opacity-100 transition-opacity absolute top-full right-0 mt-1.5 z-30 w-64 px-2.5 py-1.5 rounded-md bg-slate-900 text-white text-[11px] leading-snug shadow-sm"
            >
              Importa todos os clientes em lotes de 50 direto do painel externo, extrai nomes das observações e preserva nomes editados manualmente.
            </div>
          </div>

          <button
            type="button"
            onClick={() => setAddOpen(true)}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-4 h-4" />
            Novo Cliente
          </button>
        </div>
      </div>

      {/* Progress Bar for "Sincronizar Todos do Painel Externo" */}
      {syncAllJob && (
        <div className="bg-white border border-blue-200 rounded-xl p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-slate-900">
                Sincronização em Lote — {syncAllJob.serverName}
              </p>
              <p className="text-xs text-slate-600">{syncAllJob.summary}</p>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <span className="text-xs font-mono tabular-nums text-blue-800 font-semibold">
                {syncAllJob.customersProcessed} clientes · Lote {syncAllJob.batchesProcessed || 1}
              </span>
              {!syncingAll && (
                <button
                  type="button"
                  onClick={() => setSyncAllJob(null)}
                  className="text-xs text-slate-500 hover:text-slate-900"
                >
                  Ocultar
                </button>
              )}
            </div>
          </div>
          <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
            <div
              className={`h-full transition-all duration-300 ${
                syncAllJob.status === 'FAILED' ? 'bg-red-600' : 'bg-blue-700'
              }`}
              style={{ width: `${syncPercent}%` }}
            />
          </div>
        </div>
      )}

      {/* Filters & Search Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar por nome, login, ID externo ou WhatsApp..."
            className="w-full pl-9 pr-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
          />
        </div>

        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg overflow-x-auto">
          {STATUS_TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => {
                setStatusFilter(t.key);
                setPage(1);
              }}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                statusFilter === t.key
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* Customers Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3, 4].map((n) => (
              <div key={n} className="h-11 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : customers.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <p className="text-sm font-medium text-slate-900">Nenhum cliente encontrado</p>
            <p className="text-xs text-slate-500">
              Ajuste os filtros de busca, sincronize com seu painel externo ou cadastre um novo cliente.
            </p>
            <button
              type="button"
              onClick={() => setAddOpen(true)}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg"
            >
              <Plus className="w-4 h-4" />
              Cadastrar Cliente
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <th className="py-3 px-4">Cliente / Acesso</th>
                  <th className="py-3 px-4">Plano / Valor</th>
                  <th className="py-3 px-4">Servidor</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Vencimento</th>
                  <th className="py-3 px-4 text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {customers.map((cus) => {
                  const srv = serverMap.get(cus.serverId);
                  const pln = planMap.get(cus.planId);
                  const isBusy = busyId === cus.id;
                  const priceCents = cus.planPriceCents || pln?.priceCents || 0;

                  return (
                    <tr key={cus.id} className="hover:bg-slate-50/70 transition-colors">
                      <td className="py-3 px-4 align-top">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="font-medium text-slate-900">{cus.name}</p>
                          {cus.manualName && (
                            <span
                              title="Nome editado manualmente — protegido contra sobrescrita"
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium bg-slate-100 text-slate-700 rounded"
                            >
                              <Lock className="w-2.5 h-2.5" />
                              Manual
                            </span>
                          )}
                          {cus.pendingReview && (
                            <span
                              title="Extração por fallback — revise o nome do cliente"
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium bg-amber-50 text-amber-800 border border-amber-200 rounded"
                            >
                              <AlertTriangle className="w-2.5 h-2.5" />
                              Revisar nome
                            </span>
                          )}
                          {cus.syncError && (
                            <span
                              title="Última operação externa retornou falha"
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium bg-red-50 text-red-700 border border-red-200 rounded"
                            >
                              Erro Sync
                            </span>
                          )}
                        </div>
                        <p className="text-xs font-mono text-slate-500 mt-0.5">
                          {cus.username}
                          {cus.externalId ? ` · #${cus.externalId}` : ''}
                          {cus.whatsapp ? ` · ${cus.whatsapp}` : ' · Sem WhatsApp'}
                        </p>
                      </td>

                      <td className="py-3 px-4 align-top">
                        <p className="text-slate-800">{pln?.name || '—'}</p>
                        {priceCents > 0 && (
                          <p className="text-xs font-mono tabular-nums text-slate-500">
                            R$ {(priceCents / 100).toFixed(2).replace('.', ',')}
                          </p>
                        )}
                      </td>

                      <td className="py-3 px-4 align-top text-slate-700">{srv?.name || '—'}</td>

                      <td className="py-3 px-4 align-top">
                        <CustomerStatusLabel status={cus.status} />
                      </td>

                      <td className="py-3 px-4 align-top font-mono tabular-nums text-xs text-slate-700 whitespace-nowrap">
                        {formatDatePtBr(cus.expiresAt)}
                      </td>

                      <td className="py-3 px-4 align-top">
                        <div className="flex flex-wrap items-center justify-end gap-1.5">
                          <TooltipActionButton
                            label="Sincronizar"
                            tooltip="Busca dados atualizados, vencimento e extrai o nome do cliente direto do painel externo."
                            disabled={isBusy}
                            onClick={() => handleSyncSingle(cus)}
                            icon={<RefreshCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} />}
                            className="text-slate-700 bg-slate-100 hover:bg-slate-200"
                          />

                          <TooltipActionButton
                            label="Cobrar WhatsApp"
                            tooltip="Gera uma cobrança Pix na sua conta configurada e envia a mensagem pelo WhatsApp."
                            disabled={isBusy}
                            onClick={() => handleChargeWhatsapp(cus)}
                            icon={<QrCode className="w-3.5 h-3.5" />}
                            className="text-blue-700 bg-blue-50 hover:bg-blue-100"
                          />

                          <TooltipActionButton
                            label="Renovar +30d"
                            tooltip="Estende o acesso por 30 dias direto no painel externo e atualiza a data neste gestor."
                            disabled={isBusy}
                            onClick={() => setRenewTarget(cus)}
                            icon={<CalendarPlus className="w-3.5 h-3.5" />}
                            className="text-emerald-700 bg-emerald-50 hover:bg-emerald-100"
                          />

                          <TooltipActionButton
                            label="Reenviar Acesso"
                            tooltip="Reenvia os dados de acesso via Baileys usando exatamente o template configurado na Opção 2 — Meus Dados de Acesso."
                            disabled={isBusy}
                            onClick={() => handleSendWhatsapp(cus)}
                            icon={<KeyRound className="w-3.5 h-3.5" />}
                            className="text-emerald-800 bg-white border border-emerald-200 hover:bg-emerald-50"
                          />

                          <TooltipActionButton
                            label={cus.status === 'BLOCKED' ? 'Desbloquear' : 'Bloquear'}
                            tooltip={
                              cus.status === 'BLOCKED'
                                ? 'Reativa o acesso do cliente no painel externo.'
                                : 'Bloqueia temporariamente o acesso do cliente no painel externo (pede confirmação antes).'
                            }
                            disabled={isBusy}
                            onClick={() => {
                              if (cus.status === 'BLOCKED') {
                                void handleBlockToggle(cus);
                              } else {
                                setBlockTarget(cus);
                              }
                            }}
                            icon={<Ban className="w-3.5 h-3.5" />}
                            className="text-amber-800 bg-amber-50 hover:bg-amber-100"
                          />

                          <TooltipActionButton
                            label="Editar"
                            tooltip="Edita dados locais, fixa nome manual, WhatsApp ou valor do plano."
                            disabled={isBusy}
                            onClick={() => setEditCustomer(cus)}
                            icon={<Edit3 className="w-3.5 h-3.5" />}
                            className="text-slate-700 bg-white border border-slate-200 hover:bg-slate-50"
                          />

                          <TooltipActionButton
                            label="Excluir"
                            tooltip="Remove o cliente no painel externo e arquiva o cadastro neste gestor (pede confirmação antes)."
                            disabled={isBusy}
                            onClick={() => {
                              setDeleteError(null);
                              setDeleteTarget(cus);
                            }}
                            icon={<Trash2 className="w-3.5 h-3.5" />}
                            className="text-red-700 bg-red-50 hover:bg-red-100"
                          />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {!loading && totalCustomers > 0 && (
          <div className="px-4 py-3 border-t border-slate-200 bg-slate-50/60 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600">
            <span className="tabular-nums">
              Página <strong>{page}</strong> de <strong>{totalPages}</strong> ·{' '}
              <strong>{totalCustomers}</strong> cliente(s)
            </span>
            {totalPages > 1 && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="px-3 py-1.5 font-medium bg-white border border-slate-200 rounded-lg hover:bg-slate-100 disabled:opacity-50"
                >
                  Anterior
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="px-3 py-1.5 font-medium bg-white border border-slate-200 rounded-lg hover:bg-slate-100 disabled:opacity-50"
                >
                  Próxima
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Confirm External-First Renew +30d Dialog */}
      {renewTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50">
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-md bg-white border border-slate-200 rounded-xl overflow-hidden"
          >
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Confirmar Renovação (+30 dias)
              </h3>
              <button
                type="button"
                onClick={() => setRenewTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-lg"
                aria-label="Fechar"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 space-y-4">
              <p className="text-sm text-slate-700">
                Confirmar renovação de <strong>{renewTarget.name}</strong> (
                <span className="font-mono text-xs">{renewTarget.username}</span>) por{' '}
                <strong>+30 dias</strong>? O comando será enviado primeiro ao painel externo e só
                atualizará a data local após confirmação positiva.
              </p>

              <div className="flex justify-end gap-3 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  disabled={busyId === renewTarget.id}
                  onClick={() => setRenewTarget(null)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={busyId === renewTarget.id}
                  onClick={handleConfirmRenew}
                  className="px-4 py-2 text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg disabled:opacity-50"
                >
                  {busyId === renewTarget.id ? 'Renovando...' : 'Confirmar +30 Dias'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Confirm External-First Block Dialog */}
      {blockTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50">
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-md bg-white border border-slate-200 rounded-xl overflow-hidden"
          >
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Confirmar Bloqueio de Acesso
              </h3>
              <button
                type="button"
                onClick={() => setBlockTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-lg"
                aria-label="Fechar"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 space-y-4">
              <p className="text-sm text-slate-700">
                Deseja bloquear o acesso de <strong>{blockTarget.name}</strong> (
                <span className="font-mono text-xs">{blockTarget.username}</span>) no painel externo?
                O cliente perderá a conexão imediatamente até ser desbloqueado.
              </p>

              <div className="flex justify-end gap-3 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  disabled={busyId === blockTarget.id}
                  onClick={() => setBlockTarget(null)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={busyId === blockTarget.id}
                  onClick={() => void handleBlockToggle(blockTarget)}
                  className="px-4 py-2 text-xs font-medium text-white bg-amber-700 hover:bg-amber-800 rounded-lg disabled:opacity-50"
                >
                  {busyId === blockTarget.id ? 'Bloqueando...' : 'Confirmar Bloqueio'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Confirm External-First + Soft Delete Dialog */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50">
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-md bg-white border border-slate-200 rounded-xl overflow-hidden"
          >
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Confirmar Exclusão
              </h3>
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-lg"
                aria-label="Fechar"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 space-y-4">
              <p className="text-sm text-slate-700">
                Deseja excluir <strong>{deleteTarget.name}</strong> (
                <span className="font-mono text-xs">{deleteTarget.username}</span>)? O sistema
                solicitará primeiro a remoção no painel externo e manterá o histórico financeiro
                local via Soft Delete.
              </p>

              {deleteError && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-lg space-y-2">
                  <p className="text-xs text-red-700">{deleteError.message}</p>
                  {deleteError.canForceLocal && (
                    <button
                      type="button"
                      disabled={busyId === deleteTarget.id}
                      onClick={() => handleConfirmDelete(true)}
                      className="text-xs font-medium text-red-800 underline hover:no-underline"
                    >
                      Arquivar somente localmente (Soft Delete) mesmo assim
                    </button>
                  )}
                </div>
              )}

              <div className="flex justify-end gap-3 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  disabled={busyId === deleteTarget.id}
                  onClick={() => setDeleteTarget(null)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={busyId === deleteTarget.id}
                  onClick={() => handleConfirmDelete(false)}
                  className="px-4 py-2 text-xs font-medium text-white bg-red-700 hover:bg-red-800 rounded-lg disabled:opacity-50"
                >
                  {busyId === deleteTarget.id ? 'Excluindo...' : 'Confirmar Exclusão'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <AddCustomerModal
        open={addOpen}
        servers={servers}
        plans={plans}
        onClose={() => setAddOpen(false)}
        onCreated={() => {
          onNotify('success', 'Cliente cadastrado com sucesso.');
          void loadCustomers();
        }}
      />

      <EditCustomerModal
        open={Boolean(editCustomer)}
        customer={editCustomer}
        servers={servers}
        plans={plans}
        onClose={() => setEditCustomer(null)}
        onUpdated={() => {
          onNotify('success', 'Dados do cliente atualizados.');
          void loadCustomers();
        }}
      />

      <PixModal
        open={Boolean(pixData)}
        charge={pixData?.charge || null}
        title={pixData ? `Pix — ${pixData.customerName}` : 'Cobrança Pix'}
        subtitle={pixData?.planName}
        onClose={() => setPixData(null)}
        onPaymentConfirmed={() => {
          onNotify('success', 'Pagamento Pix conciliado e cliente renovado!');
          void loadCustomers();
        }}
      />
    </div>
  );
}
