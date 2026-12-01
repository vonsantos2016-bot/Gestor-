import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Edit3, ShieldCheck, X } from 'lucide-react';
import { api } from '../lib/api';
import type { PlanType, SubscriptionStatus, Tenant } from '../types';
import { formatDatePtBr } from '../components/StatusLabel';

interface AdminPanelPageProps {
  onNotify: (type: 'success' | 'error', message: string) => void;
}

export function AdminPanelPage({ onNotify }: AdminPanelPageProps) {
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<Tenant | null>(null);

  const [planType, setPlanType] = useState<PlanType>('TRIAL');
  const [maxServers, setMaxServers] = useState(2);
  const [maxClients, setMaxClients] = useState(50);
  const [subscriptionStatus, setSubscriptionStatus] = useState<SubscriptionStatus>('ACTIVE');
  const [expiresAt, setExpiresAt] = useState('');
  const [saving, setSaving] = useState(false);

  const loadTenants = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getAdminTenants();
      setTenants(res.items);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao listar tenants.');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    loadTenants();
  }, [loadTenants]);

  const openEdit = (t: Tenant) => {
    setEditing(t);
    setPlanType(t.planType);
    setMaxServers(t.maxServers);
    setMaxClients(t.maxClients);
    setSubscriptionStatus(t.subscriptionStatus);
    setExpiresAt(t.expiresAt.slice(0, 10));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    setSaving(true);
    try {
      await api.updateAdminTenant(editing.id, {
        planType,
        maxServers,
        maxClients,
        subscriptionStatus,
        expiresAt: expiresAt ? new Date(`${expiresAt}T23:59:59Z`).toISOString() : undefined,
      });
      onNotify('success', `Tenant "${editing.name}" atualizado.`);
      setEditing(null);
      await loadTenants();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao atualizar tenant.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900">
            Admin Panel · Gestão de Tenants
          </h2>
          <p className="text-sm text-slate-600">
            Área exclusiva SUPER_ADMIN para controle de cotas, planos e status de assinatura.
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 pt-1 whitespace-nowrap">
          <ShieldCheck className="w-4 h-4" />
          SUPER_ADMIN
        </span>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3].map((n) => (
              <div key={n} className="h-12 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <th className="py-3 px-4">Tenant</th>
                  <th className="py-3 px-4">Plano</th>
                  <th className="py-3 px-4">Assinatura</th>
                  <th className="py-3 px-4 text-right">Usuários</th>
                  <th className="py-3 px-4 text-right">Servidores</th>
                  <th className="py-3 px-4 text-right">Clientes</th>
                  <th className="py-3 px-4">Expira em</th>
                  <th className="py-3 px-4 text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {tenants.map((t) => (
                  <tr key={t.id} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4">
                      <p className="font-medium text-slate-900">{t.name}</p>
                      <p className="text-xs font-mono text-slate-500">{t.slug}</p>
                    </td>
                    <td className="py-3 px-4 font-mono text-xs font-medium text-slate-800">
                      {t.planType}
                    </td>
                    <td className="py-3 px-4 text-xs font-medium text-slate-700">
                      {t.subscriptionStatus}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-slate-700">
                      {t.counts?.users ?? 0}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-slate-700">
                      {t.counts?.servers ?? 0} / {t.maxServers}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-slate-700">
                      {t.counts?.customers ?? 0} / {t.maxClients}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-600 whitespace-nowrap">
                      {formatDatePtBr(t.expiresAt)}
                    </td>
                    <td className="py-3 px-4 text-right">
                      <button
                        type="button"
                        onClick={() => openEdit(t)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50 rounded-md"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        Editar
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50">
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-md bg-white border border-slate-200 rounded-xl overflow-hidden"
          >
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Editar Tenant — {editing.name}
              </h3>
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSubmit} className="p-6 space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Tipo de Plano
                  </label>
                  <select
                    value={planType}
                    onChange={(e) => setPlanType(e.target.value as PlanType)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="TRIAL">TRIAL</option>
                    <option value="STARTER">STARTER</option>
                    <option value="PRO">PRO</option>
                    <option value="ENTERPRISE">ENTERPRISE</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Status da Assinatura
                  </label>
                  <select
                    value={subscriptionStatus}
                    onChange={(e) => setSubscriptionStatus(e.target.value as SubscriptionStatus)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="ACTIVE">ACTIVE</option>
                    <option value="TRIAL">TRIAL</option>
                    <option value="PAST_DUE">PAST_DUE</option>
                    <option value="SUSPENDED">SUSPENDED</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Max Servidores
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={maxServers}
                    onChange={(e) => setMaxServers(Number.parseInt(e.target.value, 10) || 1)}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Max Clientes
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={maxClients}
                    onChange={(e) => setMaxClients(Number.parseInt(e.target.value, 10) || 1)}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Expiração da Assinatura
                </label>
                <input
                  type="date"
                  value={expiresAt}
                  onChange={(e) => setExpiresAt(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                />
              </div>

              <div className="flex justify-end gap-3 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setEditing(null)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50"
                >
                  {saving ? 'Salvando...' : 'Salvar Tenant'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
