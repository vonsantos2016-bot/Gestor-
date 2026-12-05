import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Copy,
  DownloadCloud,
  Edit3,
  KeyRound,
  Loader2,
  Plug,
  Plus,
  RefreshCw,
  Server,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import { api } from '../lib/api';
import { useServerConnectionStatus } from '../hooks/useServerConnectionStatus';
import type { ConnectionCheckState } from '../hooks/useServerConnectionStatus';
import type {
  ServerConnectionMode,
  ServerConnectionStage,
  ServerItem,
  ServerSyncResult,
  SyncJobProgress,
} from '../types';
import { ServerModal } from '../components/ServerModal';
import { SupportBanner } from '../components/SupportBanner';
import { formatDateTimePtBr } from '../components/StatusLabel';

interface ServersPageProps {
  onNotify: (type: 'success' | 'error', message: string) => void;
}

function ConnectionStatusBadge({
  state,
  latencyMs,
}: {
  state: ConnectionCheckState;
  latencyMs: number | null;
}) {
  if (state === 'CHECKING') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-slate-200 bg-slate-100 text-xs font-medium text-slate-700 whitespace-nowrap shrink-0">
        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
        Verificando...
      </span>
    );
  }

  if (state === 'CONNECTING') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-indigo-200 bg-indigo-50 text-xs font-medium text-indigo-800 whitespace-nowrap shrink-0 animate-pulse">
        <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-600 shrink-0" />
        Conectando via IA (Estágios 1/2)...
      </span>
    );
  }

  if (state === 'CONNECTED') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-emerald-200 bg-emerald-50 text-xs font-medium text-emerald-800 whitespace-nowrap shrink-0">
        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
        <span>Conectado</span>
        {latencyMs !== null && (
          <span className="font-mono tabular-nums text-[11px] text-emerald-700">
            · {latencyMs}ms
          </span>
        )}
      </span>
    );
  }

  if (state === 'ONLINE') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-emerald-200 bg-emerald-50 text-xs font-medium text-emerald-800 whitespace-nowrap shrink-0">
        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
        <span>Online</span>
        {latencyMs !== null && (
          <span className="font-mono tabular-nums text-[11px] text-emerald-700">
            · {latencyMs}ms
          </span>
        )}
      </span>
    );
  }

  if (state === 'ERROR') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-red-200 bg-red-50 text-xs font-medium text-red-800 whitespace-nowrap shrink-0">
        <XCircle className="w-3.5 h-3.5 text-red-600 shrink-0" />
        Erro
      </span>
    );
  }

  if (state === 'OFFLINE') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-red-200 bg-red-50 text-xs font-medium text-red-800 whitespace-nowrap shrink-0">
        <XCircle className="w-3.5 h-3.5 text-red-600 shrink-0" />
        Offline
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-amber-200 bg-amber-50 text-xs font-medium text-amber-800 whitespace-nowrap shrink-0">
      <Clock className="w-3.5 h-3.5 text-amber-600 shrink-0" />
      Pendente
    </span>
  );
}

export function ServersPage({ onNotify }: ServersPageProps) {
  const [servers, setServers] = useState<ServerItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalInitialMode, setModalInitialMode] = useState<ServerConnectionMode>('STANDARD');
  const [editingServer, setEditingServer] = useState<ServerItem | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [syncReport, setSyncReport] = useState<ServerSyncResult | null>(null);
  const [activeSyncJob, setActiveSyncJob] = useState<SyncJobProgress | null>(null);

  const [connectionFeedback, setConnectionFeedback] = useState<{
    serverName: string;
    ok: boolean;
    message: string;
    stage?: ServerConnectionStage;
    stageLabel?: string;
    ramStatus?: { totalGb: number; freeMb: number; allowed: boolean };
    recordsFound: number | null;
    detectedFields: string[];
    latencyMs: number;
  } | null>(null);

  const [quickTestResult, setQuickTestResult] = useState<{
    serverName: string;
    username: string;
    password: string;
    serverUrl: string;
    expiresAt: string;
  } | null>(null);

  const handleServerSynced = useCallback((updated?: ServerItem | null) => {
    if (!updated?.id) return;
    setServers((prev) => {
      if (!Array.isArray(prev)) return [updated];
      const exists = prev.some((s) => s?.id === updated.id);
      if (!exists) {
        return [...prev.filter((s): s is ServerItem => Boolean(s?.id)), updated];
      }
      return prev
        .filter((s): s is ServerItem => Boolean(s?.id))
        .map((s) => (s.id === updated.id ? updated : s));
    });
  }, []);

  const {
    statuses,
    checkingAll,
    checkServer,
    checkAllServers,
    markServerUnchecked,
  } = useServerConnectionStatus(servers, handleServerSynced);

  const loadServers = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getServers();
      const validItems = Array.isArray(res?.items)
        ? res.items.filter((s): s is ServerItem => Boolean(s?.id))
        : [];
      setServers(validItems);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao listar servidores.');
      setServers([]);
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  const mountedRef = useRef(true);
  const prevServerStatusRef = useRef<Record<string, ServerItem['status']>>({});

  useEffect(() => {
    mountedRef.current = true;
    loadServers();
    return () => {
      mountedRef.current = false;
    };
  }, [loadServers]);

  // Keep snapshot of previous statuses to emit feedback when async jobs finish
  useEffect(() => {
    const map: Record<string, ServerItem['status']> = {};
    for (const s of servers) {
      if (s?.id) map[s.id] = s.status;
    }
    prevServerStatusRef.current = map;
  }, [servers]);

  // Automatic 3-second polling while any server is in CONNECTING state
  const hasConnectingServer = servers.some((s) => s?.status === 'CONNECTING');
  useEffect(() => {
    if (!hasConnectingServer) return;

    const timer = window.setInterval(async () => {
      if (!mountedRef.current) return;
      try {
        const res = await api.getServers();
        if (!mountedRef.current) return;
        const nextItems = Array.isArray(res?.items)
          ? res.items.filter((s): s is ServerItem => Boolean(s?.id))
          : [];

        const prevMap = prevServerStatusRef.current;
        for (const item of nextItems) {
          const prevStatus = prevMap[item.id];
          if (prevStatus === 'CONNECTING' && (item.status === 'CONNECTED' || item.status === 'ERROR')) {
            const ok = item.status === 'CONNECTED';
            const msg =
              item.lastStageSummary ||
              (ok ? 'Conectado via Modo Avançado!' : 'Falha ao conectar via Modo Avançado.');
            onNotify(ok ? 'success' : 'error', `${item.name}: ${msg}`);
            setConnectionFeedback({
              serverName: item.name,
              ok,
              message: msg,
              stage: item.lastConnectionStage,
              stageLabel: item.lastStageSummary || (ok ? 'Conectado via Modo Avançado' : 'Falha na conexão'),
              recordsFound: null,
              detectedFields: [],
              latencyMs: item.lastLatencyMs || 0,
            });
          }
        }

        setServers(nextItems);
      } catch {
        // Ignore transient poll errors and retry on next 3s tick
      }
    }, 3000);

    return () => {
      window.clearInterval(timer);
    };
  }, [hasConnectingServer, onNotify]);

  const handleTestConnection = async (server: ServerItem) => {
    if (!server?.id) return;
    setBusyId(server.id);
    try {
      const result = await checkServer(server.id);
      if (result.async) {
        onNotify('success', `${server.name}: Conectando via IA (Estágios 1/2) em segundo plano...`);
        return;
      }
      setConnectionFeedback({
        serverName: server.name || 'Servidor',
        ok: result.ok,
        message: result.message,
        stage: result.stage,
        stageLabel: result.stageLabel,
        ramStatus: result.ramStatus,
        recordsFound: result.recordsFound,
        detectedFields: result.detectedFields,
        latencyMs: result.latencyMs,
      });
      onNotify(result.ok ? 'success' : 'error', result.stageLabel || result.message);
    } finally {
      setBusyId(null);
    }
  };

  const handleSyncServer = async (server: ServerItem) => {
    if (!server?.id) return;
    setBusyId(server.id);
    setSyncReport(null);
    try {
      const startRes = await api.syncServerAsync(server.id);
      let currentJob = startRes.job;
      setActiveSyncJob(currentJob);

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
        setActiveSyncJob(currentJob);
        if (currentJob.status === 'COMPLETED' || currentJob.status === 'FAILED') {
          const updatedServer = poll.server || server;
          setSyncReport({
            ok: currentJob.status === 'COMPLETED',
            server: updatedServer,
            importedPlans: currentJob.importedPlans,
            importedCustomers: currentJob.importedCustomers,
            summary: currentJob.summary,
            diagnostics: currentJob.diagnostics || {
              infoStatus: '—',
              clientsStatus: '—',
              plansStatus: '—',
              rawSamples: {},
            },
          });
          onNotify(currentJob.status === 'COMPLETED' ? 'success' : 'error', currentJob.summary);
          if (poll.server) {
            handleServerSynced(poll.server);
          } else {
            await loadServers();
          }
          break;
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        onNotify('error', err instanceof Error ? err.message : 'Falha ao sincronizar servidor.');
      }
    } finally {
      if (mountedRef.current) {
        setActiveSyncJob(null);
        setBusyId(null);
      }
    }
  };

  const handleQuickTest = async (server: ServerItem) => {
    if (!server?.id) return;
    setBusyId(server.id);
    try {
      const res = await api.quickTestServer(server.id);
      setQuickTestResult({
        serverName: server.name || 'Servidor',
        username: res.username,
        password: res.password,
        serverUrl: res.serverUrl,
        expiresAt: res.expiresAt,
      });
      onNotify('success', `Usuário de teste "${res.username}" gerado com sucesso.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Falha ao gerar teste rápido.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (server: ServerItem) => {
    if (!server?.id) return;
    setBusyId(server.id);
    try {
      await api.deleteServer(server.id);
      onNotify('success', `Servidor "${server.name}" removido.`);
      await loadServers();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Falha ao remover servidor.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900">Servidores Externos</h2>
          <p className="text-sm text-slate-600">
            Monitoramento automático de conexão, créditos e sincronização com painéis externos.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {servers.length > 0 && (
            <button
              type="button"
              disabled={checkingAll}
              onClick={() => void checkAllServers()}
              className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${checkingAll ? 'animate-spin' : ''}`} />
              {checkingAll ? 'Verificando...' : 'Verificar Todos'}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setEditingServer(null);
              setModalInitialMode('STANDARD');
              setModalOpen(true);
            }}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-4 h-4" />
            Adicionar Servidor
          </button>
        </div>
      </div>

      {/* Cards de Seleção Rápida de Modalidade */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <button
          type="button"
          onClick={() => {
            setEditingServer(null);
            setModalInitialMode('STANDARD');
            setModalOpen(true);
          }}
          className="text-left p-4 rounded-xl bg-white border border-slate-200 hover:border-blue-300 transition-all flex items-start justify-between gap-4"
        >
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Server className="w-4 h-4 text-blue-700 shrink-0" />
              <h3 className="font-display text-sm font-bold text-slate-900">Modo Padrão</h3>
            </div>
            <p className="text-xs text-slate-600">
              Conexão tradicional por API REST ou Sessão Web com configuração opcional de rotas.
            </p>
          </div>
          <span className="text-xs font-semibold text-blue-700 shrink-0">Conectar &rarr;</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setEditingServer(null);
            setModalInitialMode('ADVANCED_AI');
            setModalOpen(true);
          }}
          className="text-left p-4 rounded-xl bg-gradient-to-br from-indigo-50 via-white to-white border border-indigo-200 hover:border-indigo-400 shadow-sm transition-all flex items-start justify-between gap-4"
        >
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <Sparkles className="w-4 h-4 text-indigo-700 shrink-0" />
              <h3 className="font-display text-sm font-bold text-slate-900">
                Modo Avançado (Auto-IA &amp; Anti-Bloqueio)
              </h3>
              <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide rounded bg-indigo-600 text-white">
                Zero-Config
              </span>
            </div>
            <p className="text-xs text-slate-600">
              Informe apenas URL, Usuário e Senha. Executa em cascata: HTTP Stealth &rarr;
              Navegador + Gemini 3.1 &rarr; Cache criptografado.
            </p>
          </div>
          <span className="text-xs font-semibold text-indigo-700 shrink-0">Conectar &rarr;</span>
        </button>
      </div>

      <SupportBanner kind="server" />

      {connectionFeedback && (
        <div
          className={`p-4 rounded-xl bg-white border space-y-2 ${
            connectionFeedback.ok ? 'border-emerald-200' : 'border-red-200'
          }`}
        >
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-start gap-2.5">
              {connectionFeedback.ok ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 mt-0.5 shrink-0" />
              ) : (
                <XCircle className="w-4 h-4 text-red-600 mt-0.5 shrink-0" />
              )}
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <p className="text-sm font-semibold text-slate-900">
                    Teste de Conexão — {connectionFeedback.serverName}
                  </p>
                  {connectionFeedback.stageLabel && (
                    <span
                      className={`px-2 py-0.5 rounded text-[11px] font-semibold ${
                        connectionFeedback.ok
                          ? 'bg-indigo-50 text-indigo-800 border border-indigo-200'
                          : connectionFeedback.stage === 'RAM_GUARD'
                            ? 'bg-amber-50 text-amber-800 border border-amber-200'
                            : 'bg-red-50 text-red-800 border border-red-200'
                      }`}
                    >
                      {connectionFeedback.stageLabel}
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-600 mt-0.5">{connectionFeedback.message}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setConnectionFeedback(null)}
              className="text-xs font-medium text-slate-500 hover:text-slate-900 shrink-0"
            >
              Fechar
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600 pl-6 tabular-nums">
            <span>
              Status:{' '}
              <strong className={connectionFeedback.ok ? 'text-emerald-700' : 'text-red-700'}>
                {connectionFeedback.ok ? 'Conectado' : 'Falhou'}
              </strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Latência: <strong className="font-mono">{connectionFeedback.latencyMs}ms</strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Registros encontrados:{' '}
              <strong className="font-mono text-slate-900">
                {connectionFeedback.recordsFound !== null
                  ? connectionFeedback.recordsFound
                  : 'N/A (modo sem listagem)'}
              </strong>
            </span>
            {connectionFeedback.ramStatus && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  RAM Container:{' '}
                  <strong className="font-mono text-slate-900">
                    {connectionFeedback.ramStatus.totalGb.toFixed(2)} GB ({connectionFeedback.ramStatus.freeMb} MB livres)
                  </strong>
                </span>
              </>
            )}
          </div>
          {connectionFeedback.detectedFields.length > 0 && (
            <p className="text-[11px] font-mono text-slate-600 pl-6">
              Campos detectados: {connectionFeedback.detectedFields.join(' · ')}
            </p>
          )}
        </div>
      )}

      {activeSyncJob && (
        <div className="p-4 rounded-xl bg-white border border-blue-200 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Loader2 className="w-4 h-4 text-blue-700 animate-spin shrink-0" />
            <div>
              <p className="text-sm font-semibold text-slate-900">
                Worker de Sincronização em Lote — {activeSyncJob.serverName}
              </p>
              <p className="text-xs text-slate-600 tabular-nums">
                Lote {activeSyncJob.batchesProcessed || 1} (50/página) ·{' '}
                {activeSyncJob.customersProcessed} clientes processados
              </p>
            </div>
          </div>
          <span className="text-xs font-mono text-blue-700 font-medium">Em segundo plano</span>
        </div>
      )}

      {syncReport && (
        <div className="p-5 rounded-xl bg-white border border-slate-200 space-y-3">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-900">
                Resultado da Sincronização — {syncReport.server.name}
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">{syncReport.summary}</p>
            </div>
            <button
              type="button"
              onClick={() => setSyncReport(null)}
              className="text-xs font-medium text-slate-500 hover:text-slate-900 shrink-0"
            >
              Fechar
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs bg-slate-50 border border-slate-200 rounded-lg p-3">
            <div>
              <p className="text-slate-500">Saldo / Info</p>
              <p className="font-mono text-slate-800 mt-0.5 break-words">
                {syncReport.diagnostics.infoStatus}
              </p>
            </div>
            <div>
              <p className="text-slate-500">Clientes</p>
              <p className="font-mono text-slate-800 mt-0.5 break-words">
                {syncReport.diagnostics.clientsStatus}
              </p>
            </div>
            <div>
              <p className="text-slate-500">Planos</p>
              <p className="font-mono text-slate-800 mt-0.5 break-words">
                {syncReport.diagnostics.plansStatus}
              </p>
            </div>
          </div>

          <details className="text-xs">
            <summary className="cursor-pointer font-medium text-blue-700 hover:underline">
              Ver resposta bruta da API externa (diagnóstico)
            </summary>
            {(() => {
              const rawSamples = syncReport.diagnostics.rawSamples as Record<string, unknown>;
              const infoObj =
                rawSamples?.info && typeof rawSamples.info === 'object' && !Array.isArray(rawSamples.info)
                  ? (rawSamples.info as Record<string, unknown>)
                  : null;
              const screenshotUrl =
                typeof infoObj?.screenshotDataUrl === 'string' &&
                infoObj.screenshotDataUrl.startsWith('data:image/')
                  ? infoObj.screenshotDataUrl
                  : null;
              const displaySamples = screenshotUrl && infoObj
                ? {
                    ...rawSamples,
                    info: {
                      ...infoObj,
                      screenshotDataUrl: `[Imagem capturada (${screenshotUrl.length} bytes) — exibida acima]`,
                    },
                  }
                : rawSamples;

              return (
                <div className="mt-2 space-y-2">
                  {screenshotUrl && (
                    <div className="p-2 bg-slate-50 border border-slate-200 rounded-lg">
                      <p className="text-[11px] font-medium text-slate-600 mb-1.5">
                        Captura visual do navegador RPA (após tentar acessar{' '}
                        <span className="font-mono">{String(infoObj?.currentUrl || '')}</span>):
                      </p>
                      <img
                        src={screenshotUrl}
                        alt="Captura visual do navegador RPA"
                        className="rounded border border-slate-200 max-h-80 w-auto object-contain bg-white"
                      />
                    </div>
                  )}
                  {typeof infoObj?.clientsHtmlPreview === 'string' && infoObj.clientsHtmlPreview && (
                    <div className="p-3 bg-slate-900 border border-slate-800 rounded-lg">
                      <p className="text-[11px] font-semibold text-emerald-400 mb-1 flex items-center justify-between">
                        <span>Preview HTML/Scripts (/iptv/clients):</span>
                        <span className="text-[10px] text-slate-400 font-normal">
                          {infoObj.clientsHtmlPreview.length} caracteres
                        </span>
                      </p>
                      <pre className="p-2 bg-slate-950 text-slate-200 rounded font-mono text-[11px] overflow-x-auto max-h-60 overflow-y-auto whitespace-pre-wrap">
                        {infoObj.clientsHtmlPreview}
                      </pre>
                    </div>
                  )}
                  {typeof infoObj?.configHtmlPreview === 'string' && infoObj.configHtmlPreview && (
                    <div className="p-3 bg-slate-900 border border-slate-800 rounded-lg">
                      <p className="text-[11px] font-semibold text-amber-400 mb-1 flex items-center justify-between">
                        <span>Preview HTML/Scripts (/store/config):</span>
                        <span className="text-[10px] text-slate-400 font-normal">
                          {infoObj.configHtmlPreview.length} caracteres
                        </span>
                      </p>
                      <pre className="p-2 bg-slate-950 text-slate-200 rounded font-mono text-[11px] overflow-x-auto max-h-60 overflow-y-auto whitespace-pre-wrap">
                        {infoObj.configHtmlPreview}
                      </pre>
                    </div>
                  )}
                  <pre className="p-3 bg-slate-900 text-slate-100 rounded-lg overflow-x-auto max-h-96 overflow-y-auto font-mono text-[11px]">
                    {JSON.stringify(displaySamples, null, 2)}
                  </pre>
                </div>
              );
            })()}
          </details>
        </div>
      )}

      {quickTestResult && (
        <div className="p-4 rounded-xl bg-white border border-blue-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <KeyRound className="w-4 h-4 text-blue-700" />
              Teste Rápido Gerado — {quickTestResult.serverName}
            </div>
            <p className="text-xs font-mono text-slate-700">
              Usuário: <strong>{quickTestResult.username}</strong> · Senha:{' '}
              <strong>{quickTestResult.password}</strong> · Válido até{' '}
              {formatDateTimePtBr(quickTestResult.expiresAt)}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                navigator.clipboard?.writeText(
                  `Servidor: ${quickTestResult.serverUrl}\nUsuário: ${quickTestResult.username}\nSenha: ${quickTestResult.password}`,
                );
                onNotify('success', 'Credenciais de teste copiadas.');
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg"
            >
              <Copy className="w-3.5 h-3.5" />
              Copiar Acesso
            </button>
            <button
              type="button"
              onClick={() => setQuickTestResult(null)}
              className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
            >
              Dispensar
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {[1, 2].map((n) => (
            <div key={n} className="h-52 bg-white border border-slate-200 rounded-xl animate-pulse" />
          ))}
        </div>
      ) : servers.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center space-y-3">
          <p className="text-sm font-medium text-slate-900">Nenhum servidor configurado</p>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Conecte seu primeiro painel externo com URL HTTPS pública e utilize o botão Descobrir
            para detectar o modo de integração automaticamente.
          </p>
          <button
            type="button"
            onClick={() => {
              setEditingServer(null);
              setModalOpen(true);
            }}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg"
          >
            <Plus className="w-4 h-4" />
            Adicionar Primeiro Servidor
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {(Array.isArray(servers) ? servers : [])
            .filter((srv): srv is ServerItem => Boolean(srv?.id))
            .map((srv) => {
            const pct =
              srv.creditsTotal > 0
                ? Math.min(100, Math.round((srv.creditsRemaining / srv.creditsTotal) * 100))
                : 0;
            const isLow = srv.creditsRemaining < 100;
            const conn = statuses[srv.id] || {
              status: srv.status,
              checkedAt: srv.lastSyncAt,
              latencyMs: null,
              recordsFound: null,
              detectedFields: [],
              message: null,
              error: null,
            };
            const isConnecting = conn.status === 'CONNECTING' || srv.status === 'CONNECTING';
            const isBusy = busyId === srv.id || conn.status === 'CHECKING';
            const isActionDisabled = isBusy || isConnecting;
            const hasFieldMapping = Boolean(
              srv.fieldMapping && Object.values(srv.fieldMapping).some(Boolean),
            );
            const modeSummary =
              srv.connectionMode === 'ADVANCED_AI'
                ? 'Modo Avançado (Auto-IA)'
                : srv.integrationMode === 'WEB_SESSION'
                  ? 'Automação Web (RPA)'
                  : srv.integrationMode === 'CUSTOM_WEBHOOK'
                    ? 'Webhook'
                    : hasFieldMapping
                      ? 'API REST + Mapeamento JSON'
                      : 'API REST';
            const errorReason = conn.error || (srv.status === 'ERROR' ? srv.lastStageSummary : null);

            return (
              <article
                key={srv.id}
                className="bg-white border border-slate-200 rounded-xl p-6 flex flex-col justify-between gap-5"
              >
                <div className="space-y-4">
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="font-display text-base font-semibold text-slate-900 truncate">
                          {srv.name}
                        </h3>
                        {srv.connectionMode === 'ADVANCED_AI' && (
                          <span className="px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                            Zero-Config IA
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-xs text-slate-500 truncate">
                        {srv.type} · {modeSummary} · {srv.sandbox ? 'Sandbox Ativo' : 'Produção'}
                      </p>
                    </div>
                    <ConnectionStatusBadge state={conn.status} latencyMs={conn.latencyMs} />
                  </div>

                  <div className="space-y-1">
                    <p className="text-xs font-mono text-slate-600 truncate">{srv.url}</p>
                    {srv.connectionMode === 'ADVANCED_AI' &&
                      srv.lastStageSummary &&
                      srv.status !== 'ERROR' && (
                        <p className="text-[11px] text-indigo-700 font-medium truncate">
                          {isConnecting
                            ? 'Conectando via IA (Estágios 1/2)...'
                            : srv.lastStageSummary}
                        </p>
                      )}
                    {srv.connectionMode !== 'ADVANCED_AI' && (srv.clientsPath || srv.configPath) && (
                      <p className="text-[11px] font-mono text-slate-500 truncate">
                        Clientes: {srv.clientsPath || '/iptv/clients'} · Planos/Config:{' '}
                        {srv.configPath || '/store/config'}
                      </p>
                    )}
                    {(conn.status === 'OFFLINE' || conn.status === 'ERROR' || srv.status === 'ERROR') &&
                      errorReason && (
                        <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-md px-2.5 py-2 space-y-1.5">
                          <p>{errorReason}</p>
                          {srv.connectionMode === 'ADVANCED_AI' &&
                            /cloudflare|403/i.test(errorReason) && (
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingServer(srv);
                                  setModalOpen(true);
                                }}
                                className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-700 hover:underline"
                              >
                                Configurar Proxy / WebSocket Browser ou Cookie &rarr;
                              </button>
                            )}
                        </div>
                      )}
                  </div>

                  {/* Credits bar */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span
                        className={`inline-flex items-center gap-1.5 font-medium ${
                          isLow ? 'text-amber-700' : 'text-slate-600'
                        }`}
                      >
                        {isLow && <AlertTriangle className="w-3.5 h-3.5 shrink-0" />}
                        {isLow ? 'Saldo baixo (<100 créditos)' : 'Créditos restantes'}
                      </span>
                      <span className="font-mono tabular-nums font-semibold text-slate-900">
                        {srv.creditsRemaining} / {srv.creditsTotal} ({pct}%)
                      </span>
                    </div>
                    <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all ${
                          isLow ? 'bg-amber-600' : 'bg-blue-700'
                        }`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <p className="text-xs text-slate-400 tabular-nums">
                      Última verificação: {formatDateTimePtBr(conn.checkedAt || srv.lastSyncAt)}
                      {conn.recordsFound !== null && (
                        <>
                          {' '}
                          · <strong className="text-slate-700">{conn.recordsFound}</strong>{' '}
                          registro(s) encontrado(s)
                        </>
                      )}
                    </p>
                  </div>
                </div>

                <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={isActionDisabled}
                      onClick={() => handleSyncServer(srv)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                    >
                      <DownloadCloud className="w-3.5 h-3.5" />
                      Sincronizar Dados
                    </button>
                    <button
                      type="button"
                      disabled={isActionDisabled}
                      onClick={() => handleTestConnection(srv)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                    >
                      {isActionDisabled ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                      ) : (
                        <Plug className="w-3.5 h-3.5 shrink-0" />
                      )}
                      {isConnecting ? 'Conectando...' : 'Testar Conexão com Painel Externo'}
                    </button>
                    <button
                      type="button"
                      disabled={isActionDisabled}
                      onClick={() => handleQuickTest(srv)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                    >
                      <KeyRound className="w-3.5 h-3.5" />
                      Teste Rápido
                    </button>
                  </div>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        setEditingServer(srv);
                        setModalOpen(true);
                      }}
                      className="p-2 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-colors"
                      aria-label={`Editar ${srv.name}`}
                      title="Editar"
                    >
                      <Edit3 className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleDelete(srv)}
                      className="p-2 text-slate-500 hover:text-red-700 hover:bg-red-50 rounded-lg transition-colors"
                      aria-label={`Remover ${srv.name}`}
                      title="Remover"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <ServerModal
        open={modalOpen}
        server={editingServer}
        initialConnectionMode={modalInitialMode}
        onClose={() => setModalOpen(false)}
        onSaved={() => {
          if (editingServer?.id) {
            markServerUnchecked(editingServer.id);
          }
          onNotify(
            'success',
            editingServer ? 'Servidor atualizado com sucesso.' : 'Servidor cadastrado com sucesso.',
          );
          loadServers();
        }}
      />
    </div>
  );
}
