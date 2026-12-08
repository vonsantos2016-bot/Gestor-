import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  ChevronDown,
  Copy,
  Loader2,
  MessageCircle,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import type { CustomerItem, InvoiceItem, InvoiceStage, PlanItem } from '../types';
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

const PAYMENT_METHODS = [
  { id: 'PIX_MANUAL', label: 'PIX Manual (Comprovante / Transferência)' },
  { id: 'DINHEIRO', label: 'Dinheiro em Espécie' },
  { id: 'CARTAO', label: 'Cartão de Crédito / Débito' },
  { id: 'TRANSFERENCIA', label: 'Transferência Bancária / TED' },
  { id: 'OUTRO', label: 'Outro Método' },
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

  // Manual payment modal state
  const [payTarget, setPayTarget] = useState<InvoiceItem | null>(null);
  const [payMethod, setPayMethod] = useState('PIX_MANUAL');
  const [renewCustomerOnPay, setRenewCustomerOnPay] = useState(true);
  const [sendWhatsappOnPay, setSendWhatsappOnPay] = useState(true);
  const [payNotes, setPayNotes] = useState('');
  const [markingPaidId, setMarkingPaidId] = useState<string | null>(null);

  // Bulk payment modal state
  const [bulkPayOpen, setBulkPayOpen] = useState(false);
  const [bulkPaying, setBulkPaying] = useState(false);

  // WhatsApp send per-row state
  const [sendingWhatsappId, setSendingWhatsappId] = useState<string | null>(null);

  // Create invoice modal state
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [customersList, setCustomersList] = useState<CustomerItem[]>([]);
  const [plansList, setPlansList] = useState<PlanItem[]>([]);
  const [loadingDeps, setLoadingDeps] = useState(false);
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [selectedPlanId, setSelectedPlanId] = useState('');
  const [amountBrl, setAmountBrl] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [sendWhatsappOnCreate, setSendWhatsappOnCreate] = useState(true);
  const [createNotes, setCreateNotes] = useState('');
  const [customerSearch, setCustomerSearch] = useState('');
  const [creatingInvoice, setCreatingInvoice] = useState(false);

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

  // Open manual pay modal
  const openPayModal = (inv: InvoiceItem) => {
    setPayTarget(inv);
    setPayMethod('PIX_MANUAL');
    setRenewCustomerOnPay(true);
    setSendWhatsappOnPay(true);
    setPayNotes('');
  };

  const handleConfirmPayManual = async () => {
    if (!payTarget || markingPaidId) return;
    setMarkingPaidId(payTarget.id);
    try {
      const res = await api.markInvoicePaid(payTarget.id, {
        paymentMethod: payMethod,
        renewCustomer: renewCustomerOnPay,
        sendWhatsappReceipt: sendWhatsappOnPay,
        notes: payNotes,
      });
      onNotify('success', res.message || `Fatura ${payTarget.txid} marcada como paga.`);
      setPayTarget(null);
      await onRefresh();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao dar baixa manual na fatura.');
    } finally {
      setMarkingPaidId(null);
    }
  };

  // Bulk mark paid
  const openBulkPayModal = () => {
    setPayMethod('PIX_MANUAL');
    setRenewCustomerOnPay(true);
    setSendWhatsappOnPay(true);
    setPayNotes('');
    setBulkPayOpen(true);
  };

  const handleConfirmBulkPay = async () => {
    if (activeSelectedIds.length === 0 || bulkPaying) return;
    setBulkPaying(true);
    try {
      const res = await api.bulkMarkInvoicesPaid({
        ids: activeSelectedIds,
        paymentMethod: payMethod,
        renewCustomer: renewCustomerOnPay,
        sendWhatsappReceipt: sendWhatsappOnPay,
        notes: payNotes,
      });
      onNotify('success', res.message);
      setBulkPayOpen(false);
      setSelectedIds([]);
      await onRefresh();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro na baixa em lote.');
    } finally {
      setBulkPaying(false);
    }
  };

  // Send WhatsApp per-row
  const handleSendWhatsapp = async (inv: InvoiceItem) => {
    if (sendingWhatsappId) return;
    setSendingWhatsappId(inv.id);
    try {
      const res = await api.sendInvoiceWhatsapp(inv.id);
      if (res.ok) {
        onNotify('success', res.message || 'Fatura enviada pelo WhatsApp!');
        await onRefresh();
      } else {
        onNotify('error', res.message || 'Falha ao enviar pelo WhatsApp.');
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao disparar WhatsApp.');
    } finally {
      setSendingWhatsappId(null);
    }
  };

  // Create invoice modal
  const openCreateModal = async () => {
    setCreateModalOpen(true);
    setSelectedCustomerId('');
    setSelectedPlanId('');
    setAmountBrl('');
    const defaultDue = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    setDueDate(defaultDue);
    setSendWhatsappOnCreate(true);
    setCreateNotes('');
    setCustomerSearch('');

    if (customersList.length === 0 || plansList.length === 0) {
      setLoadingDeps(true);
      try {
        const [cRes, pRes] = await Promise.all([
          api.getCustomers({ status: 'ALL' }),
          api.getPlans(),
        ]);
        setCustomersList(cRes.items || []);
        setPlansList(pRes.items || []);
      } catch {
        onNotify('error', 'Falha ao carregar lista de clientes e planos.');
      } finally {
        setLoadingDeps(false);
      }
    }
  };

  const handleSelectCustomer = (customerId: string) => {
    setSelectedCustomerId(customerId);
    const c = customersList.find((item) => item.id === customerId);
    if (c) {
      const plan = plansList.find((p) => p.id === c.planId);
      setSelectedPlanId(c.planId || (plansList[0]?.id ?? ''));
      const priceCents = c.planPriceCents || plan?.priceCents || 3500;
      setAmountBrl((priceCents / 100).toFixed(2));
      if (c.expiresAt) {
        setDueDate(c.expiresAt.slice(0, 10));
      }
    }
  };

  const handleSelectPlan = (planId: string) => {
    setSelectedPlanId(planId);
    const selectedCust = customersList.find((c) => c.id === selectedCustomerId);
    if (selectedCust?.planPriceCents) {
      // Keep custom customer price if set
      return;
    }
    const plan = plansList.find((p) => p.id === planId);
    if (plan?.priceCents) {
      setAmountBrl((plan.priceCents / 100).toFixed(2));
    }
  };

  const filteredCustomers = useMemo(() => {
    const q = customerSearch.trim().toLowerCase();
    if (!q) return customersList.slice(0, 50);
    return customersList
      .filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.username.toLowerCase().includes(q) ||
          (c.whatsapp && c.whatsapp.includes(q)),
      )
      .slice(0, 50);
  }, [customersList, customerSearch]);

  const handleConfirmCreateInvoice = async () => {
    if (!selectedCustomerId || creatingInvoice) return;
    const cleanBrl = parseFloat(amountBrl.replace(',', '.'));
    const amountCents = isNaN(cleanBrl) || cleanBrl <= 0 ? undefined : Math.round(cleanBrl * 100);

    setCreatingInvoice(true);
    try {
      const res = await api.createInvoice({
        customerId: selectedCustomerId,
        planId: selectedPlanId || undefined,
        amountCents,
        dueDate: dueDate ? `${dueDate}T23:59:59.000Z` : undefined,
        sendWhatsapp: sendWhatsappOnCreate,
        notes: createNotes || undefined,
      });

      onNotify('success', res.message || 'Fatura gerada com sucesso!');
      setCreateModalOpen(false);
      await onRefresh();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Falha ao gerar fatura.');
    } finally {
      setCreatingInvoice(false);
    }
  };

  // Cancel modal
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

  // Selected invoices total amount
  const selectedTotalCents = useMemo(() => {
    return invoices
      .filter((inv) => activeSelectedIds.includes(inv.id))
      .reduce((acc, inv) => acc + inv.amountCents, 0);
  }, [invoices, activeSelectedIds]);

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* Left: Filter Tabs */}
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

        {/* Right: Actions */}
        <div className="flex flex-wrap items-center gap-2">
          {/* New Invoice Button */}
          <button
            type="button"
            onClick={() => void openCreateModal()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors shadow-xs"
          >
            <Plus className="w-3.5 h-3.5" />
            Criar Fatura
          </button>

          {/* Bulk Action Buttons (when items selected) */}
          {activeSelectedIds.length > 0 && (
            <>
              <button
                type="button"
                disabled={bulkPaying || deleting}
                onClick={openBulkPayModal}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition-colors disabled:opacity-50"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                Baixar Selecionadas ({activeSelectedIds.length})
              </button>
              <button
                type="button"
                disabled={deleting || bulkPaying}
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
            </>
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
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xs">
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
                  const canMarkPaid = inv.status !== 'PAID';
                  const isSendingWpp = sendingWhatsappId === inv.id;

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
                        <div className="flex items-center justify-end gap-1.5 flex-wrap">
                          {/* Botão Marcar como Paga (Baixa Manual) */}
                          {canMarkPaid && (
                            <button
                              type="button"
                              onClick={() => openPayModal(inv)}
                              title="Marcar fatura como paga manualmente"
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-md transition-colors"
                            >
                              <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                              Baixar
                            </button>
                          )}

                          {/* Botão Enviar WhatsApp */}
                          <button
                            type="button"
                            disabled={isSendingWpp}
                            onClick={() => void handleSendWhatsapp(inv)}
                            title={
                              inv.status === 'PAID'
                                ? 'Enviar comprovante de pagamento no WhatsApp'
                                : 'Enviar cobrança no WhatsApp'
                            }
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-emerald-800 bg-white border border-emerald-300 hover:bg-emerald-50 rounded-md transition-colors disabled:opacity-50"
                          >
                            {isSendingWpp ? (
                              <Loader2 className="w-3 h-3 animate-spin text-emerald-600" />
                            ) : (
                              <MessageCircle className="w-3 h-3 text-emerald-600" />
                            )}
                            WhatsApp
                          </button>

                          {/* Copiar PIX */}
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

                          {/* Cancelar Fatura */}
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

                          {/* Excluir Fatura */}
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

      {/* Manual Payment Confirmation Modal */}
      {payTarget && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                <h3 className="font-display text-sm font-bold text-slate-900">
                  Marcar Fatura como Paga
                </h3>
              </div>
              <button
                type="button"
                onClick={() => !markingPaidId && setPayTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-600 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs text-slate-700">
              <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-1">
                <div className="flex justify-between items-center">
                  <span className="text-slate-500">Cliente:</span>
                  <span className="font-semibold text-slate-900">{payTarget.customerName}</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-slate-500">Fatura (TXID):</span>
                  <span className="font-mono text-slate-700">{payTarget.txid}</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-slate-500">Plano:</span>
                  <span className="text-slate-800">{payTarget.planName || 'Mensal'}</span>
                </div>
                <div className="flex justify-between items-center pt-1 border-t border-slate-200">
                  <span className="font-medium text-slate-700">Valor da Fatura:</span>
                  <span className="font-bold text-emerald-700 text-sm">
                    {formatCurrencyBRL(payTarget.amountCents)}
                  </span>
                </div>
              </div>

              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  Forma de Pagamento
                </label>
                <select
                  value={payMethod}
                  onChange={(e) => setPayMethod(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-800 focus:outline-hidden focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
                >
                  {PAYMENT_METHODS.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-2.5">
                <label className="flex items-start gap-2.5 p-3 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={renewCustomerOnPay}
                    onChange={(e) => setRenewCustomerOnPay(e.target.checked)}
                    className="mt-0.5 w-4 h-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                  />
                  <span>
                    <strong className="block text-slate-900">
                      Renovar cliente no painel / servidor externo
                    </strong>
                    <span className="text-[11px] text-slate-500">
                      Adiciona a duração do plano (ex: 30 dias) à data de vencimento e reativa o acesso.
                    </span>
                  </span>
                </label>

                <label className="flex items-start gap-2.5 p-3 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={sendWhatsappOnPay}
                    onChange={(e) => setSendWhatsappOnPay(e.target.checked)}
                    className="mt-0.5 w-4 h-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                  />
                  <span>
                    <strong className="block text-slate-900">
                      Enviar comprovante de pagamento no WhatsApp
                    </strong>
                    <span className="text-[11px] text-slate-500">
                      Envia mensagem com novo vencimento e confirmação da renovação para o cliente.
                    </span>
                  </span>
                </label>
              </div>

              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  Observações (Opcional)
                </label>
                <input
                  type="text"
                  placeholder="Ex: Pago via Pix direto para chave CPF"
                  value={payNotes}
                  onChange={(e) => setPayNotes(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-800 placeholder-slate-400 focus:outline-hidden focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
                />
              </div>
            </div>

            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={Boolean(markingPaidId)}
                onClick={() => setPayTarget(null)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg disabled:opacity-50"
              >
                Voltar
              </button>
              <button
                type="button"
                disabled={Boolean(markingPaidId)}
                onClick={() => void handleConfirmPayManual()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg disabled:opacity-50 shadow-xs"
              >
                {markingPaidId ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5" />
                )}
                {markingPaidId ? 'Processando...' : 'Confirmar Pagamento'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Payment Modal */}
      {bulkPayOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                <h3 className="font-display text-sm font-bold text-slate-900">
                  Baixa em Lote ({activeSelectedIds.length} faturas)
                </h3>
              </div>
              <button
                type="button"
                onClick={() => !bulkPaying && setBulkPayOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-600 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs text-slate-700">
              <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-1">
                <div className="flex justify-between items-center">
                  <span className="text-slate-500">Faturas selecionadas:</span>
                  <span className="font-semibold text-slate-900">
                    {activeSelectedIds.length}
                  </span>
                </div>
                <div className="flex justify-between items-center pt-1 border-t border-slate-200">
                  <span className="font-medium text-slate-700">Valor Total:</span>
                  <span className="font-bold text-emerald-700 text-sm">
                    {formatCurrencyBRL(selectedTotalCents)}
                  </span>
                </div>
              </div>

              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  Forma de Pagamento
                </label>
                <select
                  value={payMethod}
                  onChange={(e) => setPayMethod(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-800 focus:outline-hidden focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
                >
                  {PAYMENT_METHODS.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-2.5">
                <label className="flex items-start gap-2.5 p-3 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={renewCustomerOnPay}
                    onChange={(e) => setRenewCustomerOnPay(e.target.checked)}
                    className="mt-0.5 w-4 h-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                  />
                  <span>
                    <strong className="block text-slate-900">
                      Renovar clientes nos painéis / servidores externos
                    </strong>
                    <span className="text-[11px] text-slate-500">
                      Atualiza os dias de validade e o status dos clientes selecionados.
                    </span>
                  </span>
                </label>

                <label className="flex items-start gap-2.5 p-3 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={sendWhatsappOnPay}
                    onChange={(e) => setSendWhatsappOnPay(e.target.checked)}
                    className="mt-0.5 w-4 h-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                  />
                  <span>
                    <strong className="block text-slate-900">
                      Enviar comprovante de pagamento no WhatsApp
                    </strong>
                    <span className="text-[11px] text-slate-500">
                      Dispara comprovante para clientes que tiverem número de WhatsApp.
                    </span>
                  </span>
                </label>
              </div>

              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  Observações (Opcional)
                </label>
                <input
                  type="text"
                  placeholder="Ex: Baixa manual em lote realizada pelo operador"
                  value={payNotes}
                  onChange={(e) => setPayNotes(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-800 placeholder-slate-400 focus:outline-hidden focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
                />
              </div>
            </div>

            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={bulkPaying}
                onClick={() => setBulkPayOpen(false)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg disabled:opacity-50"
              >
                Voltar
              </button>
              <button
                type="button"
                disabled={bulkPaying}
                onClick={() => void handleConfirmBulkPay()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg disabled:opacity-50 shadow-xs"
              >
                {bulkPaying ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5" />
                )}
                {bulkPaying
                  ? 'Processando...'
                  : `Baixar ${activeSelectedIds.length} Fatura(s)`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Create Manual Invoice Modal */}
      {createModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-white border border-slate-200 rounded-2xl shadow-xl overflow-hidden max-h-[90vh] flex flex-col">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2">
                <Plus className="w-4 h-4 text-slate-900" />
                <h3 className="font-display text-sm font-bold text-slate-900">
                  Criar Nova Fatura
                </h3>
              </div>
              <button
                type="button"
                onClick={() => !creatingInvoice && setCreateModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-600 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs text-slate-700 overflow-y-auto flex-1">
              {loadingDeps ? (
                <div className="py-8 text-center text-slate-500 flex flex-col items-center gap-2">
                  <Loader2 className="w-5 h-5 animate-spin text-slate-600" />
                  <span>Carregando clientes e planos...</span>
                </div>
              ) : (
                <>
                  {/* Customer Selection */}
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">
                      Cliente <span className="text-red-500">*</span>
                    </label>

                    <div className="relative mb-2">
                      <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
                      <input
                        type="text"
                        placeholder="Buscar por nome, usuário ou whatsapp..."
                        value={customerSearch}
                        onChange={(e) => setCustomerSearch(e.target.value)}
                        className="w-full pl-8 pr-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-800 placeholder-slate-400 focus:outline-hidden focus:bg-white focus:border-slate-400"
                      />
                    </div>

                    <select
                      value={selectedCustomerId}
                      onChange={(e) => handleSelectCustomer(e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-800 focus:outline-hidden focus:ring-2 focus:ring-slate-900/10 focus:border-slate-900"
                    >
                      <option value="">Selecione um cliente...</option>
                      {filteredCustomers.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name} ({c.username}) {c.whatsapp ? `· ${c.whatsapp}` : ''}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Plan Selection */}
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">
                      Plano
                    </label>
                    <select
                      value={selectedPlanId}
                      onChange={(e) => handleSelectPlan(e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-800 focus:outline-hidden focus:ring-2 focus:ring-slate-900/10 focus:border-slate-900"
                    >
                      <option value="">Plano Padrão do Cliente</option>
                      {plansList.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} - {formatCurrencyBRL(p.priceCents)} ({p.durationDays} dias)
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Amount & Due Date Grid */}
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block font-medium text-slate-700 mb-1">
                        Valor (R$) <span className="text-red-500">*</span>
                      </label>
                      <input
                        type="text"
                        placeholder="35,00"
                        value={amountBrl}
                        onChange={(e) => setAmountBrl(e.target.value)}
                        className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-800 font-mono focus:outline-hidden focus:ring-2 focus:ring-slate-900/10 focus:border-slate-900"
                      />
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 mb-1">
                        Data de Vencimento
                      </label>
                      <input
                        type="date"
                        value={dueDate}
                        onChange={(e) => setDueDate(e.target.value)}
                        className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-800 focus:outline-hidden focus:ring-2 focus:ring-slate-900/10 focus:border-slate-900"
                      />
                    </div>
                  </div>

                  {/* WhatsApp Checkbox */}
                  <label className="flex items-start gap-2.5 p-3 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={sendWhatsappOnCreate}
                      onChange={(e) => setSendWhatsappOnCreate(e.target.checked)}
                      className="mt-0.5 w-4 h-4 rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                    />
                    <span>
                      <strong className="block text-slate-900">
                        Enviar cobrança no WhatsApp imediatamente
                      </strong>
                      <span className="text-[11px] text-slate-500">
                        Dispara a mensagem formatada com o código PIX Copia e Cola e link de pagamento.
                      </span>
                    </span>
                  </label>

                  {/* Observações */}
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">
                      Observações (Opcional)
                    </label>
                    <input
                      type="text"
                      placeholder="Ex: Cobrança avulsa referente a ponto adicional"
                      value={createNotes}
                      onChange={(e) => setCreateNotes(e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-800 placeholder-slate-400 focus:outline-hidden focus:ring-2 focus:ring-slate-900/10 focus:border-slate-900"
                    />
                  </div>
                </>
              )}
            </div>

            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-2 shrink-0">
              <button
                type="button"
                disabled={creatingInvoice}
                onClick={() => setCreateModalOpen(false)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={creatingInvoice || !selectedCustomerId}
                onClick={() => void handleConfirmCreateInvoice()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg disabled:opacity-50 shadow-xs"
              >
                {creatingInvoice ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Plus className="w-3.5 h-3.5" />
                )}
                {creatingInvoice ? 'Gerando...' : 'Gerar Fatura'}
              </button>
            </div>
          </div>
        </div>
      )}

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
                {cancelingId ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Ban className="w-3.5 h-3.5" />
                )}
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
                  <strong className="font-mono text-slate-900">
                    {deleteDialog.invoice.txid}
                  </strong>{' '}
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
                        <strong className="text-red-700 tabular-nums">
                          {deleteDialog.count}
                        </strong>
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
                {deleting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Trash2 className="w-3.5 h-3.5" />
                )}
                {deleting ? 'Excluindo...' : 'Confirmar Exclusão'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
