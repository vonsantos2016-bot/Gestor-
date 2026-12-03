import { enqueuePanelOperation, getPanelAdapter } from './adapters/PanelAdapter.ts';
import type { CustomersBatchResult, ExternalParsedCustomer, ExternalParsedPlan } from './adapters/PanelAdapter.ts';
import { encryptSecret } from './crypto.ts';
import { addIntegrationLog, getDb, newId, persistStore } from './store.ts';
import type { ServerRecord, SyncJobProgress } from './types.ts';

const BATCH_SIZE = 50;
const RATE_LIMIT_DELAY_MS = 600;
const MAX_BATCH_PAGES = 40;

const syncJobs = new Map<string, SyncJobProgress>();
const activeServerSyncLocks = new Set<string>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function preserveDecimalCredits(server: ServerRecord, reportedCredits: number | undefined): void {
  if (reportedCredits === undefined) return;
  const keepExistingFraction =
    reportedCredits % 1 === 0 &&
    server.creditsRemaining % 1 !== 0 &&
    Math.floor(server.creditsRemaining) === reportedCredits;
  if (!keepExistingFraction) {
    server.creditsRemaining = reportedCredits;
  }
  if (server.creditsRemaining > server.creditsTotal) {
    server.creditsTotal = server.creditsRemaining;
  }
}

function applyUpsertBatch(
  tenantId: string,
  server: ServerRecord,
  plans: ExternalParsedPlan[],
  customers: ExternalParsedCustomer[],
  nowIso: string,
): { importedPlans: number; importedCustomers: number; updatedCustomers: number; pendingReviewCount: number } {
  const db = getDb();
  let importedPlans = 0;
  let importedCustomers = 0;
  let updatedCustomers = 0;
  let pendingReviewCount = 0;

  for (const extPlan of plans) {
    const existingPlan = db.plans.find(
      (p) =>
        p.tenantId === tenantId &&
        p.serverId === server.id &&
        (p.externalPlanId === extPlan.externalPlanId || p.name === extPlan.name),
    );
    if (!existingPlan) {
      db.plans.push({
        id: newId('pln'),
        tenantId,
        serverId: server.id,
        name: extPlan.name,
        durationDays: extPlan.durationDays,
        priceCents: extPlan.priceCents,
        externalPlanId: extPlan.externalPlanId,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      importedPlans += 1;
    } else {
      existingPlan.name = extPlan.name;
      existingPlan.durationDays = extPlan.durationDays;
      existingPlan.priceCents = extPlan.priceCents;
      if (extPlan.externalPlanId) existingPlan.externalPlanId = extPlan.externalPlanId;
      existingPlan.updatedAt = nowIso;
    }
  }

  let fallbackPlan = db.plans.find((p) => p.tenantId === tenantId && p.serverId === server.id);
  if (!fallbackPlan && customers.length > 0) {
    fallbackPlan = {
      id: newId('pln'),
      tenantId,
      serverId: server.id,
      name: `Plano Padrão (${server.name})`,
      durationDays: 30,
      priceCents: 3500,
      externalPlanId: 'SYNC_DEFAULT',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    db.plans.push(fallbackPlan);
    importedPlans += 1;
  }

  for (const extCus of customers) {
    const matchedPlan =
      db.plans.find(
        (p) =>
          p.tenantId === tenantId &&
          p.serverId === server.id &&
          ((extCus.planExternalId && p.externalPlanId === extCus.planExternalId) ||
            (extCus.planName && p.name === extCus.planName)),
      ) || fallbackPlan;

    if (!matchedPlan) continue;
    if (extCus.pendingReview) pendingReviewCount += 1;

    const existingCustomer =
      (extCus.externalId
        ? db.customers.find(
            (c) =>
              c.tenantId === tenantId &&
              c.serverId === server.id &&
              c.externalId === extCus.externalId,
          )
        : undefined) ||
      db.customers.find(
        (c) =>
          c.tenantId === tenantId &&
          c.serverId === server.id &&
          c.username.toLowerCase() === extCus.username.toLowerCase(),
      );

    const hasRealNotes =
      Boolean(extCus.notes) &&
      extCus.notes !== 'Sincronizado via API externa' &&
      extCus.notes !== 'Sincronizado via Sessão Web (HTML)';

    if (existingCustomer) {
      // Do not resurrect intentionally soft-deleted customers unless re-enabled explicitly
      if (existingCustomer.deletedAt) continue;

      if (hasRealNotes) {
        existingCustomer.notes = extCus.notes.trim();
        // Regra: Ao puxar as observações do cliente no painel externo, usar também esse valor como nome no cadastro dentro do gestor
        if (!existingCustomer.manualName) {
          existingCustomer.name = extCus.notes.trim();
          existingCustomer.pendingReview = false;
        }
      } else if (!existingCustomer.manualName && extCus.name) {
        existingCustomer.name = extCus.name;
        existingCustomer.pendingReview = extCus.pendingReview;
      }

      if (extCus.externalId) {
        existingCustomer.externalId = extCus.externalId;
      }
      if (extCus.username) {
        existingCustomer.username = extCus.username;
      }
      if ((extCus.planExternalId || extCus.planName) && matchedPlan) {
        existingCustomer.planId = matchedPlan.id;
      }
      if (typeof extCus.chargedValueCents === 'number' && extCus.chargedValueCents > 0) {
        existingCustomer.planPriceCents = extCus.chargedValueCents;
      }
      if (!hasRealNotes && extCus.notes && !existingCustomer.notes) {
        existingCustomer.notes = extCus.notes;
      }
      existingCustomer.status = extCus.status;
      existingCustomer.expiresAt = extCus.expiresAt;
      existingCustomer.syncError = false;
      existingCustomer.rawMetadata = extCus.rawMetadata;
      existingCustomer.lastSyncedAt = nowIso;
      if (extCus.whatsapp) existingCustomer.whatsapp = extCus.whatsapp;
      if (extCus.password) existingCustomer.passwordEnc = encryptSecret(extCus.password);
      existingCustomer.updatedAt = nowIso;
      updatedCustomers += 1;
    } else {
      const initialName = hasRealNotes
        ? extCus.notes.trim()
        : (extCus.name || extCus.username || (extCus.externalId ? `Cliente #${extCus.externalId}` : 'Cliente'));

      db.customers.unshift({
        id: newId('cus'),
        tenantId,
        serverId: server.id,
        planId: matchedPlan.id,
        externalId: extCus.externalId,
        name: initialName,
        manualName: false,
        pendingReview: hasRealNotes ? false : extCus.pendingReview,
        syncError: false,
        whatsapp: extCus.whatsapp,
        planPriceCents: extCus.chargedValueCents ?? null,
        email: extCus.email,
        username: extCus.username,
        passwordEnc: encryptSecret(extCus.password || ''),
        status: extCus.status,
        expiresAt: extCus.expiresAt,
        notes: extCus.notes,
        rawMetadata: extCus.rawMetadata,
        lastSyncedAt: nowIso,
        deletedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      importedCustomers += 1;
    }
  }

  return { importedPlans, importedCustomers, updatedCustomers, pendingReviewCount };
}

export async function runServerSyncJob(
  job: SyncJobProgress,
  actorEmail?: string,
): Promise<SyncJobProgress> {
  const start = Date.now();
  const db = getDb();
  const server = db.servers.find((s) => s.id === job.serverId && s.tenantId === job.tenantId);

  if (!server) {
    job.status = 'FAILED';
    job.error = 'Servidor não encontrado.';
    job.finishedAt = new Date().toISOString();
    return job;
  }

  if (server.sandbox) {
    const localPlans = db.plans.filter((p) => p.tenantId === job.tenantId && p.serverId === server.id);
    const localCustomers = db.customers.filter(
      (c) => c.tenantId === job.tenantId && c.serverId === server.id && !c.deletedAt,
    );
    job.status = 'COMPLETED';
    job.customersProcessed = localCustomers.length;
    job.summary = `Modo Sandbox ativo: ${localPlans.length} planos e ${localCustomers.length} clientes vinculados localmente.`;
    job.diagnostics = {
      infoStatus: 'Sandbox',
      clientsStatus: `${localCustomers.length} locais`,
      plansStatus: `${localPlans.length} locais`,
      rawSamples: {},
    };
    job.finishedAt = new Date().toISOString();
    return job;
  }

  job.status = 'RUNNING';
  const adapter = getPanelAdapter(server);

  try {
    return await enqueuePanelOperation(async () => {
      const [infoRes, plansRes] = await Promise.all([
        adapter.testConnection(server),
        adapter.fetchPlans(server),
      ]);

    preserveDecimalCredits(server, infoRes.creditsRemaining);

    const seenKeys = new Set<string>();
    const allCustomers: ExternalParsedCustomer[] = [];
    let firstClientsStatus = 'Sem resposta';
    let firstClientsSample: unknown = null;
    let actionHint: string | undefined;
    let anyBatchOk = false;
    let confirmedEmptyList = false;
    let totalPagesConsulted = 0;
    let batchTechnicalLog: CustomersBatchResult['technicalLog'] | undefined;

    for (let page = 1; page <= MAX_BATCH_PAGES; page += 1) {
      if (page > 1) {
        // Rate limiting: 600ms entre lotes de 50 clientes para evitar bloqueio de IP
        await sleep(RATE_LIMIT_DELAY_MS);
      }

      const batch = await adapter.fetchCustomersBatch(server, {
        page,
        limit: BATCH_SIZE,
        actionHint,
      });

      if (page === 1) {
        firstClientsStatus = batch.statusText;
        firstClientsSample = batch.rawSample;
        actionHint = batch.actionUsed;
        confirmedEmptyList = Boolean(batch.isConfirmedEmptyList);
        if (batch.technicalLog) {
          batchTechnicalLog = batch.technicalLog;
        }
        preserveDecimalCredits(server, batch.creditsRemaining);
      }

      if (!batch.ok) break;
      anyBatchOk = true;
      totalPagesConsulted = batch.pagesConsulted ?? page;
      job.batchesProcessed = totalPagesConsulted;

      if (batch.customers.length === 0) break;

      let newInBatch = 0;
      for (const cus of batch.customers) {
        const key = cus.externalId
          ? `id:${cus.externalId}`
          : `user:${cus.username.toLowerCase()}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          allCustomers.push(cus);
          newInBatch += 1;
        }
      }

      job.customersProcessed = allCustomers.length;
      if (newInBatch === 0) break;

      if (batch.totalCount && allCustomers.length >= batch.totalCount) break;
      if (batch.totalPages && page >= batch.totalPages) break;
      if (!batch.totalPages && !batch.totalCount && batch.customers.length < BATCH_SIZE) break;
    }

    const nowIso = new Date().toISOString();
    const existingServerCustomerCount = db.customers.filter(
      (c) => c.tenantId === job.tenantId && c.serverId === server.id && !c.deletedAt,
    ).length;

    // Se a extração falhou, NÃO aplicar upsert vazio e PRESERVAR clientes existentes
    const upsertStats = anyBatchOk
      ? applyUpsertBatch(
          job.tenantId,
          server,
          plansRes.plans,
          allCustomers,
          nowIso,
        )
      : { importedPlans: 0, importedCustomers: 0, updatedCustomers: 0, pendingReviewCount: 0 };

    // Prune orphaned plans/customers from previously deleted servers in this tenant
    const validServerIds = new Set(db.servers.filter((s) => s.tenantId === job.tenantId).map((s) => s.id));
    db.plans = db.plans.filter((p) => p.tenantId !== job.tenantId || validServerIds.has(p.serverId));
    db.customers = db.customers.filter((c) => c.tenantId !== job.tenantId || validServerIds.has(c.serverId));

    const overallOk = anyBatchOk;
    server.status = overallOk ? 'ONLINE' : 'OFFLINE';
    if (overallOk) {
      server.lastSyncAt = nowIso;
    }
    server.updatedAt = nowIso;
    persistStore();

    job.importedPlans = upsertStats.importedPlans;
    job.importedCustomers = upsertStats.importedCustomers;
    job.updatedCustomers = upsertStats.updatedCustomers;
    job.pendingReviewCount = upsertStats.pendingReviewCount;
    job.status = overallOk ? 'COMPLETED' : 'FAILED';
    if (!overallOk) {
      job.error = firstClientsStatus;
    }
    job.summary = overallOk
      ? allCustomers.length === 0 && confirmedEmptyList
        ? `Sincronização concluída (${totalPagesConsulted || 1} página): painel confirmou 0 clientes cadastrados. Saldo: ${server.creditsRemaining} créditos.`
        : `Sincronização em ${totalPagesConsulted || 1} página(s): ${allCustomers.length} encontrados, ${upsertStats.importedCustomers} novos, ${upsertStats.updatedCustomers} atualizados (${upsertStats.pendingReviewCount} pendentes). Saldo: ${server.creditsRemaining} créditos.`
      : `Falha na extração de clientes em "${server.name}" (${firstClientsStatus}). ${existingServerCustomerCount} cliente(s) existente(s) preservado(s).`;
    job.diagnostics = {
      infoStatus: infoRes.ok
        ? `OK (${infoRes.actionUsed || 'info'})`
        : `${infoRes.httpStatus ?? 'ERR'}: ${infoRes.message}`,
      clientsStatus: anyBatchOk
        ? `${firstClientsStatus} · ${allCustomers.length} registros (${totalPagesConsulted || 1} páginas)`
        : firstClientsStatus,
      plansStatus: plansRes.statusText,
      rawSamples: {
        info: infoRes.raw ?? null,
        clients: firstClientsSample,
        plans: plansRes.rawSample,
      },
    };
    job.finishedAt = nowIso;

    addIntegrationLog({
      tenantId: job.tenantId,
      action: 'SYNC_SERVER_DATA',
      engine: server.integrationMode,
      status: overallOk ? 'SUCCESS' : 'ERROR',
      summary: job.summary,
      durationMs: Date.now() - start,
      sandbox: false,
      errorScreenshot: null,
      metadata: {
        serverId: server.id,
        batchesProcessed: job.batchesProcessed,
        customersProcessed: job.customersProcessed,
        importedCustomers: job.importedCustomers,
        updatedCustomers: job.updatedCustomers,
        pendingReviewCount: job.pendingReviewCount,
        authStatus: batchTechnicalLog?.authStatus ?? null,
        connectionStatus: batchTechnicalLog?.connectionStatus ?? null,
        endpointUsed: batchTechnicalLog?.endpointUsed ?? null,
        httpStatus: batchTechnicalLog?.httpStatus ?? infoRes.httpStatus ?? null,
        responseTimeMs: batchTechnicalLog?.responseTimeMs ?? Date.now() - start,
        pagesConsulted: batchTechnicalLog?.pagesConsulted ?? totalPagesConsulted,
        failureReason: batchTechnicalLog?.failureReason ?? (overallOk ? null : firstClientsStatus),
        operator: actorEmail || null,
      },
    });

      return job;
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Falha inesperada durante sincronização.';
    job.status = 'FAILED';
    job.error = msg;
    job.summary = msg;
    job.finishedAt = new Date().toISOString();
    return job;
  } finally {
    activeServerSyncLocks.delete(server.id);
  }
}

export function createSyncJob(
  tenantId: string,
  server: ServerRecord,
): { job: SyncJobProgress; alreadyRunning: boolean } {
  if (activeServerSyncLocks.has(server.id)) {
    const running = Array.from(syncJobs.values()).find(
      (j) =>
        j.tenantId === tenantId &&
        j.serverId === server.id &&
        (j.status === 'PENDING' || j.status === 'RUNNING'),
    );
    if (running) {
      return { job: running, alreadyRunning: true };
    }
  }

  activeServerSyncLocks.add(server.id);
  const job: SyncJobProgress = {
    jobId: newId('sync'),
    tenantId,
    serverId: server.id,
    serverName: server.name,
    status: 'PENDING',
    batchesProcessed: 0,
    customersProcessed: 0,
    importedPlans: 0,
    importedCustomers: 0,
    updatedCustomers: 0,
    pendingReviewCount: 0,
    summary: 'Sincronização em lote iniciada...',
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };

  syncJobs.set(job.jobId, job);

  // Prune old completed jobs to keep memory bounded
  if (syncJobs.size > 100) {
    const firstKey = syncJobs.keys().next().value;
    if (firstKey && firstKey !== job.jobId) {
      syncJobs.delete(firstKey);
    }
  }

  return { job, alreadyRunning: false };
}

export function startAsyncServerSync(
  tenantId: string,
  server: ServerRecord,
  actorEmail?: string,
): { job: SyncJobProgress; alreadyRunning: boolean } {
  const { job, alreadyRunning } = createSyncJob(tenantId, server);
  if (!alreadyRunning) {
    setImmediate(() => {
      void runServerSyncJob(job, actorEmail);
    });
  }
  return { job, alreadyRunning };
}

export function getSyncJob(tenantId: string, jobId: string): SyncJobProgress | null {
  const job = syncJobs.get(jobId);
  if (!job || job.tenantId !== tenantId) return null;
  return job;
}
