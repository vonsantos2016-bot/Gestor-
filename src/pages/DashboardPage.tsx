import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BellRing,
  Eye,
  EyeOff,
  TrendingUp,
} from 'lucide-react';
import { api } from '../lib/api';
import type {
  AppRoute,
  DashboardKpis,
  IntegrationLog,
  MonthlyFinancialPoint,
} from '../types';
import {
  formatCurrencyBRL,
  formatDateTimePtBr,
  LogStatusLabel,
  ServerStatusLabel,
} from '../components/StatusLabel';

interface DashboardPageProps {
  onNavigate: (route: AppRoute) => void;
}

const MASKED_MONEY = 'R$ •••••';

export function DashboardPage({ onNavigate }: DashboardPageProps) {
  const [kpis, setKpis] = useState<DashboardKpis | null>(null);
  const [logs, setLogs] = useState<IntegrationLog[]>([]);
  const [months, setMonths] = useState<MonthlyFinancialPoint[]>([]);
  const [selectedYear, setSelectedYear] = useState<number>(() => new Date().getFullYear());
  const [hideValues, setHideValues] = useState<boolean>(false);
  const [hoveredMonth, setHoveredMonth] = useState<MonthlyFinancialPoint | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadDashboard = useCallback(async (year: number) => {
    setLoading(true);
    setError(null);
    try {
      const [kpiRes, actRes, finRes] = await Promise.all([
        api.getDashboardKpis(),
        api.getRecentActivity(),
        api.getMonthlyFinancialSummary(year),
      ]);
      setKpis(kpiRes);
      setLogs(actRes.items);
      setMonths(finRes.months);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao carregar dashboard.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDashboard(selectedYear);
  }, [loadDashboard, selectedYear]);

  const maxChartCents = useMemo(() => {
    let maxVal = 10000; // minimum R$ 100 scale
    for (const m of months) {
      maxVal = Math.max(maxVal, m.incomeCents, m.expenseCents, Math.abs(m.profitCents));
    }
    return maxVal;
  }, [months]);

  const annualTotals = useMemo(() => {
    return months.reduce(
      (acc, m) => ({
        incomeCents: acc.incomeCents + m.incomeCents,
        expenseCents: acc.expenseCents + m.expenseCents,
        profitCents: acc.profitCents + m.profitCents,
      }),
      { incomeCents: 0, expenseCents: 0, profitCents: 0 },
    );
  }, [months]);

  const displayMoney = (cents: number) => (hideValues ? MASKED_MONEY : formatCurrencyBRL(cents));

  if (loading) {
    return (
      <div className="bg-slate-950 text-slate-100 rounded-2xl p-6 sm:p-8 space-y-6">
        <div className="h-10 w-64 bg-slate-900 rounded-lg animate-pulse" />
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((n) => (
            <div key={n} className="h-32 bg-slate-900 border border-slate-800 rounded-xl animate-pulse" />
          ))}
        </div>
        <div className="h-80 bg-slate-900 border border-slate-800 rounded-xl animate-pulse" />
      </div>
    );
  }

  if (error || !kpis) {
    return (
      <div className="p-6 bg-slate-950 border border-red-900/60 rounded-2xl text-sm text-red-300">
        {error || 'Não foi possível carregar os indicadores.'}
      </div>
    );
  }

  const totalGeralClientes = kpis.activeCustomers + kpis.expiringCustomers + kpis.expiredCustomers;

  return (
    <div className="bg-slate-950 text-slate-100 rounded-2xl p-5 sm:p-8 space-y-7 border border-slate-800/80">
      {/* Executive Header with Privacy Toggle */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-800/80 pb-5">
        <div>
          <h2 className="font-display text-xl sm:text-2xl font-bold tracking-tight text-white">
            Visão Executiva
          </h2>
          <p className="text-xs sm:text-sm text-slate-400 mt-0.5">
            Consolidado operacional de clientes, entradas, despesas e lucro líquido.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {kpis.openSupportAlertsCount > 0 && (
            <button
              type="button"
              onClick={() => onNavigate('/messages')}
              className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold text-amber-200 bg-amber-950/60 border border-amber-700/60 hover:bg-amber-900/60 rounded-lg transition-colors whitespace-nowrap"
            >
              <BellRing className="w-3.5 h-3.5 text-amber-400" />
              <span>
                {kpis.openSupportAlertsCount} chamado{kpis.openSupportAlertsCount > 1 ? 's' : ''} no bot
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setHideValues((prev) => !prev)}
            aria-pressed={hideValues}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-200 bg-slate-900 border border-slate-700 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap"
          >
            {hideValues ? <Eye className="w-4 h-4 text-sky-400" /> : <EyeOff className="w-4 h-4 text-slate-400" />}
            <span>{hideValues ? 'Mostrar dados' : 'Ocultar dados'}</span>
          </button>
        </div>
      </div>

      {/* Low credit warning banner */}
      {kpis.lowCreditServers.length > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-xl bg-amber-950/40 border border-amber-800/70 text-amber-100">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <p className="text-sm font-semibold">
                Alerta de créditos baixos ({kpis.lowCreditServers.length}{' '}
                {kpis.lowCreditServers.length === 1 ? 'servidor' : 'servidores'} abaixo de 100 créditos)
              </p>
              <p className="text-xs text-amber-200/80 mt-0.5">
                {kpis.lowCreditServers.map((s) => `${s.name}: ${s.creditsRemaining} créditos`).join(' · ')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('/servers')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-amber-100 bg-amber-900/50 border border-amber-700 hover:bg-amber-900 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            Ver Servidores
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 4 KPI Cards with Colored Top Borders */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-slate-900 border border-slate-800 border-t-4 border-t-sky-500 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-400 uppercase tracking-wider">Total Geral</p>
          <p className="mt-2.5 font-display text-3xl font-bold text-white tabular-nums">
            {totalGeralClientes}
          </p>
          <p className="mt-2 text-xs text-slate-400 tabular-nums">
            <span className="text-sky-400 font-medium">{kpis.activeCustomers + kpis.expiringCustomers} ativos</span>
            {' · '}
            <span className="text-slate-300">{kpis.expiredCustomers} vencidos</span>
          </p>
        </div>

        <div className="bg-slate-900 border border-slate-800 border-t-4 border-t-green-500 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-400 uppercase tracking-wider">Faturamento Ativo</p>
          <p className="mt-2.5 font-display text-3xl font-bold text-green-400 tabular-nums">
            {displayMoney(kpis.activeRevenueCents)}
          </p>
          <p className="mt-2 text-xs text-slate-400 tabular-nums">
            Receita recorrente dos clientes em dia
          </p>
        </div>

        <div className="bg-slate-900 border border-slate-800 border-t-4 border-t-red-500 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-400 uppercase tracking-wider">Inadimplência</p>
          <p className="mt-2.5 font-display text-3xl font-bold text-red-400 tabular-nums">
            {displayMoney(kpis.overdueAmountCents)}
          </p>
          <p className="mt-2 text-xs text-slate-400 tabular-nums">
            <span className="text-red-300 font-medium">{kpis.expiredCustomers} clientes vencidos</span>
            {' · '}
            <span>{kpis.expiringCustomers} a vencer</span>
          </p>
        </div>

        <div className="bg-slate-900 border border-slate-800 border-t-4 border-t-emerald-500 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-400 uppercase tracking-wider">Lucro Líquido do Mês</p>
          <p
            className={`mt-2.5 font-display text-3xl font-bold tabular-nums ${
              kpis.monthlyProfitCents >= 0 ? 'text-emerald-400' : 'text-red-400'
            }`}
          >
            {displayMoney(kpis.monthlyProfitCents)}
          </p>
          <p className="mt-2 text-xs text-slate-400 tabular-nums">
            Entradas {displayMoney(kpis.monthlyIncomeCents)} − Saídas {displayMoney(kpis.monthlyExpenseCents)}
          </p>
        </div>
      </section>

      {/* Financeiro por Mês Interactive Chart */}
      <section className="bg-slate-900 border border-slate-800 rounded-xl p-5 sm:p-6 space-y-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <TrendingUp className="w-4 h-4 text-sky-400" />
              <h3 className="font-display text-base font-bold text-white">
                Financeiro por mês ({selectedYear})
              </h3>
            </div>
            <p className="text-xs text-slate-400 mt-0.5 tabular-nums">
              Anual: Entradas <span className="text-sky-400 font-medium">{displayMoney(annualTotals.incomeCents)}</span> ·
              Saídas <span className="text-red-400 font-medium">{displayMoney(annualTotals.expenseCents)}</span> ·
              Lucro <span className="text-emerald-400 font-medium">{displayMoney(annualTotals.profitCents)}</span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-4 text-xs text-slate-300">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-sky-500" />
                Entrada
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-red-500" />
                Saída
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-emerald-500" />
                Lucro
              </span>
            </div>

            <select
              aria-label="Ano financeiro"
              value={selectedYear}
              onChange={(e) => setSelectedYear(Number.parseInt(e.target.value, 10))}
              className="px-3 py-1.5 text-xs font-mono bg-slate-950 text-slate-200 border border-slate-700 rounded-lg focus:outline-none focus:border-sky-500"
            >
              {[selectedYear - 1, selectedYear, selectedYear + 1].map((yr) => (
                <option key={yr} value={yr}>
                  {yr}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Interactive Tooltip Summary Strip */}
        <div className="min-h-[38px] px-4 py-2 rounded-lg bg-slate-950/80 border border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs tabular-nums">
          {hoveredMonth ? (
            <>
              <span className="font-semibold text-white">
                {hoveredMonth.label}/{selectedYear}
              </span>
              <div className="flex flex-wrap items-center gap-4">
                <span className="text-sky-400">
                  Entrada: <strong>{displayMoney(hoveredMonth.incomeCents)}</strong>
                </span>
                <span className="text-red-400">
                  Saída: <strong>{displayMoney(hoveredMonth.expenseCents)}</strong>
                </span>
                <span className={hoveredMonth.profitCents >= 0 ? 'text-emerald-400' : 'text-red-400'}>
                  Lucro: <strong>{displayMoney(hoveredMonth.profitCents)}</strong>
                </span>
              </div>
            </>
          ) : (
            <span className="text-slate-500">
              Passe o mouse ou toque em um mês abaixo para detalhar Entrada, Saída e Lucro.
            </span>
          )}
        </div>

        {/* 12-Month Bar Grid */}
        <div className="overflow-x-auto pb-1">
          <div className="min-w-[640px] grid grid-cols-12 gap-2 items-end h-56 pt-4 px-2 border-b border-slate-800">
            {months.map((m) => {
              const incH = Math.max(2, Math.round((m.incomeCents / maxChartCents) * 100));
              const expH = Math.max(2, Math.round((m.expenseCents / maxChartCents) * 100));
              const prfH = Math.max(2, Math.round((Math.max(0, m.profitCents) / maxChartCents) * 100));
              const active = hoveredMonth?.month === m.month;

              return (
                <button
                  key={m.month}
                  type="button"
                  onMouseEnter={() => setHoveredMonth(m)}
                  onFocus={() => setHoveredMonth(m)}
                  onClick={() => setHoveredMonth(m)}
                  className={`group flex flex-col items-center justify-end h-full rounded-lg px-1 py-1 transition-colors ${
                    active ? 'bg-slate-800/70' : 'hover:bg-slate-800/40'
                  }`}
                >
                  <div className="w-full flex items-end justify-center gap-1 h-44">
                    <div
                      className="w-2.5 sm:w-3 rounded-t bg-sky-500 transition-all"
                      style={{ height: `${m.incomeCents > 0 ? Math.max(6, incH) : 2}%` }}
                      title={`Entrada: ${displayMoney(m.incomeCents)}`}
                    />
                    <div
                      className="w-2.5 sm:w-3 rounded-t bg-red-500 transition-all"
                      style={{ height: `${m.expenseCents > 0 ? Math.max(6, expH) : 2}%` }}
                      title={`Saída: ${displayMoney(m.expenseCents)}`}
                    />
                    <div
                      className={`w-2.5 sm:w-3 rounded-t transition-all ${
                        m.profitCents < 0 ? 'bg-rose-700' : 'bg-emerald-500'
                      }`}
                      style={{ height: `${m.profitCents !== 0 ? Math.max(6, prfH) : 2}%` }}
                      title={`Lucro: ${displayMoney(m.profitCents)}`}
                    />
                  </div>
                  <span className="mt-2 text-[11px] font-mono text-slate-400 group-hover:text-white">
                    {m.label}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* Two-Column Operational Overview */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-7 bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-800 flex items-center justify-between">
            <div>
              <h3 className="font-display text-base font-semibold text-white">
                Atividade Recente de Integração
              </h3>
              <p className="text-xs text-slate-400">
                Últimas execuções registradas nos painéis, Pix e WhatsApp (Baileys)
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('/logs')}
              className="text-xs font-medium text-sky-400 hover:underline whitespace-nowrap shrink-0"
            >
              Ver todos os logs
            </button>
          </div>

          {logs.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-400">
              Nenhuma atividade registrada ainda neste workspace.
            </div>
          ) : (
            <div className="divide-y divide-slate-800/80">
              {logs.map((log) => (
                <div key={log.id} className="px-6 py-3.5 flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-xs text-slate-400">
                      <span className="font-mono font-medium text-slate-200">{log.action}</span>
                      <span aria-hidden="true">·</span>
                      <span>{log.engine}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">{log.durationMs}ms</span>
                    </div>
                    <p className="mt-1 text-sm text-slate-300 line-clamp-2">{log.summary}</p>
                    <p className="mt-1 text-xs text-slate-500 tabular-nums">
                      {formatDateTimePtBr(log.createdAt)}
                    </p>
                  </div>
                  <div className="shrink-0 pt-0.5">
                    <LogStatusLabel status={log.status} />
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="lg:col-span-5 bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-800 flex items-center justify-between">
            <div>
              <h3 className="font-display text-base font-semibold text-white">
                Saldo por Servidor
              </h3>
              <p className="text-xs text-slate-400">Monitoramento contínuo de créditos</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('/servers')}
              className="text-xs font-medium text-sky-400 hover:underline whitespace-nowrap shrink-0"
            >
              Gerenciar
            </button>
          </div>

          {kpis.serversSummary.length === 0 ? (
            <div className="p-8 text-center space-y-3">
              <p className="text-sm text-slate-400">Nenhum servidor conectado ainda.</p>
              <button
                type="button"
                onClick={() => onNavigate('/servers')}
                className="px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg"
              >
                Adicionar Primeiro Servidor
              </button>
            </div>
          ) : (
            <div className="divide-y divide-slate-800/80">
              {kpis.serversSummary.map((srv) => {
                const pct =
                  srv.creditsTotal > 0
                    ? Math.min(100, Math.round((srv.creditsRemaining / srv.creditsTotal) * 100))
                    : 0;
                const isLow = srv.creditsRemaining < 100;
                return (
                  <div key={srv.id} className="px-6 py-4 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-white truncate">{srv.name}</p>
                        <p className="text-xs text-slate-400">
                          {srv.type} · {srv.sandbox ? 'Preview/Simulação' : 'Produção'}
                        </p>
                      </div>
                      <ServerStatusLabel status={srv.status} />
                    </div>

                    <div className="flex items-center justify-between text-xs">
                      <span className={isLow ? 'text-amber-400 font-medium' : 'text-slate-400'}>
                        {isLow ? 'Crédito baixo (<100)' : 'Saldo disponível'}
                      </span>
                      <span className="font-mono tabular-nums font-medium text-slate-200">
                        {srv.creditsRemaining} / {srv.creditsTotal}
                      </span>
                    </div>

                    <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
                      <div
                        className={`h-full ${isLow ? 'bg-amber-500' : 'bg-emerald-500'}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
