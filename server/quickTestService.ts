import crypto from 'node:crypto';
import { getPanelAdapter, type PanelCallResult } from './adapters/PanelAdapter.ts';
import { generateQuickTestViaAiAndRemoteBrowser } from './advancedPanelEngine.ts';
import { getDb } from './store.ts';
import type { ServerRecord } from './types.ts';

export interface QuickTestExecutionOptions {
  actionName?: string;
  packageId?: string;
  allowAiBrowserFallback?: boolean;
}

export interface QuickTestExecutionResult extends PanelCallResult {
  serverUrl: string;
  expiresAt: string;
  sandbox: boolean;
  usedAiFallback: boolean;
}

export function isServerActiveForQuickTest(server: Pick<ServerRecord, 'status'>): boolean {
  return server.status === 'ONLINE' || server.status === 'CONNECTED';
}

export function resolveTrialCandidateServers(
  tenantId: string,
  preferredServer?: ServerRecord,
): ServerRecord[] {
  const db = getDb();
  const tenantServers = db.servers.filter((s) => s.tenantId === tenantId);
  if (tenantServers.length === 0) return [];

  const seen = new Set<string>();
  const ordered: ServerRecord[] = [];
  const pushUnique = (srv: ServerRecord | undefined) => {
    if (!srv || srv.tenantId !== tenantId || seen.has(srv.id)) return;
    seen.add(srv.id);
    ordered.push(srv);
  };

  if (preferredServer && isServerActiveForQuickTest(preferredServer)) {
    pushUnique(preferredServer);
  }

  const activeServers = tenantServers.filter((s) => isServerActiveForQuickTest(s));
  const standardActiveWithAction = activeServers.filter(
    (s) => s.connectionMode !== 'ADVANCED_AI' && Boolean(s.customActions?.quickTest),
  );
  const standardActiveOther = activeServers.filter(
    (s) => s.connectionMode !== 'ADVANCED_AI' && !s.customActions?.quickTest,
  );
  const advancedActive = activeServers.filter((s) => s.connectionMode === 'ADVANCED_AI');

  for (const s of standardActiveWithAction) pushUnique(s);
  for (const s of standardActiveOther) pushUnique(s);
  for (const s of advancedActive) pushUnique(s);

  if (preferredServer) {
    pushUnique(preferredServer);
  }

  const unverifiedOrConnecting = tenantServers.filter(
    (s) => s.status === 'UNVERIFIED' || s.status === 'CONNECTING',
  );
  for (const s of unverifiedOrConnecting) pushUnique(s);

  if (ordered.length === 0) {
    for (const s of tenantServers) pushUnique(s);
  }

  return ordered;
}

export async function executeServerQuickTest(
  server: ServerRecord,
  options?: QuickTestExecutionOptions,
): Promise<QuickTestExecutionResult> {
  const fallbackUser = `teste_${crypto.randomBytes(3).toString('hex')}`;
  const fallbackPass = crypto.randomBytes(4).toString('hex');
  const defaultExpiresAt = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();

  if (server.sandbox) {
    return {
      ok: true,
      httpStatus: 200,
      actionUsed: 'SANDBOX',
      username: fallbackUser,
      password: fallbackPass,
      newExpiresAt: defaultExpiresAt,
      serverUrl: server.url,
      expiresAt: defaultExpiresAt,
      sandbox: true,
      usedAiFallback: false,
      message: `Usuário de teste rápido "${fallbackUser}" gerado em "${server.name}" (Sandbox).`,
    };
  }

  const cleanAction = options?.actionName?.trim() || undefined;
  const cleanPackage = options?.packageId?.trim() || undefined;
  const hasManagerPath = String(server.url || '').includes('/manager-api');
  const hasExplicitCustomAction = Boolean(cleanAction && cleanAction !== 'create_test');

  const adapterOpts: { actionName?: string; packageId?: string } | undefined =
    hasExplicitCustomAction || (cleanAction && hasManagerPath) || cleanPackage
      ? {
          ...(hasExplicitCustomAction || (cleanAction && hasManagerPath)
            ? { actionName: cleanAction }
            : {}),
          ...(cleanPackage ? { packageId: cleanPackage } : {}),
        }
      : undefined;

  const adapter = getPanelAdapter(server);
  let res = await adapter.createQuickTest(server, adapterOpts);

  // If custom bot option params failed on a Standard panel, retry exact button signature without extra params
  if (!res.ok && adapterOpts && server.connectionMode !== 'ADVANCED_AI') {
    const bareRes = await adapter.createQuickTest(server);
    if (bareRes.ok) {
      res = bareRes;
    }
  }

  let usedAiFallback =
    server.connectionMode === 'ADVANCED_AI' ||
    res.actionUsed === 'GEMINI_REMOTE_BROWSER_TRIAL';

  // Fallback with Gemini 3.1 + Remote Browser if server doesn't have standard quick-test
  if (
    !res.ok &&
    options?.allowAiBrowserFallback &&
    server.connectionMode !== 'ADVANCED_AI'
  ) {
    const aiRes = await generateQuickTestViaAiAndRemoteBrowser(server, adapterOpts);
    if (aiRes.ok) {
      res = aiRes;
      usedAiFallback = true;
    }
  }

  return {
    ...res,
    username: res.username || (res.ok ? fallbackUser : undefined),
    password: res.password || (res.ok ? fallbackPass : undefined),
    newExpiresAt: res.newExpiresAt || defaultExpiresAt,
    serverUrl: server.url,
    expiresAt: res.newExpiresAt || defaultExpiresAt,
    sandbox: false,
    usedAiFallback,
  };
}
