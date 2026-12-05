import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import type { ServerItem } from '../types';

export type ConnectionCheckState =
  | 'CHECKING'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'ERROR'
  | 'ONLINE'
  | 'OFFLINE'
  | 'UNVERIFIED';

export interface ServerConnectionEntry {
  status: ConnectionCheckState;
  checkedAt: string | null;
  latencyMs: number | null;
  recordsFound: number | null;
  detectedFields: string[];
  message: string | null;
  error: string | null;
}

export function useServerConnectionStatus(
  servers: ServerItem[],
  onServerSynced?: (updated?: ServerItem | null) => void,
) {
  const [statuses, setStatuses] = useState<Record<string, ServerConnectionEntry>>({});
  const [checkingAll, setCheckingAll] = useState(false);
  const autoCheckedRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Seed & sync statuses when server list updates (e.g., via 3s async connection polling)
  useEffect(() => {
    const validServers = (Array.isArray(servers) ? servers : []).filter(
      (srv): srv is ServerItem => Boolean(srv?.id),
    );
    setStatuses((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const srv of validServers) {
        const existing = next[srv.id];
        if (!existing) {
          next[srv.id] = {
            status: srv.status,
            checkedAt: srv.lastSyncAt,
            latencyMs: null,
            recordsFound: null,
            detectedFields: [],
            message: srv.status === 'CONNECTED' ? srv.lastStageSummary || null : null,
            error: srv.status === 'ERROR' ? srv.lastStageSummary || null : null,
          };
          changed = true;
          continue;
        }

        if (
          srv.status === 'CONNECTING' ||
          srv.status === 'CONNECTED' ||
          srv.status === 'ERROR' ||
          existing.status === 'CONNECTING'
        ) {
          const nextMsg =
            srv.status === 'CONNECTED' || srv.status === 'CONNECTING'
              ? srv.lastStageSummary || existing.message
              : existing.message;
          const nextErr =
            srv.status === 'ERROR' ? srv.lastStageSummary || existing.error || 'Falha na conexão.' : null;
          if (
            existing.status !== srv.status ||
            existing.checkedAt !== srv.lastSyncAt ||
            existing.message !== nextMsg ||
            existing.error !== nextErr
          ) {
            next[srv.id] = {
              ...existing,
              status: srv.status,
              checkedAt: srv.lastSyncAt || existing.checkedAt,
              message: nextMsg,
              error: nextErr,
            };
            changed = true;
          }
        }
      }
      return changed ? next : prev;
    });
  }, [servers]);

  const checkServer = useCallback(
    async (
      serverId: string,
    ): Promise<{
      ok: boolean;
      async?: boolean;
      message: string;
      recordsFound: number | null;
      detectedFields: string[];
      latencyMs: number;
      stage?: import('../types').ServerConnectionStage;
      stageLabel?: string;
      ramStatus?: { totalGb: number; freeMb: number; allowed: boolean };
    }> => {
      if (!serverId || !mountedRef.current) {
        return {
          ok: false,
          message: 'Identificador do servidor inválido ou componente desmontado.',
          recordsFound: null,
          detectedFields: [],
          latencyMs: 0,
        };
      }

      setStatuses((prev) => ({
        ...prev,
        [serverId]: {
          status: 'CHECKING',
          checkedAt: prev[serverId]?.checkedAt ?? null,
          latencyMs: prev[serverId]?.latencyMs ?? null,
          recordsFound: prev[serverId]?.recordsFound ?? null,
          detectedFields: prev[serverId]?.detectedFields ?? [],
          message: null,
          error: null,
        },
      }));

      const started = performance.now();
      try {
        const res = await api.testServerConnection(serverId);
        const latencyMs = Math.round(performance.now() - started);
        const recordsFound = res?.recordsFound ?? null;
        const detectedFields = res?.detectedFields || [];

        if (res.ok === false || res.success === false) {
          const errMsg = res.error || res.log?.summary || 'Falha na conexão.';
          if (mountedRef.current) {
            setStatuses((prev) => ({
              ...prev,
              [serverId]: {
                status: res.server?.status === 'ERROR' ? 'ERROR' : 'OFFLINE',
                checkedAt: new Date().toISOString(),
                latencyMs,
                recordsFound,
                detectedFields,
                message: null,
                error: errMsg,
              },
            }));
            if (res.server?.id) {
              onServerSynced?.(res.server);
            }
          }
          return {
            ok: false,
            message: errMsg,
            recordsFound,
            detectedFields,
            latencyMs,
            stage: res.stage,
            stageLabel: res.stageLabel,
            ramStatus: res.ramStatus,
          };
        }

        const isAsyncConnecting = Boolean(res.async || res.server?.status === 'CONNECTING');
        const summaryMsg =
          res?.stageLabel ||
          res?.log?.summary ||
          (isAsyncConnecting ? 'Conectando via IA (Estágios 1/2)...' : 'Conexão validada.');

        if (!mountedRef.current) {
          return {
            ok: true,
            async: isAsyncConnecting,
            message: summaryMsg,
            recordsFound,
            detectedFields,
            latencyMs,
            stage: res?.stage,
            stageLabel: res?.stageLabel,
            ramStatus: res?.ramStatus,
          };
        }

        if (res?.server?.id) {
          const mappedStatus: ConnectionCheckState = isAsyncConnecting
            ? 'CONNECTING'
            : res.server.status === 'CONNECTED'
              ? 'CONNECTED'
              : res.server.status === 'ONLINE'
                ? 'ONLINE'
                : res.server.status === 'ERROR'
                  ? 'ERROR'
                  : 'OFFLINE';

          setStatuses((prev) => ({
            ...prev,
            [serverId]: {
              status: mappedStatus,
              checkedAt: isAsyncConnecting ? prev[serverId]?.checkedAt ?? null : new Date().toISOString(),
              latencyMs,
              recordsFound,
              detectedFields,
              message: summaryMsg,
              error: null,
            },
          }));
          onServerSynced?.(res.server);
        } else {
          setStatuses((prev) => ({
            ...prev,
            [serverId]: {
              status: isAsyncConnecting ? 'CONNECTING' : 'ONLINE',
              checkedAt: new Date().toISOString(),
              latencyMs,
              recordsFound,
              detectedFields,
              message: summaryMsg,
              error: null,
            },
          }));
        }

        return {
          ok: true,
          async: isAsyncConnecting,
          message: summaryMsg,
          recordsFound,
          detectedFields,
          latencyMs,
          stage: res?.stage,
          stageLabel: res?.stageLabel,
          ramStatus: res?.ramStatus,
        };
      } catch (err) {
        const latencyMs = Math.round(performance.now() - started);
        const msg = err instanceof Error ? err.message : 'Falha na conexão.';
        const errMeta = err as {
          stage?: import('../types').ServerConnectionStage;
          stageLabel?: string;
          ramStatus?: { totalGb: number; freeMb: number; allowed: boolean };
        };
        if (!mountedRef.current) {
          return {
            ok: false,
            message: msg,
            recordsFound: null,
            detectedFields: [],
            latencyMs,
            stage: errMeta.stage,
            stageLabel: errMeta.stageLabel,
            ramStatus: errMeta.ramStatus,
          };
        }

        setStatuses((prev) => ({
          ...prev,
          [serverId]: {
            status: 'OFFLINE',
            checkedAt: new Date().toISOString(),
            latencyMs,
            recordsFound: null,
            detectedFields: [],
            message: null,
            error: msg,
          },
        }));
        return {
          ok: false,
          message: msg,
          recordsFound: null,
          detectedFields: [],
          latencyMs,
          stage: errMeta.stage,
          stageLabel: errMeta.stageLabel,
          ramStatus: errMeta.ramStatus,
        };
      }
    },
    [onServerSynced],
  );

  const checkAllServers = useCallback(
    async (targetServers: ServerItem[] = servers) => {
      const validTargets = (Array.isArray(targetServers) ? targetServers : []).filter(
        (srv): srv is ServerItem => Boolean(srv?.id),
      );
      if (validTargets.length === 0) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      setCheckingAll(true);
      try {
        const CONCURRENCY = 5;
        for (let i = 0; i < validTargets.length; i += CONCURRENCY) {
          if (!mountedRef.current) break;
          const batch = validTargets.slice(i, i + CONCURRENCY);
          await Promise.allSettled(batch.map((srv) => checkServer(srv.id)));
        }
      } finally {
        if (mountedRef.current) {
          setCheckingAll(false);
        }
      }
    },
    [servers, checkServer],
  );

  // Automatically verify Standard connection status when ServersPage loads servers
  // (Skip ADVANCED_AI and CONNECTING servers so we don't trigger redundant background cascades on mount)
  useEffect(() => {
    if (typeof document !== 'undefined' && document.hidden) return;
    const validList = (Array.isArray(servers) ? servers : []).filter(
      (srv): srv is ServerItem => Boolean(srv?.id),
    );
    const unchecked = validList.filter(
      (srv) =>
        !autoCheckedRef.current.has(srv.id) &&
        srv.connectionMode !== 'ADVANCED_AI' &&
        srv.status !== 'CONNECTING',
    );
    for (const srv of validList) {
      if (srv.connectionMode === 'ADVANCED_AI' || srv.status === 'CONNECTING') {
        autoCheckedRef.current.add(srv.id);
      }
    }
    if (unchecked.length === 0) return;

    for (const srv of unchecked) {
      autoCheckedRef.current.add(srv.id);
    }

    void checkAllServers(unchecked);
  }, [servers, checkAllServers]);

  const markServerUnchecked = useCallback((serverId: string) => {
    if (serverId) {
      autoCheckedRef.current.delete(serverId);
    }
  }, []);

  return {
    statuses,
    checkingAll,
    checkServer,
    checkAllServers,
    markServerUnchecked,
  };
}
