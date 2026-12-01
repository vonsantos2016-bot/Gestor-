import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { Edit3, Plus, Trash2, X } from 'lucide-react';
import { api } from '../lib/api';
import type { PlanItem, ServerItem } from '../types';
import { formatCurrencyBRL } from '../components/StatusLabel';

interface PlansPageProps {
  onNotify: (type: 'success' | 'error', message: string) => void;
}

export function PlansPage({ onNotify }: PlansPageProps) {
  const [plans, setPlans] = useState<PlanItem[]>([]);
  const [servers, setServers] = useState<ServerItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<PlanItem | null>(null);

  const [name, setName] = useState('');
  const [serverId, setServerId] = useState('');
  const [durationDays, setDurationDays] = useState(30);
  const [priceReais, setPriceReais] = useState('35.00');
  const [externalPlanId, setExternalPlanId] = useState('');
  const [saving, setSaving] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [plnRes, srvRes] = await Promise.all([api.getPlans(), api.getServers()]);
      setPlans(plnRes.items);
      setServers(srvRes.items);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao carregar planos.');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const serverMap = useMemo(
    () =>
      new Map(
        (Array.isArray(servers) ? servers : [])
          .filter((s): s is ServerItem => Boolean(s?.id))
          .map((s) => [s.id, s]),
      ),
    [servers],
  );

  const openCreate = () => {
    setEditing(null);
    setName('');
    setServerId(servers[0]?.id || '');
    setDurationDays(30);
    setPriceReais('35.00');
    setExternalPlanId('');
    setModalOpen(true);
  };

  const openEdit = (plan: PlanItem) => {
    setEditing(plan);
    setName(plan.name);
    setServerId(plan.serverId);
    setDurationDays(plan.durationDays);
    setPriceReais((plan.priceCents / 100).toFixed(2));
    setExternalPlanId(plan.externalPlanId);
    setModalOpen(true);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const parsedReais = Number.parseFloat(priceReais.replace(',', '.')) || 0;
    const priceCents = Math.max(100, Math.round(parsedReais * 100));

    try {
      if (editing) {
        await api.updatePlan(editing.id, {
          name,
          serverId,
          durationDays,
          priceCents,
          externalPlanId,
        });
        onNotify('success', 'Plano atualizado.');
      } else {
        await api.createPlan({
          name,
          serverId,
          durationDays,
          priceCents,
          externalPlanId,
        });
        onNotify('success', 'Plano criado com sucesso.');
      }
      setModalOpen(false);
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao salvar plano.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (plan: PlanItem) => {
    try {
      await api.deletePlan(plan.id);
      onNotify('success', `Plano "${plan.name}" removido.`);
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao remover plano.');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900">Planos de Assinatura</h2>
          <p className="text-sm text-slate-600">
            Vincule duração, valor em reais e ID externo do pacote ao servidor correspondente.
          </p>
        </div>
        <button
          type="button"
          onClick={openCreate}
          className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
        >
          <Plus className="w-4 h-4" />
          Novo Plano
        </button>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3].map((n) => (
              <div key={n} className="h-11 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : plans.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <p className="text-sm font-medium text-slate-900">Nenhum plano cadastrado</p>
            <p className="text-xs text-slate-500">
              Crie um plano vinculado a um servidor para começar a cadastrar clientes.
            </p>
            <button
              type="button"
              onClick={openCreate}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg"
            >
              <Plus className="w-4 h-4" />
              Criar Primeiro Plano
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <th className="py-3 px-4">Nome do Plano</th>
                  <th className="py-3 px-4">Servidor Associado</th>
                  <th className="py-3 px-4">Duração</th>
                  <th className="py-3 px-4">ID Externo</th>
                  <th className="py-3 px-4 text-right">Preço</th>
                  <th className="py-3 px-4 text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {plans.map((plan) => (
                  <tr key={plan.id} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4 font-medium text-slate-900">{plan.name}</td>
                    <td className="py-3 px-4 text-slate-700">
                      {serverMap.get(plan.serverId)?.name || 'Servidor removido'}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-700">
                      {plan.durationDays} dias
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-600">
                      {plan.externalPlanId}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums font-medium text-slate-900">
                      {formatCurrencyBRL(plan.priceCents)}
                    </td>
                    <td className="py-3 px-4">
                      <div className="flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => openEdit(plan)}
                          className="p-1.5 text-slate-600 hover:bg-slate-100 rounded-md"
                          aria-label={`Editar ${plan.name}`}
                        >
                          <Edit3 className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDelete(plan)}
                          className="p-1.5 text-slate-500 hover:text-red-700 hover:bg-red-50 rounded-md"
                          aria-label={`Remover ${plan.name}`}
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50">
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-md bg-white border border-slate-200 rounded-xl overflow-hidden"
          >
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                {editing ? 'Editar Plano' : 'Novo Plano'}
              </h3>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSubmit} className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Nome do Plano
                </label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Ex: Mensal Completo HD"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Servidor Associado
                </label>
                <select
                  required
                  value={serverId}
                  onChange={(e) => setServerId(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  <option value="">Selecione um servidor...</option>
                  {(Array.isArray(servers) ? servers : [])
                    .filter((s): s is ServerItem => Boolean(s?.id))
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Duração (dias)
                  </label>
                  <input
                    type="number"
                    min={1}
                    required
                    value={durationDays}
                    onChange={(e) => setDurationDays(Number.parseInt(e.target.value, 10) || 1)}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Preço (R$)
                  </label>
                  <input
                    type="text"
                    required
                    value={priceReais}
                    onChange={(e) => setPriceReais(e.target.value)}
                    placeholder="35.00"
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  ID Externo do Plano
                </label>
                <input
                  type="text"
                  value={externalPlanId}
                  onChange={(e) => setExternalPlanId(e.target.value)}
                  placeholder="PKG_30D_FULL"
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                />
              </div>

              <div className="flex justify-end gap-3 pt-3 border-t border-slate-100">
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
                  className="px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50"
                >
                  {saving ? 'Salvando...' : 'Salvar Plano'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
