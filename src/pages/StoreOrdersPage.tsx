import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  ExternalLink,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { api } from '../lib/api';
import type { PixCharge, StoreItem, StoreOrder } from '../types';
import { PixModal } from '../components/PixModal';
import { formatCurrencyBRL } from '../components/StatusLabel';

interface StoreOrdersPageProps {
  onNotify: (type: 'success' | 'error', message: string) => void;
}

export function StoreOrdersPage({ onNotify }: StoreOrdersPageProps) {
  const [orders, setOrders] = useState<StoreOrder[]>([]);
  const [items, setItems] = useState<StoreItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [itemId, setItemId] = useState('');
  const [buyerName, setBuyerName] = useState('');
  const [buyerWhatsapp, setBuyerWhatsapp] = useState('');
  const [quantity, setQuantity] = useState(1);
  const [submitting, setSubmitting] = useState(false);

  const [pixData, setPixData] = useState<{
    charge: PixCharge;
    title: string;
    subtitle: string;
  } | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [ordRes, itmRes] = await Promise.all([api.getStoreOrders(), api.getStoreItems()]);
      setOrders(ordRes.items);
      const activeItems = itmRes.items.filter((i) => i.active);
      setItems(activeItems);
      if (activeItems.length > 0 && !itemId) {
        setItemId(activeItems[0].id);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao carregar vendas da loja.');
    } finally {
      setLoading(false);
    }
  }, [itemId, onNotify]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleCreateOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!itemId || !buyerName.trim()) {
      onNotify('error', 'Selecione um item e informe o comprador.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.createStoreOrder({
        itemId,
        buyerName: buyerName.trim(),
        buyerWhatsapp: buyerWhatsapp.trim(),
        quantity,
      });
      setBuyerName('');
      setBuyerWhatsapp('');
      setQuantity(1);
      setPixData({
        charge: res.charge,
        title: `Pedido Loja — ${res.order.itemName}`,
        subtitle: `${res.order.buyerName} · ${formatCurrencyBRL(res.order.totalCents)}`,
      });
      onNotify('success', 'Pedido criado com sucesso!');
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao criar pedido.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSimulateOrderPay = async (order: StoreOrder) => {
    try {
      await api.simulatePublicPay(order.chargeToken);
      onNotify('success', 'Pagamento confirmado e entrega disparada!');
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao confirmar pagamento.');
    }
  };

  const handleDeleteOrder = async (id: string) => {
    try {
      await api.deleteStoreOrder(id);
      onNotify('success', 'Pedido removido.');
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao excluir pedido.');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900">Vendas da Loja</h2>
          <p className="text-sm text-slate-600">
            Acompanhe pedidos, vouchers entregues automaticamente e status de envio no WhatsApp.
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

      {/* Quick Order Form */}
      <form
        onSubmit={handleCreateOrder}
        className="bg-white border border-slate-200 rounded-xl p-5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end"
      >
        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">Produto</label>
          <select
            value={itemId}
            onChange={(e) => setItemId(e.target.value)}
            className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
          >
            {items.length === 0 ? (
              <option value="">Nenhum item ativo</option>
            ) : (
              items.map((it) => (
                <option key={it.id} value={it.id}>
                  {it.name} ({formatCurrencyBRL(it.priceCents)})
                </option>
              ))
            )}
          </select>
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">Comprador</label>
          <input
            type="text"
            required
            value={buyerName}
            onChange={(e) => setBuyerName(e.target.value)}
            placeholder="Nome completo"
            className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
          />
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">WhatsApp</label>
          <input
            type="text"
            required
            value={buyerWhatsapp}
            onChange={(e) => setBuyerWhatsapp(e.target.value)}
            placeholder="5511999998888"
            className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
          />
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">Quantidade</label>
          <input
            type="number"
            min={1}
            value={quantity}
            onChange={(e) => setQuantity(Math.max(1, Number.parseInt(e.target.value, 10) || 1))}
            className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
          />
        </div>

        <button
          type="submit"
          disabled={submitting || items.length === 0}
          className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50"
        >
          <Plus className="w-3.5 h-3.5" />
          {submitting ? 'Gerando...' : 'Criar Pedido PIX'}
        </button>
      </form>

      {/* Orders Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                <th className="py-3 px-4">Comprador / Produto</th>
                <th className="py-3 px-4">Total</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Vouchers Entregues</th>
                <th className="py-3 px-4">WhatsApp</th>
                <th className="py-3 px-4 text-right">Ações</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {orders.length === 0 ? (
                <tr>
                  <td colSpan={6} className="p-8 text-center text-slate-500">
                    Nenhuma venda registrada na loja ainda.
                  </td>
                </tr>
              ) : (
                orders.map((ord) => {
                  const payUrl = `${window.location.origin}/pagar/${ord.chargeToken}`;
                  const isPaid = ord.status === 'PAID' || ord.status === 'DELIVERED';
                  return (
                    <tr key={ord.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4">
                        <p className="font-medium text-slate-900">{ord.buyerName}</p>
                        <p className="text-xs text-slate-500">
                          {ord.itemName} (x{ord.quantity}) ·{' '}
                          <span className="font-mono">{ord.txid}</span>
                        </p>
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums font-semibold text-slate-900">
                        {formatCurrencyBRL(ord.totalCents)}
                      </td>
                      <td className="py-3 px-4 text-xs font-semibold">
                        <span
                          className={
                            isPaid
                              ? 'text-emerald-700'
                              : ord.status === 'PENDING'
                                ? 'text-amber-700'
                                : 'text-slate-500'
                          }
                        >
                          {ord.status === 'DELIVERED'
                            ? 'Pago & Entregue'
                            : ord.status === 'PAID'
                              ? 'Pago'
                              : 'Pendente'}
                        </span>
                      </td>
                      <td className="py-3 px-4 font-mono text-xs text-slate-700">
                        {ord.deliveredVouchers.length > 0 ? (
                          <div className="space-y-0.5">
                            {ord.deliveredVouchers.map((v, i) => (
                              <div key={i} className="text-emerald-800 font-medium">
                                {v}
                              </div>
                            ))}
                          </div>
                        ) : (
                          <span className="text-slate-400">Aguardando PIX</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-600">
                        {ord.whatsappDelivered ? (
                          <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Enviado
                          </span>
                        ) : (
                          <span>Pendente</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              navigator.clipboard.writeText(payUrl);
                              onNotify('success', 'Link de pagamento copiado!');
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md"
                            title="Copiar link público PIX"
                          >
                            <Copy className="w-3 h-3" />
                            Link
                          </button>
                          <a
                            href={payUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="p-1.5 text-blue-700 hover:bg-blue-50 rounded-md"
                            title="Abrir checkout público"
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                          </a>
                          {ord.status === 'PENDING' && Boolean(ord.sandbox) && (
                            <button
                              type="button"
                              onClick={() => void handleSimulateOrderPay(ord)}
                              className="px-2.5 py-1.5 text-xs font-medium text-emerald-800 bg-emerald-50 hover:bg-emerald-100 rounded-md"
                            >
                              Simular Pago
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleDeleteOrder(ord.id)}
                            className="p-1.5 text-red-600 hover:bg-red-50 rounded-md"
                            aria-label="Excluir pedido"
                          >
                            <Trash2 className="w-4 h-4" />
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
      </div>

      <PixModal
        open={Boolean(pixData)}
        charge={pixData?.charge || null}
        title={pixData?.title}
        subtitle={pixData?.subtitle}
        onClose={() => setPixData(null)}
        onPaymentConfirmed={() => {
          onNotify('success', 'Pagamento confirmado e voucher entregue!');
          void loadData();
        }}
      />
    </div>
  );
}
