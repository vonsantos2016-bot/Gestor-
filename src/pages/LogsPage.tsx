import { useCallback, useEffect, useState } from 'react';
import { Eye, Search, X } from 'lucide-react';
import { api } from '../lib/api';
import type { IntegrationLog } from '../types';
import { formatDateTimePtBr, LogStatusLabel } from '../components/StatusLabel';

interface LogsPageProps {
  onNotify: (type: 'success' | 'error', message: string) => void;
}

export function LogsPage({ onNotify }: LogsPageProps) {
  const [logs, setLogs] = useState<IntegrationLog[]>([]);
  const [loading, setLoading] = useState(true);

  const [statusFilter, setStatusFilter] = useState('ALL');
  const [engineFilter, setEngineFilter] = useState('ALL');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalLogs, setTotalLogs] = useState(0);
  const [selectedLog, setSelectedLog] = useState<IntegrationLog | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(search);
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  const loadLogs = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getLogs({
        status: statusFilter,
        engine: engineFilter,
        search: debouncedSearch,
        page,
        limit: 50,
      });
      setLogs(res.items);
      setTotalPages(res.totalPages ?? 1);
      setTotalLogs(res.total ?? res.items.length);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao carregar logs.');
    } finally {
      setLoading(false);
    }
  }, [statusFilter, engineFilter, debouncedSearch, page, onNotify]);

  useEffect(() => {
    loadLogs();
  }, [loadLogs]);

  const handleOpenDetail = async (id: string) => {
    try {
      const res = await api.getLogDetail(id);
      setSelectedLog(res.item);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao abrir detalhe do log.');
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-xl font-bold text-slate-900">Logs de Integração</h2>
        <p className="text-sm text-slate-600">
          Auditoria completa de ações externas, tempo de execução e capturas de erro.
        </p>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filtrar por ação, motor ou resumo..."
            className="w-full pl-9 pr-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
          />
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            className="px-3 py-2 text-xs font-medium border border-slate-200 rounded-lg bg-white"
          >
            <option value="ALL">Todos os status</option>
            <option value="SUCCESS">Sucesso</option>
            <option value="SANDBOX">Sandbox</option>
            <option value="ERROR">Erro</option>
          </select>

          <select
            value={engineFilter}
            onChange={(e) => {
              setEngineFilter(e.target.value);
              setPage(1);
            }}
            className="px-3 py-2 text-xs font-medium border border-slate-200 rounded-lg bg-white"
          >
            <option value="ALL">Todos os motores</option>
            <option value="REST_API">REST_API</option>
            <option value="WEB_SESSION">WEB_SESSION</option>
            <option value="PIX">PIX</option>
            <option value="WHATSAPP_BAILEYS">WHATSAPP_BAILEYS</option>
            <option value="EVOLUTION_API">EVOLUTION_API (Legado)</option>
          </select>
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3, 4].map((n) => (
              <div key={n} className="h-11 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : logs.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500">
            Nenhum registro de log encontrado com os filtros atuais.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <th className="py-3 px-4">Ação</th>
                  <th className="py-3 px-4">Motor</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Resumo</th>
                  <th className="py-3 px-4 text-right">Tempo</th>
                  <th className="py-3 px-4">Data</th>
                  <th className="py-3 px-4 text-right">Detalhe</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {logs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4 font-mono text-xs font-medium text-slate-900 whitespace-nowrap">
                      {log.action}
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-600 whitespace-nowrap">
                      {log.engine}
                    </td>
                    <td className="py-3 px-4">
                      <LogStatusLabel status={log.status} />
                    </td>
                    <td className="py-3 px-4 text-slate-700 max-w-md truncate">{log.summary}</td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-slate-600 whitespace-nowrap">
                      {log.durationMs}ms
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-500 whitespace-nowrap">
                      {formatDateTimePtBr(log.createdAt)}
                    </td>
                    <td className="py-3 px-4 text-right">
                      <button
                        type="button"
                        onClick={() => handleOpenDetail(log.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50 rounded-md whitespace-nowrap"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        Ver
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!loading && totalLogs > 0 && (
          <div className="px-4 py-3 border-t border-slate-200 bg-slate-50/60 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600">
            <span className="tabular-nums">
              Página <strong>{page}</strong> de <strong>{totalPages}</strong> ·{' '}
              <strong>{totalLogs}</strong> registro(s)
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

      {selectedLog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50">
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-2xl bg-white border border-slate-200 rounded-xl overflow-hidden max-h-[90vh] flex flex-col"
          >
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="font-display text-base font-semibold text-slate-900 font-mono">
                  {selectedLog.action}
                </h3>
                <p className="text-xs text-slate-500 tabular-nums">
                  {selectedLog.engine} · {selectedLog.durationMs}ms ·{' '}
                  {formatDateTimePtBr(selectedLog.createdAt)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedLog(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 space-y-5 overflow-y-auto">
              <div className="flex items-center justify-between">
                <LogStatusLabel status={selectedLog.status} />
                <span className="text-xs text-slate-500">
                  {selectedLog.sandbox ? 'Execução em Sandbox' : 'Execução em Produção'}
                </span>
              </div>

              <div>
                <p className="text-xs font-medium text-slate-500 mb-1">Resumo da Operação</p>
                <p className="text-sm text-slate-900 bg-slate-50 border border-slate-200 rounded-lg p-3">
                  {selectedLog.summary}
                </p>
              </div>

              {selectedLog.errorScreenshot && (
                <div>
                  <p className="text-xs font-medium text-red-700 mb-2">
                    Screenshot de Diagnóstico de Erro
                  </p>
                  <div className="border border-slate-200 rounded-lg overflow-hidden bg-slate-900">
                    <img
                      src={selectedLog.errorScreenshot}
                      alt="Captura de erro da integração"
                      referrerPolicy="no-referrer"
                      className="w-full h-auto object-contain"
                    />
                  </div>
                </div>
              )}

              <div>
                <p className="text-xs font-medium text-slate-500 mb-1">Metadados Técnicos</p>
                <pre className="text-xs font-mono bg-slate-900 text-slate-100 p-4 rounded-lg overflow-x-auto">
                  {JSON.stringify(selectedLog.metadata, null, 2)}
                </pre>
              </div>
            </div>

            <div className="px-6 py-3 border-t border-slate-100 flex justify-end">
              <button
                type="button"
                onClick={() => setSelectedLog(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg"
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
