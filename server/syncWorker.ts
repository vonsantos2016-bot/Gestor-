import { enqueuePanelOperation, getPanelAdapter } from './adapters/PanelAdapter.ts';
import type { CustomersBatchResult, ExternalParsedCustomer, ExternalParsedPlan } from './adapters/PanelAdapter.ts';
import { encryptSecret } from './crypto.ts';
import { addIntegrationLog, getDb, newId, persistStore } from './store.ts';
import type { Customer, Plan, ServerRecord, SyncJobProgress } from './types.ts';

const BATCH_SIZE = 50;
const SYNC_CONCURRENCY = 5;
const WAVE_DELAY_MS = 100;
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

export function applyUpsertBatch(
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

  // Index existing plans for O(1) lookup
  const planByExtId = new Map<string, Plan>();
  const planByName = new Map<string, Plan>();
  let fallbackPlan: Plan | undefined;

  for (const p of db.plans) {
    if (p.tenantId !== tenantId || p.serverId !== server.id) continue;
    if (!fallbackPlan) fallbackPlan = p;
    if (p.externalPlanId) planByExtId.set(p.externalPlanId, p);
    if (p.name) planByName.set(p.name, p);
  }

  const newPlans: Plan[] = [];
  for (const extPlan of plans) {
    const existingPlan =
      (extPlan.externalPlanId ? planByExtId.get(extPlan.externalPlanId) : undefined) ||
      planByName.get(extPlan.name);

    if (!existingPlan) {
      const createdPlan: Plan = {
        id: newId('pln'),
        tenantId,
        serverId: server.id,
        name: extPlan.name,
        durationDays: extPlan.durationDays,
        priceCents: extPlan.priceCents,
        externalPlanId: extPlan.externalPlanId,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      newPlans.push(createdPlan);
      if (createdPlan.externalPlanId) planByExtId.set(createdPlan.externalPlanId, createdPlan);
      if (createdPlan.name) planByName.set(createdPlan.name, createdPlan);
      if (!fallbackPlan) fallbackPlan = createdPlan;
      importedPlans += 1;
    } else {
      existingPlan.name = extPlan.name;
      existingPlan.durationDays = extPlan.durationDays;
      existingPlan.priceCents = extPlan.priceCents;
      if (extPlan.externalPlanId) {
        existingPlan.externalPlanId = extPlan.externalPlanId;
        planByExtId.set(extPlan.externalPlanId, existingPlan);
      }
      if (extPlan.name) planByName.set(extPlan.name, existingPlan);
      existingPlan.updatedAt = nowIso;
    }
  }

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
    newPlans.push(fallbackPlan);
    planByExtId.set(fallbackPlan.externalPlanId, fallbackPlan);
    planByName.set(fallbackPlan.name, fallbackPlan);
    importedPlans += 1;
  }

  if (newPlans.length > 0) {
    db.plans.push(...newPlans);
  }

  // Index existing customers for O(1) lookup (avoids O(N^2) scans during bulk sync)
  const customerByExtId = new Map<string, Customer>();
  const customerByUsername = new Map<string, Customer>();
  for (const c of db.customers) {
    if (c.tenantId !== tenantId || c.serverId !== server.id) continue;
    if (c.externalId) customerByExtId.set(c.externalId, c);
    if (c.username) customerByUsername.set(c.username.toLowerCase(), c);
  }

  const newCustomers: Customer[] = [];
  for (const extCus of customers) {
    const matchedPlan =
      (extCus.planExternalId ? planByExtId.get(extCus.planExternalId) : undefined) ||
      (extCus.planName ? planByName.get(extCus.planName) : undefined) ||
      fallbackPlan;

    if (!matchedPlan) continue;
    if (extCus.pendingReview) pendingReviewCount += 1;

    const lowerUsername = (extCus.username || '').toLowerCase();
    const existingCustomer =
      (extCus.externalId ? customerByExtId.get(extCus.externalId) : undefined) ||
      (lowerUsername ? customerByUsername.get(lowerUsername) : undefined);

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
        customerByExtId.set(extCus.externalId, existingCustomer);
      }
      if (extCus.username) {
        existingCustomer.username = extCus.username;
        customerByUsername.set(extCus.username.toLowerCase(), existingCustomer);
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

      const createdCustomer: Customer = {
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
      };
      newCustomers.push(createdCustomer);
      if (createdCustomer.externalId) customerByExtId.set(createdCustomer.externalId, createdCustomer);
      if (createdCustomer.username) customerByUsername.set(createdCustomer.username.toLowerCase(), createdCustomer);
      importedCustomers += 1;
    }
  }

  if (newCustomers.length > 0) {
    // Batch prepend in reverse-chronological order (single allocation instead of O(N^2) unshift)
    db.customers = [...newCustomers.reverse(), ...db.customers];
  }

  return { importedPlans, importedCustomers, updatedCustomers, pendingReviewCount };
}

function updateJobProgress(job: SyncJobProgress, batchesProcessed: number, totalPages?: number): void {
  job.batchesProcessed = batchesProcessed;
  if (totalPages && totalPages > 0) {
    job.totalPages = totalPages;
    job.progressPercent = Math.min(95, Math.max(10, Math.round((batchesProcessed / totalPages) * 90)));
  } else {
    job.progressPercent = Math.min(90, Math.max(12, batchesProcessed * 18));
  }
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
    job.progressPercent = 100;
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
    job.batchesProcessed = 1;
    job.totalPages = 1;
    job.customersProcessed = localCustomers.length;
    job.totalCustomers = localCustomers.length;
    job.progressPercent = 100;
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
  job.progressPercent = 5;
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

      // Step 1: Fetch page 1 first to discover actionHint, totalPages, and totalCount
      const firstBatch = await adapter.fetchCustomersBatch(server, {
        page: 1,
        limit: BATCH_SIZE,
      });

      firstClientsStatus = firstBatch.statusText;
      firstClientsSample = firstBatch.rawSample;
      actionHint = firstBatch.actionUsed;
      confirmedEmptyList = Boolean(firstBatch.isConfirmedEmptyList);
      if (firstBatch.technicalLog) {
        batchTechnicalLog = firstBatch.technicalLog;
      }
      preserveDecimalCredits(server, firstBatch.creditsRemaining);

      if (firstBatch.ok) {
        anyBatchOk = true;
        totalPagesConsulted = firstBatch.pagesConsulted ?? 1;
        if (firstBatch.totalCount) {
          job.totalCustomers = firstBatch.totalCount;
        }

        for (const cus of firstBatch.customers) {
          const key = cus.externalId
            ? `id:${cus.externalId}`
            : `user:${cus.username.toLowerCase()}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            allCustomers.push(cus);
          }
        }
        job.customersProcessed = allCustomers.length;

        const knownTotalPages = firstBatch.totalPages
          ? Math.min(MAX_BATCH_PAGES, firstBatch.totalPages)
          : firstBatch.totalCount
            ? Math.min(MAX_BATCH_PAGES, Math.ceil(firstBatch.totalCount / BATCH_SIZE))
            : undefined;

        updateJobProgress(job, totalPagesConsulted, knownTotalPages);

        const doneAfterFirstPage =
          firstBatch.customers.length === 0 ||
          (firstBatch.totalCount !== undefined && allCustomers.length >= firstBatch.totalCount) ||
          (knownTotalPages !== undefined && knownTotalPages <= 1) ||
          (knownTotalPages === undefined && firstBatch.customers.length < BATCH_SIZE);

        // Step 2: Fetch remaining pages in controlled parallel waves of SYNC_CONCURRENCY (5) via Promise.allSettled
        if (!doneAfterFirstPage) {
          const targetLastPage = knownTotalPages ?? MAX_BATCH_PAGES;
          for (let startPage = 2; startPage <= targetLastPage; startPage += SYNC_CONCURRENCY) {
            if (startPage > 2 && WAVE_DELAY_MS > 0) {
              await sleep(WAVE_DELAY_MS);
            }

            const wavePages: number[] = [];
            for (let p = startPage; p < startPage + SYNC_CONCURRENCY && p <= targetLastPage; p += 1) {
              wavePages.push(p);
            }

            const waveResults = await Promise.allSettled(
              wavePages.map((page) =>
                adapter.fetchCustomersBatch(server, {
                  page,
                  limit: BATCH_SIZE,
                  actionHint,
                }),
              ),
            );

            let stopAfterWave = false;
            for (const outcome of waveResults) {
              if (outcome.status !== 'fulfilled' || !outcome.value.ok) {
                if (knownTotalPages === undefined) {
                  stopAfterWave = true;
                }
                continue;
              }
              const batch = outcome.value;
              totalPagesConsulted += 1;

              if (batch.customers.length === 0) {
                stopAfterWave = true;
                continue;
              }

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

              if (
                newInBatch === 0 ||
                (firstBatch.totalCount !== undefined && allCustomers.length >= firstBatch.totalCount) ||
                (knownTotalPages === undefined && batch.customers.length < BATCH_SIZE)
              ) {
                stopAfterWave = true;
              }
            }

            updateJobProgress(job, totalPagesConsulted, knownTotalPages);
            if (stopAfterWave) break;
          }
        }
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
      job.progressPercent = 100;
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
    job.progressPercent = 100;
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
    progressPercent: 5,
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

export function getLatestSyncJobForTenant(
  tenantId: string,
  serverId?: string,
): SyncJobProgress | null {
  const jobs = Array.from(syncJobs.values()).filter(
    (j) => j.tenantId === tenantId && (!serverId || j.serverId === serverId),
  );
  if (jobs.length === 0) return null;

  const active = [...jobs].reverse().find((j) => j.status === 'RUNNING' || j.status === 'PENDING');
  if (active) return active;

  return jobs[jobs.length - 1] || null;
}
