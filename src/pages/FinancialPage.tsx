import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import {
  ArrowDownCircle,
  ArrowUpCircle,
  Copy,
  ExternalLink,
  FileText,
  Plus,
  QrCode,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { api } from '../lib/api';
import type {
  FinancialTransaction,
  InvoiceItem,
  InvoiceStage,
  PixCharge,
  Quote,
  QuoteItem,
} from '../types';
import { PixModal } from '../components/PixModal';
import { formatCurrencyBRL } from '../components/StatusLabel';

interface FinancialPageProps {
  mode: 'invoices' | 'extra' | 'quotes';
  onNotify: (type: 'success' | 'error', message: string) => void;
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

export function FinancialPage({ mode, onNotify }: FinancialPageProps) {
  // Invoices state
  const [invoices, setInvoices] = useState<InvoiceItem[]>([]);
  const [invoiceFilter, setInvoiceFilter] = useState('ALL');

  // Extra transactions state
  const [transactions, setTransactions] = useState<FinancialTransaction[]>([]);
  const [txTypeFilter, setTxTypeFilter] = useState<'ALL' | 'INCOME' | 'EXPENSE'>('ALL');
  const [txType, setTxType] = useState<'INCOME' | 'EXPENSE'>('EXPENSE');
  const [txCategory, setTxCategory] = useState('Créditos de Painel');
  const [txDescription, setTxDescription] = useState('');
  const [txAmountBrl, setTxAmountBrl] = useState('');
  const [txDate, setTxDate] = useState(() => new Date().toISOString().slice(0, 10));

  // Quotes state
  const [quotes, setQuotes] = useState<Quote[]>([]);
  const [qCustomerName, setQCustomerName] = useState('');
  const [qCustomerPhone, setQCustomerPhone] = useState('');
  const [qItems, setQItems] = useState<Array<{ description: string; qty: number; unitPriceBrl: string }>>([
    { description: 'Assinatura Mensal', qty: 1, unitPriceBrl: '35.00' },
  ]);

  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [pixData, setPixData] = useState<{
    charge: PixCharge;
    title: string;
    subtitle?: string;
    paymentUrl?: string;
  } | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      if (mode === 'invoices') {
        const res = await api.getInvoices(invoiceFilter);
        setInvoices(res.items);
      } else if (mode === 'extra') {
        const res = await api.getFinancialTransactions(txTypeFilter);
        setTransactions(res.items);
      } else {
        const res = await api.getQuotes();
        setQuotes(res.items);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao carregar dados financeiros.');
    } finally {
      setLoading(false);
    }
  }, [mode, invoiceFilter, txTypeFilter, onNotify]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const txTotals = useMemo(() => {
    return transactions.reduce(
      (acc, tr) => {
        if (tr.type === 'INCOME') acc.income += tr.amountCents;
        else acc.expense += tr.amountCents;
        return acc;
      },
      { income: 0, expense: 0 },
    );
  }, [transactions]);

  const handleCreateTransaction = async (e: FormEvent) => {
    e.preventDefault();
    const numeric = Number.parseFloat(txAmountBrl.replace(',', '.'));
    if (!txDescription.trim() || !Number.isFinite(numeric) || numeric <= 0) {
      onNotify('error', 'Informe descrição e valor válido em reais.');
      return;
    }
    setSubmitting(true);
    try {
      await api.createFinancialTransaction({
        type: txType,
        category: txCategory.trim() || 'Geral',
        description: txDescription.trim(),
        amountCents: Math.round(numeric * 100),
        date: txDate,
      });
      setTxDescription('');
      setTxAmountBrl('');
      onNotify('success', 'Lançamento financeiro registrado.');
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao salvar lançamento.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteTransaction = async (id: string) => {
    try {
      await api.deleteFinancialTransaction(id);
      onNotify('success', 'Lançamento removido.');
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao excluir.');
    }
  };

  const handleCreateQuote = async (e: FormEvent) => {
    e.preventDefault();
    const items: QuoteItem[] = qItems
      .map((it) => ({
        description: it.description.trim(),
        qty: Math.max(1, Number(it.qty) || 1),
        unitPriceCents: Math.round((Number.parseFloat(it.unitPriceBrl.replace(',', '.')) || 0) * 100),
      }))
      .filter((it) => it.description && it.unitPriceCents >= 100);

    if (!qCustomerName.trim() || items.length === 0) {
      onNotify('error', 'Informe cliente e ao menos 1 item válido (mínimo R$ 1,00).');
      return;
    }

    setSubmitting(true);
    try {
      await api.createQuote({
        customerName: qCustomerName.trim(),
        customerPhone: qCustomerPhone.trim(),
        items,
      });
      setQCustomerName('');
      setQCustomerPhone('');
      setQItems([{ description: 'Assinatura Mensal', qty: 1, unitPriceBrl: '35.00' }]);
      onNotify('success', 'Orçamento criado com sucesso.');
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao criar orçamento.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleQuoteStatus = async (quote: Quote, status: Quote['status']) => {
    try {
      await api.updateQuote(quote.id, { status });
      onNotify('success', `Orçamento atualizado para ${status}.`);
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao atualizar orçamento.');
    }
  };

  const handleConvertQuotePix = async (quote: Quote) => {
    setSubmitting(true);
    try {
      const res = await api.convertQuoteToPix(quote.id);
      setPixData({
        charge: res.charge,
        title: `PIX Orçamento — ${quote.customerName}`,
        subtitle: `Total ${formatCurrencyBRL(quote.totalCents)}`,
        paymentUrl: res.paymentUrl,
      });
      onNotify('success', 'Orçamento convertido em cobrança PIX!');
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao converter orçamento em PIX.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteQuote = async (id: string) => {
    try {
      await api.deleteQuote(id);
      onNotify('success', 'Orçamento removido.');
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao excluir orçamento.');
    }
  };

  const copyText = async (text: string, msg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify('success', msg);
    } catch {
      onNotify('error', 'Não foi possível copiar.');
    }
  };

  if (mode === 'invoices') {
    const paidSum = invoices
      .filter((i) => i.status === 'PAID')
      .reduce((acc, i) => acc + i.amountCents, 0);
    const pendingSum = invoices
      .filter((i) => i.status === 'PENDING')
      .reduce((acc, i) => acc + i.amountCents, 0);

    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="font-display text-xl font-bold text-slate-900">
              Financeiro · Entradas e Faturas PIX
            </h2>
            <p className="text-sm text-slate-600">
              Controle de faturas emitidas pela régua automática, cobranças manuais e links públicos.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadData()}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Atualizar
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="bg-white border border-slate-200 border-t-4 border-t-emerald-500 rounded-xl p-4">
            <p className="text-xs text-slate-500">Faturas Pagas</p>
            <p className="mt-1 font-display text-2xl font-bold text-emerald-700 tabular-nums">
              {formatCurrencyBRL(paidSum)}
            </p>
          </div>
          <div className="bg-white border border-slate-200 border-t-4 border-t-amber-500 rounded-xl p-4">
            <p className="text-xs text-slate-500">Faturas Pendentes</p>
            <p className="mt-1 font-display text-2xl font-bold text-amber-700 tabular-nums">
              {formatCurrencyBRL(pendingSum)}
            </p>
          </div>
          <div className="bg-white border border-slate-200 border-t-4 border-t-sky-500 rounded-xl p-4">
            <p className="text-xs text-slate-500">Total de Faturas Listadas</p>
            <p className="mt-1 font-display text-2xl font-bold text-slate-900 tabular-nums">
              {invoices.length}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: 'ALL', label: 'Todas' },
            { id: 'PENDING', label: 'Pendentes' },
            { id: 'PAID', label: 'Pagas' },
            { id: 'EXPIRED', label: 'Expiradas' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setInvoiceFilter(tab.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg border ${
                invoiceFilter === tab.id
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <th className="py-3 px-4">Cliente / TXID</th>
                  <th className="py-3 px-4">Estágio</th>
                  <th className="py-3 px-4">Vencimento</th>
                  <th className="py-3 px-4">Valor</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {loading ? (
                  <tr>
                    <td colSpan={6} className="p-8 text-center text-slate-400">
                      Carregando faturas...
                    </td>
                  </tr>
                ) : invoices.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="p-8 text-center text-slate-500">
                      Nenhuma fatura encontrada.
                    </td>
                  </tr>
                ) : (
                  invoices.map((inv) => (
                    <tr key={inv.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4">
                        <p className="font-medium text-slate-900">{inv.customerName}</p>
                        <p className="text-xs font-mono text-slate-500">
                          {inv.txid} · {inv.planName || 'Assinatura'}
                        </p>
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-700">
                        {STAGE_LABELS[inv.stage] || inv.stage}
                      </td>
                      <td className="py-3 px-4 text-xs font-mono tabular-nums text-slate-600">
                        {new Date(inv.dueDate).toLocaleDateString('pt-BR')}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums font-semibold text-slate-900">
                        {formatCurrencyBRL(inv.amountCents)}
                      </td>
                      <td className="py-3 px-4 text-xs font-semibold">
                        <span
                          className={
                            inv.status === 'PAID'
                              ? 'text-emerald-700'
                              : inv.status === 'PENDING'
                                ? 'text-amber-700'
                                : 'text-slate-500'
                          }
                        >
                          {inv.status === 'PAID' ? 'Paga' : inv.status === 'PENDING' ? 'Pendente' : inv.status}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right">
                        {inv.brCode && inv.status === 'PENDING' && (
                          <button
                            type="button"
                            onClick={() => void copyText(inv.brCode, 'Código PIX copiado!')}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md"
                          >
                            <Copy className="w-3.5 h-3.5" />
                            Copiar PIX
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    );
  }

  if (mode === 'extra') {
    return (
      <div className="space-y-6">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900">
            Financeiro Extra · Despesas e Receitas Avulsas
          </h2>
          <p className="text-sm text-slate-600">
            Registre compras de créditos de painel, servidores, chips/API e entradas extras para
            compor o Lucro Líquido do Dashboard.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="bg-white border border-slate-200 border-t-4 border-t-sky-500 rounded-xl p-4">
            <p className="text-xs text-slate-500">Receitas Avulsas</p>
            <p className="mt-1 font-display text-2xl font-bold text-sky-700 tabular-nums">
              {formatCurrencyBRL(txTotals.income)}
            </p>
          </div>
          <div className="bg-white border border-slate-200 border-t-4 border-t-red-500 rounded-xl p-4">
            <p className="text-xs text-slate-500">Despesas Registradas</p>
            <p className="mt-1 font-display text-2xl font-bold text-red-700 tabular-nums">
              {formatCurrencyBRL(txTotals.expense)}
            </p>
          </div>
          <div className="bg-white border border-slate-200 border-t-4 border-t-emerald-500 rounded-xl p-4">
            <p className="text-xs text-slate-500">Saldo Extra</p>
            <p className="mt-1 font-display text-2xl font-bold text-slate-900 tabular-nums">
              {formatCurrencyBRL(txTotals.income - txTotals.expense)}
            </p>
          </div>
        </div>

        <form
          onSubmit={handleCreateTransaction}
          className="bg-white border border-slate-200 rounded-xl p-5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 items-end"
        >
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Tipo</label>
            <select
              value={txType}
              onChange={(e) => {
                const next = e.target.value as 'INCOME' | 'EXPENSE';
                setTxType(next);
                setTxCategory(next === 'EXPENSE' ? 'Créditos de Painel' : 'Receita Avulsa');
              }}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
            >
              <option value="EXPENSE">Saída / Despesa</option>
              <option value="INCOME">Entrada / Receita</option>
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Categoria</label>
            <input
              type="text"
              required
              value={txCategory}
              onChange={(e) => setTxCategory(e.target.value)}
              placeholder="Créditos, Servidor, Chip"
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
            />
          </div>

          <div className="lg:col-span-2">
            <label className="block text-xs font-medium text-slate-700 mb-1">Descrição</label>
            <input
              type="text"
              required
              value={txDescription}
              onChange={(e) => setTxDescription(e.target.value)}
              placeholder="Ex: Compra de 100 créditos painel"
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Valor (R$)</label>
            <input
              type="text"
              required
              value={txAmountBrl}
              onChange={(e) => setTxAmountBrl(e.target.value)}
              placeholder="150,00"
              className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
            />
          </div>

          <div className="flex gap-2">
            <input
              type="date"
              value={txDate}
              onChange={(e) => setTxDate(e.target.value)}
              className="w-full px-2.5 py-2 text-xs font-mono border border-slate-200 rounded-lg"
            />
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg shrink-0 disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              Lançar
            </button>
          </div>
        </form>

        <div className="flex items-center gap-1.5">
          {(
            [
              { id: 'ALL', label: 'Todos' },
              { id: 'INCOME', label: 'Entradas' },
              { id: 'EXPENSE', label: 'Saídas' },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTxTypeFilter(t.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg border ${
                txTypeFilter === t.id
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <th className="py-3 px-4">Data</th>
                  <th className="py-3 px-4">Tipo</th>
                  <th className="py-3 px-4">Categoria</th>
                  <th className="py-3 px-4">Descrição</th>
                  <th className="py-3 px-4">Valor</th>
                  <th className="py-3 px-4 text-right">Ação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {transactions.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="p-8 text-center text-slate-500">
                      Nenhum lançamento registrado.
                    </td>
                  </tr>
                ) : (
                  transactions.map((tr) => (
                    <tr key={tr.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-600">
                        {new Date(`${tr.date}T12:00:00`).toLocaleDateString('pt-BR')}
                      </td>
                      <td className="py-3 px-4">
                        {tr.type === 'INCOME' ? (
                          <span className="inline-flex items-center gap-1 text-xs font-semibold text-sky-700">
                            <ArrowUpCircle className="w-3.5 h-3.5" />
                            Entrada
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-xs font-semibold text-red-700">
                            <ArrowDownCircle className="w-3.5 h-3.5" />
                            Saída
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-xs font-medium text-slate-700">{tr.category}</td>
                      <td className="py-3 px-4 text-slate-800">{tr.description}</td>
                      <td
                        className={`py-3 px-4 font-mono tabular-nums font-semibold ${
                          tr.type === 'INCOME' ? 'text-sky-700' : 'text-red-700'
                        }`}
                      >
                        {tr.type === 'EXPENSE' ? '−' : '+'}
                        {formatCurrencyBRL(tr.amountCents)}
                      </td>
                      <td className="py-3 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => void handleDeleteTransaction(tr.id)}
                          className="p-1.5 text-red-600 hover:bg-red-50 rounded-md"
                          aria-label="Excluir lançamento"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    );
  }

  // Quotes mode
  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-xl font-bold text-slate-900">Orçamentos</h2>
        <p className="text-sm text-slate-600">
          Crie propostas comerciais para clientes e converta qualquer orçamento em cobrança PIX com 1
          clique.
        </p>
      </div>

      <form
        onSubmit={handleCreateQuote}
        className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
      >
        <h3 className="font-display text-sm font-bold text-slate-900 flex items-center gap-2">
          <FileText className="w-4 h-4 text-blue-700" />
          Novo Orçamento
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Nome do Cliente</label>
            <input
              type="text"
              required
              value={qCustomerName}
              onChange={(e) => setQCustomerName(e.target.value)}
              placeholder="Ex: Carlos Revenda"
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              WhatsApp do Cliente
            </label>
            <input
              type="text"
              value={qCustomerPhone}
              onChange={(e) => setQCustomerPhone(e.target.value)}
              placeholder="5511999998888"
              className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
            />
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <label className="text-xs font-medium text-slate-700">Itens do Orçamento</label>
            <button
              type="button"
              onClick={() =>
                setQItems((prev) => [...prev, { description: '', qty: 1, unitPriceBrl: '30.00' }])
              }
              className="text-xs font-medium text-blue-700 hover:underline"
            >
              + Adicionar item
            </button>
          </div>
          {qItems.map((it, idx) => (
            <div key={idx} className="grid grid-cols-12 gap-2 items-center">
              <input
                type="text"
                required
                value={it.description}
                onChange={(e) =>
                  setQItems((prev) =>
                    prev.map((row, i) => (i === idx ? { ...row, description: e.target.value } : row)),
                  )
                }
                placeholder="Descrição do pacote/serviço"
                className="col-span-6 px-3 py-2 text-sm border border-slate-200 rounded-lg"
              />
              <input
                type="number"
                min={1}
                value={it.qty}
                onChange={(e) =>
                  setQItems((prev) =>
                    prev.map((row, i) =>
                      i === idx ? { ...row, qty: Number.parseInt(e.target.value, 10) || 1 } : row,
                    ),
                  )
                }
                className="col-span-2 px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
              />
              <input
                type="text"
                required
                value={it.unitPriceBrl}
                onChange={(e) =>
                  setQItems((prev) =>
                    prev.map((row, i) => (i === idx ? { ...row, unitPriceBrl: e.target.value } : row)),
                  )
                }
                placeholder="Valor unitário"
                className="col-span-3 px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
              />
              <div className="col-span-1 text-right">
                {qItems.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setQItems((prev) => prev.filter((_, i) => i !== idx))}
                    className="p-1.5 text-red-600 hover:bg-red-50 rounded"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>

        <div className="flex justify-end pt-2">
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50"
          >
            <Plus className="w-3.5 h-3.5" />
            Criar Orçamento
          </button>
        </div>
      </form>

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                <th className="py-3 px-4">Cliente</th>
                <th className="py-3 px-4">Itens</th>
                <th className="py-3 px-4">Total</th>
                <th className="py-3 px-4">Validade</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Ações</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {quotes.length === 0 ? (
                <tr>
                  <td colSpan={6} className="p-8 text-center text-slate-500">
                    Nenhum orçamento cadastrado.
                  </td>
                </tr>
              ) : (
                quotes.map((q) => (
                  <tr key={q.id} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4">
                      <p className="font-medium text-slate-900">{q.customerName}</p>
                      <p className="text-xs font-mono text-slate-500">{q.customerPhone || '—'}</p>
                    </td>
                    <td className="py-3 px-4 text-xs text-slate-700">
                      {q.items.map((it) => `${it.qty}x ${it.description}`).join(', ')}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums font-semibold text-slate-900">
                      {formatCurrencyBRL(q.totalCents)}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-600">
                      {new Date(q.validUntil).toLocaleDateString('pt-BR')}
                    </td>
                    <td className="py-3 px-4">
                      <select
                        value={q.status}
                        onChange={(e) => void handleQuoteStatus(q, e.target.value as Quote['status'])}
                        className="px-2 py-1 text-xs font-medium border border-slate-200 rounded bg-white"
                      >
                        <option value="DRAFT">Rascunho</option>
                        <option value="SENT">Enviado</option>
                        <option value="APPROVED">Aprovado</option>
                        <option value="CONVERTED">Convertido em PIX</option>
                      </select>
                    </td>
                    <td className="py-3 px-4 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => void handleConvertQuotePix(q)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-800 rounded-md"
                        >
                          <QrCode className="w-3.5 h-3.5" />
                          Converter em PIX
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteQuote(q.id)}
                          className="p-1.5 text-red-600 hover:bg-red-50 rounded-md"
                          aria-label="Excluir orçamento"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {pixData?.paymentUrl && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-emerald-900">
            <strong>Link Público do Checkout PIX:</strong>{' '}
            <span className="font-mono">{pixData.paymentUrl}</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void copyText(pixData.paymentUrl!, 'Link público PIX copiado!')}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-emerald-800 bg-white border border-emerald-300 rounded-lg"
            >
              <Copy className="w-3.5 h-3.5" />
              Copiar Link
            </button>
            <a
              href={pixData.paymentUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-emerald-700 rounded-lg"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              Abrir
            </a>
          </div>
        </div>
      )}

      <PixModal
        open={Boolean(pixData)}
        charge={pixData?.charge || null}
        title={pixData?.title}
        subtitle={pixData?.subtitle}
        onClose={() => setPixData(null)}
        onPaymentConfirmed={() => {
          onNotify('success', 'PIX do orçamento confirmado!');
          void loadData();
        }}
      />
    </div>
  );
}
