import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import type { ServerItem } from '../types';

export type ConnectionCheckState = 'CHECKING' | 'ONLINE' | 'OFFLINE' | 'UNVERIFIED';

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

  // Seed initial state for any newly loaded servers without overwriting active statuses
  useEffect(() => {
    const validServers = (Array.isArray(servers) ? servers : []).filter(
      (srv): srv is ServerItem => Boolean(srv?.id),
    );
    setStatuses((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const srv of validServers) {
        if (!next[srv.id]) {
          next[srv.id] = {
            status: srv.status,
            checkedAt: srv.lastSyncAt,
            latencyMs: null,
            recordsFound: null,
            detectedFields: [],
            message: null,
            error: null,
          };
          changed = true;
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
        const summaryMsg = res?.stageLabel || res?.log?.summary || 'Conexão validada.';

        if (!mountedRef.current) {
          return {
            ok: true,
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
          setStatuses((prev) => ({
            ...prev,
            [serverId]: {
              status: res.server.status === 'ONLINE' ? 'ONLINE' : 'OFFLINE',
              checkedAt: new Date().toISOString(),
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
              status: 'ONLINE',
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

  // Automatically verify connection status when ServersPage loads servers
  useEffect(() => {
    if (typeof document !== 'undefined' && document.hidden) return;
    const validList = (Array.isArray(servers) ? servers : []).filter(
      (srv): srv is ServerItem => Boolean(srv?.id),
    );
    const unchecked = validList.filter((srv) => !autoCheckedRef.current.has(srv.id));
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
