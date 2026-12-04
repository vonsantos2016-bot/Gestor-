import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  ChevronDown,
  Copy,
  Loader2,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import type { InvoiceItem, InvoiceStage } from '../types';
import { formatCurrencyBRL } from './StatusLabel';

type BulkFilterType = 'CANCELED_EXPIRED' | 'PENDING' | 'PAID' | 'TEST';

interface InvoicesTableCardProps {
  invoices: InvoiceItem[];
  loading: boolean;
  statusFilter: string;
  onFilterChange: (nextStatus: string) => void;
  onRefresh: () => Promise<void> | void;
  onNotify: (type: 'success' | 'error', message: string) => void;
  showOrchestration?: boolean;
  refreshLabel?: string;
  page?: number;
  totalPages?: number;
  totalCount?: number;
  onPageChange?: (nextPage: number) => void;
}

const STAGE_LABELS: Record<InvoiceStage, string> = {
  D_MINUS_3: 'D-3',
  D_MINUS_1: 'D-1',
  D_ZERO: 'D-0 (Hoje)',
  D_PLUS_1: 'D+1',
  D_PLUS_3: 'D+3',
  MANUAL: 'Manual',
  WEBHOOK: 'Webhook',
};

const FILTER_TABS = [
  { id: 'ALL', label: 'Todas' },
  { id: 'PENDING', label: 'Pendentes' },
  { id: 'PAID', label: 'Pagas' },
  { id: 'EXPIRED', label: 'Expiradas' },
  { id: 'CANCELED', label: 'Canceladas' },
];

const BULK_OPTION_META: Record<
  BulkFilterType,
  { label: string; description: string; extraWarning?: string }
> = {
  CANCELED_EXPIRED: {
    label: 'Limpar Canceladas e Expiradas',
    description: 'Remove todas as faturas com status Cancelada ou Expirada.',
  },
  PENDING: {
    label: 'Limpar Pendentes (Não Pagas)',
    description: 'Remove todas as faturas que ainda estão Pendentes de pagamento.',
  },
  PAID: {
    label: 'Limpar Faturas Pagas (Histórico Antigo)',
    description: 'Remove faturas marcadas como Pagas do seu histórico de cobranças.',
    extraWarning:
      'Atenção: você está prestes a apagar faturas já Pagas. Essa ação remove registros do histórico de cobranças e não pode ser desfeita.',
  },
  TEST: {
    label: 'Limpar Registros de Teste',
    description: 'Remove faturas cujo nome do cliente contenha "Teste".',
  },
};

export function InvoicesTableCard({
  invoices,
  loading,
  statusFilter,
  onFilterChange,
  onRefresh,
  onNotify,
  showOrchestration = false,
  refreshLabel = 'Atualizar',
  page = 1,
  totalPages = 1,
  totalCount,
  onPageChange,
}: InvoicesTableCardProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkMenuOpen, setBulkMenuOpen] = useState(false);
  const bulkMenuRef = useRef<HTMLDivElement | null>(null);

  // Cancel modal state
  const [cancelTarget, setCancelTarget] = useState<InvoiceItem | null>(null);
  const [sendWhatsappOnCancel, setSendWhatsappOnCancel] = useState(true);
  const [cancelingId, setCancelingId] = useState<string | null>(null);

  // Delete / Bulk delete modal state
  const [deleteDialog, setDeleteDialog] = useState<
    | { mode: 'SINGLE'; invoice: InvoiceItem }
    | { mode: 'SELECTED'; ids: string[]; count: number }
    | { mode: 'FILTER'; filter: BulkFilterType; count: number; loadingCount: boolean }
    | null
  >(null);
  const [deleting, setDeleting] = useState(false);

  // Keep selectedIds pruned to visible invoices
  const visibleIdSet = useMemo(() => new Set(invoices.map((i) => i.id)), [invoices]);
  const activeSelectedIds = useMemo(
    () => selectedIds.filter((id) => visibleIdSet.has(id)),
    [selectedIds, visibleIdSet],
  );
  const allVisibleSelected =
    invoices.length > 0 && activeSelectedIds.length === invoices.length;

  useEffect(() => {
    if (!bulkMenuOpen) return;
    const handleOutsideClick = (event: MouseEvent) => {
      if (bulkMenuRef.current && !bulkMenuRef.current.contains(event.target as Node)) {
        setBulkMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [bulkMenuOpen]);

  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(invoices.map((i) => i.id));
    }
  };

  const toggleSelectOne = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleCopy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify('success', label);
    } catch {
      onNotify('error', 'Não foi possível copiar.');
    }
  };

  const openCancelModal = (inv: InvoiceItem) => {
    setCancelTarget(inv);
    setSendWhatsappOnCancel(true);
  };

  const handleConfirmCancel = async () => {
    if (!cancelTarget || cancelingId) return;
    setCancelingId(cancelTarget.id);
    try {
      const res = await api.cancelInvoice(cancelTarget.id, sendWhatsappOnCancel);
      const notice = sendWhatsappOnCancel
        ? res.whatsappSent
          ? ' Aviso enviado no WhatsApp do cliente.'
          : ` Fatura cancelada (${res.whatsappReason}).`
        : '';
      onNotify('success', `Fatura ${cancelTarget.txid} cancelada com sucesso.${notice}`);
      setCancelTarget(null);
      await onRefresh();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao cancelar fatura.');
    } finally {
      setCancelingId(null);
    }
  };

  const countMatchesForFilter = (items: InvoiceItem[], filter: BulkFilterType): number => {
    if (filter === 'CANCELED_EXPIRED') {
      return items.filter((i) => i.status === 'CANCELED' || i.status === 'EXPIRED').length;
    }
    if (filter === 'PENDING') {
      return items.filter((i) => i.status === 'PENDING').length;
    }
    if (filter === 'PAID') {
      return items.filter((i) => i.status === 'PAID').length;
    }
    return items.filter((i) => i.customerName.toLowerCase().includes('teste')).length;
  };

  const openBulkFilterModal = async (filter: BulkFilterType) => {
    setBulkMenuOpen(false);
    const localCount =
      statusFilter === 'ALL' ? countMatchesForFilter(invoices, filter) : 0;
    setDeleteDialog({
      mode: 'FILTER',
      filter,
      count: localCount,
      loadingCount: statusFilter !== 'ALL',
    });

    if (statusFilter !== 'ALL') {
      try {
        const res = await api.getInvoices('ALL');
        const exactCount = countMatchesForFilter(res.items, filter);
        setDeleteDialog((prev) =>
          prev && prev.mode === 'FILTER' && prev.filter === filter
            ? { ...prev, count: exactCount, loadingCount: false }
            : prev,
        );
      } catch {
        setDeleteDialog((prev) =>
          prev && prev.mode === 'FILTER' && prev.filter === filter
            ? { ...prev, loadingCount: false }
            : prev,
        );
      }
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteDialog || deleting) return;
    setDeleting(true);
    try {
      if (deleteDialog.mode === 'SINGLE') {
        await api.deleteInvoice(deleteDialog.invoice.id);
        setSelectedIds((prev) => prev.filter((id) => id !== deleteDialog.invoice.id));
        onNotify('success', `Fatura ${deleteDialog.invoice.txid} excluída.`);
      } else if (deleteDialog.mode === 'SELECTED') {
        const res = await api.bulkDeleteInvoices({ ids: deleteDialog.ids });
        setSelectedIds([]);
        onNotify('success', `${res.deletedCount} fatura(s) selecionada(s) excluída(s).`);
      } else {
        const res = await api.bulkDeleteInvoices({ filter: deleteDialog.filter });
        setSelectedIds([]);
        onNotify(
          res.deletedCount > 0 ? 'success' : 'error',
          res.deletedCount > 0
            ? `${res.deletedCount} fatura(s) removida(s) na limpeza em lote.`
            : 'Nenhuma fatura encontrada para este critério.',
        );
      }
      setDeleteDialog(null);
      await onRefresh();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao excluir fatura(s).');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Toolbar: Tabs on left, Bulk Clean / Selected Delete / Refresh on right */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {FILTER_TABS.map((tab) => {
            const selected = statusFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => onFilterChange(tab.id)}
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

        <div className="flex flex-wrap items-center gap-2">
          {activeSelectedIds.length > 0 && (
            <button
              type="button"
              disabled={deleting}
              onClick={() =>
                setDeleteDialog({
                  mode: 'SELECTED',
                  ids: activeSelectedIds,
                  count: activeSelectedIds.length,
                })
              }
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg transition-colors disabled:opacity-50"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Excluir Selecionadas ({activeSelectedIds.length})
            </button>
          )}

          {/* Dropdown Limpar Faturas */}
          <div className="relative" ref={bulkMenuRef}>
            <button
              type="button"
              disabled={deleting}
              onClick={() => setBulkMenuOpen((prev) => !prev)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors disabled:opacity-50"
            >
              <Trash2 className="w-3.5 h-3.5 text-slate-500" />
              Limpar Faturas
              <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
            </button>

            {bulkMenuOpen && (
              <div className="absolute right-0 mt-1.5 w-72 bg-white border border-slate-200 rounded-xl shadow-lg py-1.5 z-30">
                {(Object.keys(BULK_OPTION_META) as BulkFilterType[]).map((key) => {
                  const meta = BULK_OPTION_META[key];
                  const isPaid = key === 'PAID';
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => void openBulkFilterModal(key)}
                      className={`w-full text-left px-3.5 py-2.5 hover:bg-slate-50 transition-colors border-b last:border-b-0 border-slate-100 ${
                        isPaid ? 'text-red-700 hover:bg-red-50/60' : 'text-slate-800'
                      }`}
                    >
                      <p className="text-xs font-semibold">{meta.label}</p>
                      <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">
                        {meta.description}
                      </p>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => void onRefresh()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {refreshLabel}
          </button>
        </div>
      </div>

      {/* Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                <th className="py-2.5 pl-3 pr-1 w-9">
                  <input
                    type="checkbox"
                    aria-label="Selecionar todas as faturas visíveis"
                    checked={allVisibleSelected}
                    onChange={toggleSelectAll}
                    disabled={invoices.length === 0}
                    className="w-3.5 h-3.5 rounded border-slate-300 text-slate-900 cursor-pointer"
                  />
                </th>
                <th className="py-2.5 px-3">Cliente · TXID</th>
                <th className="py-2.5 px-3">Estágio</th>
                <th className="py-2.5 px-3">Vencimento</th>
                <th className="py-2.5 px-3">Valor</th>
                <th className="py-2.5 px-3">Status</th>
                {showOrchestration && <th className="py-2.5 px-3">Orquestração</th>}
                <th className="py-2.5 px-3 text-right">Ações</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {loading && invoices.length === 0 ? (
                <tr>
                  <td
                    colSpan={showOrchestration ? 8 : 7}
                    className="py-8 text-center text-slate-400"
                  >
                    Carregando faturas...
                  </td>
                </tr>
              ) : invoices.length === 0 ? (
                <tr>
                  <td
                    colSpan={showOrchestration ? 8 : 7}
                    className="py-8 text-center text-slate-500"
                  >
                    Nenhuma fatura encontrada para este filtro.
                  </td>
                </tr>
              ) : (
                invoices.map((inv) => {
                  const isSelected = activeSelectedIds.includes(inv.id);
                  const canCancel = inv.status === 'PENDING' || inv.status === 'EXPIRED';
                  const statusBadge =
                    inv.status === 'PAID'
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      : inv.status === 'PENDING'
                        ? 'bg-amber-50 text-amber-700 border-amber-200'
                        : inv.status === 'CANCELED'
                          ? 'bg-rose-50 text-rose-700 border-rose-200'
                          : 'bg-slate-100 text-slate-600 border-slate-200';
                  const statusLabel =
                    inv.status === 'PAID'
                      ? 'Paga'
                      : inv.status === 'PENDING'
                        ? 'Pendente'
                        : inv.status === 'CANCELED'
                          ? 'Cancelada'
                          : 'Expirada';

                  return (
                    <tr
                      key={inv.id}
                      className={`hover:bg-slate-50/70 transition-colors ${
                        isSelected ? 'bg-slate-50' : ''
                      }`}
                    >
                      <td className="py-2.5 pl-3 pr-1">
                        <input
                          type="checkbox"
                          aria-label={`Selecionar fatura ${inv.txid}`}
                          checked={isSelected}
                          onChange={() => toggleSelectOne(inv.id)}
                          className="w-3.5 h-3.5 rounded border-slate-300 text-slate-900 cursor-pointer"
                        />
                      </td>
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
                      <td className="py-2.5 px-3 font-mono tabular-nums font-semibold text-slate-900">
                        {formatCurrencyBRL(inv.amountCents)}
                      </td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 text-[11px] font-semibold rounded-md border ${statusBadge}`}
                        >
                          {statusLabel}
                        </span>
                      </td>
                      {showOrchestration && (
                        <td className="py-2.5 px-3 text-slate-600">
                          <span>
                            {inv.remoteRenewed
                              ? 'Painel renovado'
                              : inv.status === 'PAID'
                                ? 'Renovação pendente'
                                : inv.status === 'CANCELED'
                                  ? 'Cancelada'
                                  : 'Aguardando pagamento'}
                          </span>
                          <span className="mx-1 text-slate-300">·</span>
                          <span>{inv.whatsappSent ? 'WhatsApp enviado' : 'Fila local'}</span>
                        </td>
                      )}
                      <td className="py-2.5 px-3">
                        <div className="flex items-center justify-end gap-1.5">
                          {inv.brCode && inv.status === 'PENDING' && (
                            <button
                              type="button"
                              onClick={() => void handleCopy(inv.brCode, 'Código PIX copiado!')}
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-md transition-colors"
                            >
                              <Copy className="w-3 h-3" />
                              Copiar PIX
                            </button>
                          )}
                          {canCancel && (
                            <button
                              type="button"
                              disabled={cancelingId === inv.id}
                              onClick={() => openCancelModal(inv)}
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-amber-800 bg-amber-50 border border-amber-200 hover:bg-amber-100 rounded-md transition-colors disabled:opacity-50"
                            >
                              {cancelingId === inv.id ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Ban className="w-3 h-3" />
                              )}
                              Cancelar
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={deleting}
                            onClick={() => setDeleteDialog({ mode: 'SINGLE', invoice: inv })}
                            title="Excluir fatura"
                            aria-label={`Excluir fatura ${inv.txid}`}
                            className="inline-flex items-center justify-center p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-md transition-colors disabled:opacity-50"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        {onPageChange && (totalPages > 1 || (totalCount ?? invoices.length) > 0) && (
          <div className="px-4 py-3 border-t border-slate-200 bg-slate-50/60 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600">
            <span className="tabular-nums">
              Página <strong>{page}</strong> de <strong>{totalPages}</strong> ·{' '}
              <strong>{totalCount ?? invoices.length}</strong> fatura(s)
            </span>
            {totalPages > 1 && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => onPageChange(Math.max(1, page - 1))}
                  className="px-3 py-1.5 font-medium bg-white border border-slate-200 rounded-lg hover:bg-slate-100 disabled:opacity-50"
                >
                  Anterior
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages}
                  onClick={() => onPageChange(Math.min(totalPages, page + 1))}
                  className="px-3 py-1.5 font-medium bg-white border border-slate-200 rounded-lg hover:bg-slate-100 disabled:opacity-50"
                >
                  Próxima
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Cancel Confirmation Modal */}
      {cancelTarget && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Ban className="w-4 h-4 text-amber-600" />
                <h3 className="font-display text-sm font-bold text-slate-900">Cancelar Fatura</h3>
              </div>
              <button
                type="button"
                onClick={() => !cancelingId && setCancelTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-600 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs text-slate-700">
              <p>
                Tem certeza que deseja cancelar a fatura de{' '}
                <strong className="text-slate-900">{cancelTarget.customerName}</strong> no valor de{' '}
                <strong className="text-slate-900">
                  {formatCurrencyBRL(cancelTarget.amountCents)}
                </strong>
                ? Qualquer PIX pendente vinculado será invalidado para evitar baixa automática.
              </p>

              <label className="flex items-start gap-2.5 p-3 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={sendWhatsappOnCancel}
                  onChange={(e) => setSendWhatsappOnCancel(e.target.checked)}
                  className="mt-0.5 w-4 h-4 rounded border-slate-300 text-slate-900"
                />
                <span>
                  <strong className="block text-slate-900">
                    Enviar aviso de cancelamento no WhatsApp do cliente
                  </strong>
                  <span className="text-[11px] text-slate-500">
                    Disparado pela fila anti-banimento utilizando o template configurado no painel.
                  </span>
                </span>
              </label>
            </div>

            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={Boolean(cancelingId)}
                onClick={() => setCancelTarget(null)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg disabled:opacity-50"
              >
                Voltar
              </button>
              <button
                type="button"
                disabled={Boolean(cancelingId)}
                onClick={() => void handleConfirmCancel()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 rounded-lg disabled:opacity-50"
              >
                {cancelingId ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Ban className="w-3.5 h-3.5" />}
                {cancelingId ? 'Cancelando...' : 'Confirmar Cancelamento'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete / Bulk Delete Confirmation Modal */}
      {deleteDialog && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Trash2 className="w-4 h-4 text-red-600" />
                <h3 className="font-display text-sm font-bold text-slate-900">
                  {deleteDialog.mode === 'SINGLE'
                    ? 'Excluir Fatura'
                    : deleteDialog.mode === 'SELECTED'
                      ? 'Excluir Faturas Selecionadas'
                      : BULK_OPTION_META[deleteDialog.filter].label}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => !deleting && setDeleteDialog(null)}
                className="p-1 text-slate-400 hover:text-slate-600 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3 text-xs text-slate-700">
              {deleteDialog.mode === 'SINGLE' ? (
                <p>
                  Deseja remover permanentemente a fatura{' '}
                  <strong className="font-mono text-slate-900">{deleteDialog.invoice.txid}</strong>{' '}
                  de <strong className="text-slate-900">{deleteDialog.invoice.customerName}</strong>?
                </p>
              ) : deleteDialog.mode === 'SELECTED' ? (
                <p>
                  Deseja excluir permanentemente{' '}
                  <strong className="text-slate-900">{deleteDialog.count}</strong> fatura(s)
                  selecionada(s)?
                </p>
              ) : (
                <>
                  <p>{BULK_OPTION_META[deleteDialog.filter].description}</p>
                  <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 font-medium text-slate-800">
                    {deleteDialog.loadingCount ? (
                      <span className="inline-flex items-center gap-1.5 text-slate-500">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        Calculando faturas correspondentes...
                      </span>
                    ) : (
                      <span>
                        Registros que serão removidos:{' '}
                        <strong className="text-red-700 tabular-nums">{deleteDialog.count}</strong>
                      </span>
                    )}
                  </div>
                  {BULK_OPTION_META[deleteDialog.filter].extraWarning && (
                    <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-red-800 flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
                      <span>{BULK_OPTION_META[deleteDialog.filter].extraWarning}</span>
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteDialog(null)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={
                  deleting ||
                  (deleteDialog.mode === 'FILTER' &&
                    (deleteDialog.loadingCount || deleteDialog.count === 0))
                }
                onClick={() => void handleConfirmDelete()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg disabled:opacity-50"
              >
                {deleting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                {deleting ? 'Excluindo...' : 'Confirmar Exclusão'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
