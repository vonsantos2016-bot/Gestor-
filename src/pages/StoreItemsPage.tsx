import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  Copy,
  Edit3,
  ExternalLink,
  Package,
  Plus,
  QrCode,
  ShoppingBag,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import type { PixCharge, StoreItem, StoreItemCategory } from '../types';
import { PixModal } from '../components/PixModal';
import { formatCurrencyBRL } from '../components/StatusLabel';

interface StoreItemsPageProps {
  onNotify: (type: 'success' | 'error', message: string) => void;
}

const CATEGORY_LABELS: Record<StoreItemCategory, string> = {
  CREDITS: 'Créditos de Painel',
  APP_CODE: 'Código de Aplicativo',
  EXTRA_SCREEN: 'Tela Extra / Ponto Adicional',
  OTHER: 'Outro Produto Digital',
};

export function StoreItemsPage({ onNotify }: StoreItemsPageProps) {
  const [items, setItems] = useState<StoreItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<StoreItem | null>(null);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<StoreItemCategory>('CREDITS');
  const [priceBrl, setPriceBrl] = useState('50.00');
  const [deliveryMode, setDeliveryMode] = useState<'VOUCHER_STOCK' | 'DYNAMIC_CODE'>('VOUCHER_STOCK');
  const [vouchersText, setVouchersText] = useState('');
  const [dynamicPrefix, setDynamicPrefix] = useState('APP-');
  const [active, setActive] = useState(true);
  const [saving, setSaving] = useState(false);

  // Quick Sell via PIX modal
  const [sellTarget, setSellTarget] = useState<StoreItem | null>(null);
  const [buyerName, setBuyerName] = useState('');
  const [buyerWhatsapp, setBuyerWhatsapp] = useState('');
  const [quantity, setQuantity] = useState(1);
  const [creatingOrder, setCreatingOrder] = useState(false);
  const [pixData, setPixData] = useState<{
    charge: PixCharge;
    title: string;
    subtitle: string;
    paymentUrl: string;
  } | null>(null);

  const loadItems = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getStoreItems();
      setItems(res.items);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao carregar itens da loja.');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadItems();
  }, [loadItems]);

  const openCreate = () => {
    setEditing(null);
    setName('');
    setDescription('');
    setCategory('CREDITS');
    setPriceBrl('50.00');
    setDeliveryMode('VOUCHER_STOCK');
    setVouchersText('');
    setDynamicPrefix('APP-');
    setActive(true);
    setModalOpen(true);
  };

  const openEdit = (item: StoreItem) => {
    setEditing(item);
    setName(item.name);
    setDescription(item.description);
    setCategory(item.category);
    setPriceBrl((item.priceCents / 100).toFixed(2));
    setDeliveryMode(item.deliveryMode);
    setVouchersText((item.vouchers || []).join('\n'));
    setDynamicPrefix(item.dynamicPrefix || 'APP-');
    setActive(item.active);
    setModalOpen(true);
  };

  const handleSaveItem = async (e: FormEvent) => {
    e.preventDefault();
    const numeric = Number.parseFloat(priceBrl.replace(',', '.'));
    if (!name.trim() || !Number.isFinite(numeric) || numeric < 1) {
      onNotify('error', 'Informe nome e valor mínimo de R$ 1,00.');
      return;
    }

    const vouchers = vouchersText
      .split(/\r?\n/)
      .map((v) => v.trim())
      .filter(Boolean);

    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        description: description.trim(),
        category,
        priceCents: Math.round(numeric * 100),
        deliveryMode,
        vouchers,
        dynamicPrefix: deliveryMode === 'DYNAMIC_CODE' ? dynamicPrefix.trim() || 'CODE-' : undefined,
        active,
      };
      if (editing) {
        await api.updateStoreItem(editing.id, payload);
        onNotify('success', 'Item da loja atualizado.');
      } else {
        await api.createStoreItem(payload);
        onNotify('success', 'Item cadastrado na loja.');
      }
      setModalOpen(false);
      await loadItems();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao salvar item.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await api.deleteStoreItem(id);
      onNotify('success', 'Item removido da loja.');
      await loadItems();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao remover item.');
    }
  };

  const handleQuickSell = async (e: FormEvent) => {
    e.preventDefault();
    if (!sellTarget || !buyerName.trim()) return;
    setCreatingOrder(true);
    try {
      const res = await api.createStoreOrder({
        itemId: sellTarget.id,
        buyerName: buyerName.trim(),
        buyerWhatsapp: buyerWhatsapp.trim(),
        quantity,
      });
      setSellTarget(null);
      setBuyerName('');
      setBuyerWhatsapp('');
      setQuantity(1);
      setPixData({
        charge: res.charge,
        title: `Venda Loja — ${res.order.itemName}`,
        subtitle: `${res.order.buyerName} · Qtd ${res.order.quantity}`,
        paymentUrl: res.paymentUrl,
      });
      onNotify('success', 'Pedido PIX gerado! Ao pagar, o código é entregue automaticamente.');
      await loadItems();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao gerar pedido.');
    } finally {
      setCreatingOrder(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900">
            Loja · Itens Digitais & Entrega Automática
          </h2>
          <p className="text-sm text-slate-600">
            Cadastre pacotes de créditos, códigos de aplicativos e telas extras com baixa de estoque e
            envio automático no WhatsApp após pagamento PIX.
          </p>
        </div>

        <button
          type="button"
          onClick={openCreate}
          className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg"
        >
          <Plus className="w-4 h-4" />
          Novo Item da Loja
        </button>
      </div>

      {loading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {[1, 2, 3].map((n) => (
            <div key={n} className="h-44 bg-white border border-slate-200 rounded-xl animate-pulse" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center space-y-3">
          <Package className="w-8 h-8 text-slate-400 mx-auto" />
          <p className="text-sm font-medium text-slate-900">Nenhum produto cadastrado na loja</p>
          <p className="text-xs text-slate-500">
            Crie seu primeiro pacote de créditos ou voucher digital para vender via PIX.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {items.map((item) => (
            <div
              key={item.id}
              className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between gap-4"
            >
              <div className="space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-xs font-medium text-blue-700">
                      {CATEGORY_LABELS[item.category]}
                    </p>
                    <h3 className="font-display text-base font-bold text-slate-900">{item.name}</h3>
                  </div>
                  <span
                    className={`text-xs font-semibold ${
                      item.active ? 'text-emerald-700' : 'text-slate-400'
                    }`}
                  >
                    {item.active ? 'Ativo' : 'Inativo'}
                  </span>
                </div>

                {item.description && (
                  <p className="text-xs text-slate-600 line-clamp-2">{item.description}</p>
                )}

                <div className="pt-2 flex items-baseline justify-between border-t border-slate-100">
                  <span className="font-display text-xl font-bold text-slate-900 tabular-nums">
                    {formatCurrencyBRL(item.priceCents)}
                  </span>
                  <span className="text-xs font-mono text-slate-500 tabular-nums">
                    {item.deliveryMode === 'VOUCHER_STOCK'
                      ? `${item.vouchers.length} em estoque`
                      : `Dinâmico (${item.dynamicPrefix || 'CODE-'})`}
                  </span>
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => {
                    setSellTarget(item);
                    setQuantity(1);
                  }}
                  disabled={!item.active}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg disabled:opacity-50"
                >
                  <QrCode className="w-3.5 h-3.5" />
                  Vender via PIX
                </button>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => openEdit(item)}
                    className="p-1.5 text-slate-600 hover:bg-slate-100 rounded-md"
                    aria-label="Editar item"
                  >
                    <Edit3 className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(item.id)}
                    className="p-1.5 text-red-600 hover:bg-red-50 rounded-md"
                    aria-label="Excluir item"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {pixData?.paymentUrl && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-emerald-900">
            <strong>Link de Checkout do Pedido:</strong>{' '}
            <span className="font-mono">{pixData.paymentUrl}</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                navigator.clipboard.writeText(pixData.paymentUrl);
                onNotify('success', 'Link copiado!');
              }}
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
              Abrir Checkout
            </a>
          </div>
        </div>
      )}

      {/* Create / Edit Item Modal */}
      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50">
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-lg bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xl"
          >
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-bold text-slate-900">
                {editing ? 'Editar Item da Loja' : 'Novo Item da Loja'}
              </h3>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveItem} className="p-6 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Nome</label>
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Ex: Pacote 10 Créditos"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Categoria</label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value as StoreItemCategory)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="CREDITS">Créditos de Painel</option>
                    <option value="APP_CODE">Código de Aplicativo</option>
                    <option value="EXTRA_SCREEN">Tela Extra</option>
                    <option value="OTHER">Outro</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Descrição</label>
                <input
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Instruções ou detalhes do produto"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Preço (R$)</label>
                  <input
                    type="text"
                    required
                    value={priceBrl}
                    onChange={(e) => setPriceBrl(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Modo de Entrega
                  </label>
                  <select
                    value={deliveryMode}
                    onChange={(e) =>
                      setDeliveryMode(e.target.value as 'VOUCHER_STOCK' | 'DYNAMIC_CODE')
                    }
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="VOUCHER_STOCK">Estoque de Vouchers (1 por linha)</option>
                    <option value="DYNAMIC_CODE">Geração Dinâmica de Código</option>
                  </select>
                </div>
              </div>

              {deliveryMode === 'VOUCHER_STOCK' ? (
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Lista de Vouchers / Códigos em Estoque (1 por linha)
                  </label>
                  <textarea
                    rows={4}
                    value={vouchersText}
                    onChange={(e) => setVouchersText(e.target.value)}
                    placeholder={'VOUCHER-001\nVOUCHER-002\nVOUCHER-003'}
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg"
                  />
                </div>
              ) : (
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Prefixo do Código Gerado Automaticamente
                  </label>
                  <input
                    type="text"
                    value={dynamicPrefix}
                    onChange={(e) => setDynamicPrefix(e.target.value)}
                    placeholder="APP-"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                  />
                </div>
              )}

              <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={active}
                  onChange={(e) => setActive(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-blue-700"
                />
                <span>Item ativo para vendas na loja</span>
              </label>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50"
                >
                  {saving ? 'Salvando...' : 'Salvar Item'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Quick Sell Modal */}
      {sellTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50">
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-md bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xl"
          >
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShoppingBag className="w-4 h-4 text-emerald-700" />
                <h3 className="font-display text-base font-bold text-slate-900">
                  Vender {sellTarget.name}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSellTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleQuickSell} className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Nome do Comprador
                </label>
                <input
                  type="text"
                  required
                  value={buyerName}
                  onChange={(e) => setBuyerName(e.target.value)}
                  placeholder="Nome do cliente ou revendedor"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  WhatsApp para Entrega Automática
                </label>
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
                  max={sellTarget.deliveryMode === 'VOUCHER_STOCK' ? Math.max(1, sellTarget.vouchers.length) : 50}
                  value={quantity}
                  onChange={(e) => setQuantity(Math.max(1, Number.parseInt(e.target.value, 10) || 1))}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                />
                <p className="mt-1 text-xs text-slate-500 tabular-nums">
                  Total: <strong>{formatCurrencyBRL(sellTarget.priceCents * quantity)}</strong>
                </p>
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setSellTarget(null)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={creatingOrder}
                  className="px-4 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg disabled:opacity-50"
                >
                  {creatingOrder ? 'Gerando PIX...' : 'Gerar Pedido PIX'}
                </button>
              </div>
            </form>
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
          onNotify('success', 'Pedido pago e voucher entregue automaticamente via WhatsApp!');
          void loadItems();
        }}
      />
    </div>
  );
}
