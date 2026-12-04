import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  Ban,
  CheckCircle2,
  Clock,
  Megaphone,
  MessageCircle,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Trash2,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import { api } from '../lib/api';
import type {
  CampaignRecipientRecord,
  CampaignRecord,
  CampaignStatus,
  CampaignType,
  RecipientStatus,
} from '../types';

interface CampaignsPageProps {
  onNotify: (type: 'success' | 'error', message: string) => void;
}

const CAMPAIGN_TYPE_LABELS: Record<CampaignType, string> = {
  indique_ganhe: 'Indique e Ganhe',
  responde_ganhe: 'Responde e Ganhe',
  aviso: 'Aviso Geral',
};

const CAMPAIGN_STATUS_META: Record<
  CampaignStatus,
  { label: string; className: string }
> = {
  rascunho: { label: 'Rascunho', className: 'bg-slate-100 text-slate-700 border-slate-200' },
  rodando: { label: 'Rodando', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  pausada: { label: 'Pausada', className: 'bg-amber-50 text-amber-700 border-amber-200' },
  concluida: { label: 'Concluída', className: 'bg-blue-50 text-blue-700 border-blue-200' },
  cancelada: { label: 'Cancelada', className: 'bg-red-50 text-red-700 border-red-200' },
};

const RECIPIENT_STATUS_META: Record<
  RecipientStatus,
  { label: string; className: string }
> = {
  pendente: { label: 'Pendente', className: 'bg-slate-100 text-slate-600' },
  enviado: { label: 'Enviado', className: 'bg-sky-50 text-sky-700' },
  respondeu: { label: 'Respondeu (Lead)', className: 'bg-emerald-50 text-emerald-700' },
  erro: { label: 'Erro', className: 'bg-red-50 text-red-700' },
  opt_out: { label: 'Descadastrado (SAIR)', className: 'bg-amber-50 text-amber-700' },
};

export function CampaignsPage({ onNotify }: CampaignsPageProps) {
  const [campaigns, setCampaigns] = useState<CampaignRecord[]>([]);
  const [optOutsCount, setOptOutsCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);

  // Create form state
  const [nome, setNome] = useState('');
  const [tipo, setTipo] = useState<CampaignType>('indique_ganhe');
  const [targetAudience, setTargetAudience] = useState<'all' | 'active' | 'expired' | 'manual'>('active');
  const [manualPhones, setManualPhones] = useState('');
  const [mensagemVariacao1, setMensagemVariacao1] = useState(
    '{Oi|Olá|Tudo bem?}, {{nome}}! Estamos com uma campanha especial *Indique e Ganhe*: indique um amigo e ganhe créditos na sua renovação. Quer participar? Responda *QUERO*.',
  );
  const [mensagemVariacao2, setMensagemVariacao2] = useState(
    '{Olá|Oi}, {{nome}}! Que tal ganhar bônus na sua assinatura? No nosso *Indique e Ganhe* você indica e já garante vantagem. Responda *QUERO* para receber as instruções!',
  );
  const [imagemUrl, setImagemUrl] = useState('');
  const [palavraChaveResposta, setPalavraChaveResposta] = useState('QUERO');
  const [mensagemRespostaAutomatica, setMensagemRespostaAutomatica] = useState(
    'Perfeito! Para participar do *Indique e Ganhe*, basta enviar o contato do seu amigo aqui e avisar que foi indicação sua. Assim que ele ativar, seu bônus é liberado!',
  );
  const [horarioInicio, setHorarioInicio] = useState('09:00');
  const [horarioFim, setHorarioFim] = useState('19:00');
  const [limiteDiario, setLimiteDiario] = useState(30);
  const [delayMinSegundos, setDelayMinSegundos] = useState(45);
  const [delayMaxSegundos, setDelayMaxSegundos] = useState(150);

  // Leads / Recipients modal state
  const [inspectingCampaign, setInspectingCampaign] = useState<CampaignRecord | null>(null);
  const [recipients, setRecipients] = useState<CampaignRecipientRecord[]>([]);
  const [loadingRecipients, setLoadingRecipients] = useState(false);
  const [recipientFilter, setRecipientFilter] = useState<'all' | 'respondeu' | 'enviado' | 'pendente' | 'opt_out'>('respondeu');

  const loadCampaigns = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await api.getCampaigns();
      setCampaigns(res.items || []);
      setOptOutsCount(res.optOutsCount || 0);
    } catch (err) {
      if (!silent) {
        onNotify('error', err instanceof Error ? err.message : 'Erro ao carregar campanhas.');
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadCampaigns();
  }, [loadCampaigns]);

  // Real-time refresh every 15s while any campaign is running (paused when tab is hidden)
  useEffect(() => {
    const hasRunning = campaigns.some((c) => c.status === 'rodando');
    if (!hasRunning) return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void loadCampaigns(true);
    }, 15000);
    const onVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        void loadCampaigns(true);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [campaigns, loadCampaigns]);

  const handleTipoChange = (nextTipo: CampaignType) => {
    setTipo(nextTipo);
    if (nextTipo === 'indique_ganhe') {
      setPalavraChaveResposta('QUERO');
      setMensagemVariacao1(
        '{Oi|Olá|Tudo bem?}, {{nome}}! Estamos com uma campanha especial *Indique e Ganhe*: indique um amigo e ganhe créditos na sua renovação. Quer participar? Responda *QUERO*.',
      );
      setMensagemVariacao2(
        '{Olá|Oi}, {{nome}}! Que tal ganhar bônus na sua assinatura? No nosso *Indique e Ganhe* você indica e já garante vantagem. Responda *QUERO* para receber as instruções!',
      );
      setMensagemRespostaAutomatica(
        'Perfeito! Para participar do *Indique e Ganhe*, basta enviar o contato do seu amigo aqui e avisar que foi indicação sua. Assim que ele ativar, seu bônus é liberado!',
      );
    } else if (nextTipo === 'responde_ganhe') {
      setPalavraChaveResposta('EUQUERO');
      setMensagemVariacao1(
        '{Oi|Olá}, {{nome}}! Preparamos um presente exclusivo no *Responde e Ganhe*. Responda *EUQUERO* agora para desbloquear seu benefício!',
      );
      setMensagemVariacao2(
        '{Tudo bem|Olá}, {{nome}}? Temos um bônus disponível para você hoje! Envie *EUQUERO* para garantir o seu.',
      );
      setMensagemRespostaAutomatica(
        'Show! Você garantiu seu bônus do *Responde e Ganhe*! Nossa equipe já registrou sua participação aqui.',
      );
    } else {
      setPalavraChaveResposta('');
      setMensagemVariacao1(
        '{Oi|Olá}, {{nome}}! Passando para deixar um aviso importante sobre o seu serviço.',
      );
      setMensagemVariacao2(
        '{Tudo bem|Olá}, {{nome}}? Temos uma novidade importante para você conferir hoje.',
      );
      setMensagemRespostaAutomatica('');
    }
  };

  const handleCreateCampaign = async (e: FormEvent, startImmediately: boolean) => {
    e.preventDefault();
    if (!nome.trim() || !mensagemVariacao1.trim()) {
      onNotify('error', 'Preencha o nome da campanha e a Mensagem Variação 1.');
      return;
    }
    if (targetAudience === 'manual' && !manualPhones.trim()) {
      onNotify('error', 'Cole pelo menos um número na lista manual.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.createCampaign({
        nome: nome.trim(),
        tipo,
        mensagemVariacao1: mensagemVariacao1.trim(),
        mensagemVariacao2: mensagemVariacao2.trim(),
        imagemUrl: imagemUrl.trim() || undefined,
        palavraChaveResposta: palavraChaveResposta.trim(),
        mensagemRespostaAutomatica: mensagemRespostaAutomatica.trim(),
        horarioInicio,
        horarioFim,
        limiteDiario,
        delayMinSegundos,
        delayMaxSegundos,
        targetAudience,
        manualPhones: targetAudience === 'manual' ? manualPhones : undefined,
        startImmediately,
      });
      onNotify(
        'success',
        `Campanha "${res.campaign.nome}" criada com ${res.recipientsCount} destinatário(s) elegível(is).`,
      );
      setNome('');
      setManualPhones('');
      setShowCreateForm(false);
      await loadCampaigns();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao criar campanha.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCampaignAction = async (
    camp: CampaignRecord,
    action: 'start' | 'pause' | 'resume' | 'cancel',
  ) => {
    setActionBusyId(camp.id);
    try {
      await api.campaignAction(camp.id, action);
      const actionLabels = {
        start: 'iniciada',
        pause: 'pausada',
        resume: 'retomada',
        cancel: 'cancelada',
      };
      onNotify('success', `Campanha "${camp.nome}" ${actionLabels[action]}.`);
      await loadCampaigns(true);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao atualizar campanha.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleDeleteCampaign = async (camp: CampaignRecord) => {
    setActionBusyId(camp.id);
    try {
      await api.deleteCampaign(camp.id);
      onNotify('success', `Campanha "${camp.nome}" removida.`);
      await loadCampaigns(true);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao remover campanha.');
    } finally {
      setActionBusyId(null);
    }
  };

  const openRecipientsModal = async (
    camp: CampaignRecord,
    defaultFilter: 'all' | 'respondeu' | 'enviado' | 'pendente' | 'opt_out' = 'respondeu',
  ) => {
    setInspectingCampaign(camp);
    setRecipientFilter(defaultFilter);
    setLoadingRecipients(true);
    try {
      const res = await api.getCampaignRecipients(camp.id);
      setRecipients(res.items || []);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Erro ao carregar destinatários.');
    } finally {
      setLoadingRecipients(false);
    }
  };

  const filteredRecipients = recipients.filter((r) =>
    recipientFilter === 'all' ? true : r.status === recipientFilter,
  );

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900">
            Campanhas &amp; Disparos Inteligentes
          </h2>
          <p className="text-sm text-slate-600">
            Disparos promocionais (Indique e Ganhe, Responde e Ganhe, Avisos) com proteção anti-banimento e rastreamento de leads.
          </p>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => void loadCampaigns()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Atualizar
          </button>
          <button
            type="button"
            onClick={() => setShowCreateForm((prev) => !prev)}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors"
          >
            {showCreateForm ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
            {showCreateForm ? 'Fechar Formulário' : 'Nova Campanha'}
          </button>
        </div>
      </div>

      {/* Anti-Ban Safety Summary Banner */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center shrink-0">
            <ShieldAlert className="w-4 h-4" />
          </div>
          <div>
            <p className="text-xs font-semibold text-slate-900">
              Blindagem Anti-Banimento Ativa no Motor de Campanhas
            </p>
            <p className="text-xs text-slate-600 mt-0.5">
              Alternância de variações + Spintax, pausa automática de 5 a 8 min a cada 10 envios, janela de horário Brasil, teto diário por chip, opt-out automático (<code className="font-mono text-[11px] bg-slate-100 px-1 rounded">SAIR</code>) e prioridade total para a fila de atendimento/cobrança.
            </p>
          </div>
        </div>
        <div className="shrink-0 flex items-center gap-2 px-3 py-2 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-800 whitespace-nowrap">
          <Ban className="w-3.5 h-3.5 shrink-0" />
          <span>
            Lista Não Perturbe (SAIR): <strong className="font-mono">{optOutsCount}</strong> contato(s)
          </span>
        </div>
      </div>

      {/* Creation Form */}
      {showCreateForm && (
        <form
          onSubmit={(e) => void handleCreateCampaign(e, false)}
          className="bg-white border border-slate-200 rounded-xl p-6 space-y-6"
        >
          <div className="flex items-center justify-between border-b border-slate-100 pb-4">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-blue-50 text-blue-700 flex items-center justify-center">
                <Megaphone className="w-4 h-4" />
              </div>
              <div>
                <h3 className="font-display text-sm font-semibold text-slate-900">
                  Criar Nova Campanha Inteligente
                </h3>
                <p className="text-xs text-slate-500">
                  Configure público-alvo, variações de mensagem, gatilho de resposta e limites anti-ban.
                </p>
              </div>
            </div>
          </div>

          {/* 1. Identification & Audience */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Nome da Campanha *
              </label>
              <input
                type="text"
                required
                value={nome}
                onChange={(e) => setNome(e.target.value)}
                placeholder="Ex: Indique e Ganhe Dezembro"
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Tipo da Campanha
              </label>
              <select
                value={tipo}
                onChange={(e) => handleTipoChange(e.target.value as CampaignType)}
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
              >
                <option value="indique_ganhe">Indique e Ganhe</option>
                <option value="responde_ganhe">Responde e Ganhe</option>
                <option value="aviso">Aviso Geral</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Público-Alvo (filtra Opt-Out automaticamente)
              </label>
              <select
                value={targetAudience}
                onChange={(e) =>
                  setTargetAudience(e.target.value as 'all' | 'active' | 'expired' | 'manual')
                }
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
              >
                <option value="active">Apenas Clientes Ativos</option>
                <option value="expired">Vencidos (últimos 30 dias)</option>
                <option value="all">Todos os Clientes Cadastrados</option>
                <option value="manual">Importação Manual de Lista</option>
              </select>
            </div>
          </div>

          {targetAudience === 'manual' && (
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Lista Manual de Números (um por linha ou separados por vírgula)
              </label>
              <textarea
                rows={4}
                value={manualPhones}
                onChange={(e) => setManualPhones(e.target.value)}
                placeholder={'5571999999999\nJoão Silva - 5511988887777'}
                className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-white"
              />
            </div>
          )}

          {/* 2. Message Editor */}
          <div className="space-y-4 pt-2 border-t border-slate-100">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-semibold text-slate-800 flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-blue-600" />
                Editor de Mensagens (Suporta <code className="font-mono bg-slate-100 px-1 rounded">{'{{nome}}'}</code> e Spintax <code className="font-mono bg-slate-100 px-1 rounded">{'{Oi|Olá|Tudo bem?}'}</code>)
              </h4>
              <span className="text-[11px] text-slate-500">
                Rodapé &ldquo;Responda SAIR...&rdquo; é anexado automaticamente
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Mensagem Variação 1 *
                </label>
                <textarea
                  rows={4}
                  required
                  value={mensagemVariacao1}
                  onChange={(e) => setMensagemVariacao1(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Mensagem Variação 2 (recomendado para alternância anti-ban)
                </label>
                <textarea
                  rows={4}
                  value={mensagemVariacao2}
                  onChange={(e) => setMensagemVariacao2(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  URL de Imagem (opcional, HTTPS)
                </label>
                <input
                  type="url"
                  value={imagemUrl}
                  onChange={(e) => setImagemUrl(e.target.value)}
                  placeholder="https://exemplo.com/banner.jpg"
                  className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Palavra-chave de Resposta (Lead)
                </label>
                <input
                  type="text"
                  value={palavraChaveResposta}
                  onChange={(e) => setPalavraChaveResposta(e.target.value)}
                  placeholder="Ex: QUERO"
                  className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Resposta Automática ao Engajar
                </label>
                <input
                  type="text"
                  value={mensagemRespostaAutomatica}
                  onChange={(e) => setMensagemRespostaAutomatica(e.target.value)}
                  placeholder="Enviada quando o cliente digita a palavra-chave"
                  className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
                />
              </div>
            </div>
          </div>

          {/* 3. Anti-Ban Controls */}
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
            <h4 className="text-xs font-semibold text-slate-800 flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-slate-600" />
              Painel Anti-Banimento (Fuso Horário Brasil)
            </h4>
            <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
              <div>
                <label className="block text-[11px] font-medium text-slate-700 mb-1">
                  Horário Início
                </label>
                <input
                  type="time"
                  value={horarioInicio}
                  onChange={(e) => setHorarioInicio(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg bg-white"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-700 mb-1">
                  Horário Fim
                </label>
                <input
                  type="time"
                  value={horarioFim}
                  onChange={(e) => setHorarioFim(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg bg-white"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-700 mb-1">
                  Limite Diário
                </label>
                <input
                  type="number"
                  min={1}
                  max={500}
                  value={limiteDiario}
                  onChange={(e) => setLimiteDiario(Math.max(1, Number.parseInt(e.target.value, 10) || 30))}
                  className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums border border-slate-200 rounded-lg bg-white"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-700 mb-1">
                  Delay Mín. (seg)
                </label>
                <input
                  type="number"
                  min={10}
                  max={600}
                  value={delayMinSegundos}
                  onChange={(e) =>
                    setDelayMinSegundos(Math.max(10, Number.parseInt(e.target.value, 10) || 45))
                  }
                  className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums border border-slate-200 rounded-lg bg-white"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-700 mb-1">
                  Delay Máx. (seg)
                </label>
                <input
                  type="number"
                  min={10}
                  max={900}
                  value={delayMaxSegundos}
                  onChange={(e) =>
                    setDelayMaxSegundos(Math.max(10, Number.parseInt(e.target.value, 10) || 150))
                  }
                  className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums border border-slate-200 rounded-lg bg-white"
                />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-3 pt-2 border-t border-slate-100">
            <button
              type="button"
              onClick={() => setShowCreateForm(false)}
              className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-lg disabled:opacity-50"
            >
              {submitting ? 'Salvando...' : 'Salvar como Rascunho'}
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={(e) => void handleCreateCampaign(e, true)}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5" />
              {submitting ? 'Criando...' : 'Criar e Iniciar Disparo'}
            </button>
          </div>
        </form>
      )}

      {/* Real-time Campaign Dashboard */}
      {loading ? (
        <div className="space-y-4">
          {[1, 2].map((n) => (
            <div key={n} className="h-44 bg-white border border-slate-200 rounded-xl animate-pulse" />
          ))}
        </div>
      ) : campaigns.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center space-y-3">
          <div className="w-11 h-11 rounded-xl bg-blue-50 text-blue-700 flex items-center justify-center mx-auto">
            <Megaphone className="w-5 h-5" />
          </div>
          <div>
            <h3 className="font-display text-base font-semibold text-slate-900">
              Nenhuma campanha criada ainda
            </h3>
            <p className="text-xs text-slate-500 max-w-md mx-auto mt-1">
              Crie campanhas de Indique e Ganhe, Responde e Ganhe ou Avisos Gerais com proteção anti-banimento automática.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowCreateForm(true)}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg"
          >
            <Plus className="w-3.5 h-3.5" />
            Criar Primeira Campanha
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {campaigns.map((camp) => {
            const counts = camp.counts || {
              total: 0,
              pendente: 0,
              enviado: 0,
              respondeu: 0,
              erro: 0,
              optOut: 0,
            };
            const statusMeta = CAMPAIGN_STATUS_META[camp.status] || CAMPAIGN_STATUS_META.rascunho;
            const busy = actionBusyId === camp.id;
            const progressPct =
              counts.total > 0
                ? Math.min(100, Math.round(((counts.total - counts.pendente) / counts.total) * 100))
                : 0;

            return (
              <div
                key={camp.id}
                className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
              >
                <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="font-display text-base font-semibold text-slate-900">
                        {camp.nome}
                      </h3>
                      <span
                        className={`inline-flex items-center px-2 py-0.5 text-[11px] font-semibold rounded-md border ${statusMeta.className}`}
                      >
                        {statusMeta.label}
                      </span>
                      <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-medium rounded-md bg-slate-100 text-slate-700">
                        {CAMPAIGN_TYPE_LABELS[camp.tipo] || camp.tipo}
                      </span>
                      {camp.palavraChaveResposta && (
                        <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-mono rounded-md bg-indigo-50 text-indigo-700">
                          Gatilho: {camp.palavraChaveResposta}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-slate-500">
                      Janela {camp.horarioInicio}–{camp.horarioFim} · Máx. {camp.limiteDiario}/dia · Intervalo {camp.delayMinSegundos}s–{camp.delayMaxSegundos}s · Progresso {progressPct}%
                    </p>
                  </div>

                  {/* Action Buttons */}
                  <div className="flex flex-wrap items-center gap-2">
                    {camp.status === 'rascunho' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleCampaignAction(camp, 'start')}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg disabled:opacity-50"
                      >
                        <Play className="w-3.5 h-3.5" />
                        Iniciar
                      </button>
                    )}

                    {camp.status === 'rodando' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleCampaignAction(camp, 'pause')}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-amber-800 bg-amber-100 hover:bg-amber-200 rounded-lg disabled:opacity-50"
                      >
                        <Pause className="w-3.5 h-3.5" />
                        Pausar
                      </button>
                    )}

                    {camp.status === 'pausada' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleCampaignAction(camp, 'resume')}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg disabled:opacity-50"
                      >
                        <Play className="w-3.5 h-3.5" />
                        Retomar
                      </button>
                    )}

                    {(camp.status === 'rascunho' ||
                      camp.status === 'rodando' ||
                      camp.status === 'pausada') && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleCampaignAction(camp, 'cancel')}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 rounded-lg disabled:opacity-50"
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        Cancelar
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() =>
                        void openRecipientsModal(
                          camp,
                          counts.respondeu > 0 ? 'respondeu' : 'all',
                        )
                      }
                      className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg"
                    >
                      <Users className="w-3.5 h-3.5" />
                      Ver Leads ({counts.respondeu}) / Lista
                    </button>

                    {camp.status !== 'rodando' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDeleteCampaign(camp)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-500 hover:text-red-700 hover:bg-red-50 rounded-lg disabled:opacity-50"
                        title="Excluir campanha"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Progress Bar */}
                <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-blue-600 transition-all duration-300"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>

                {/* Metric Cards */}
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                  <div className="p-3 rounded-lg bg-slate-50 border border-slate-200/80">
                    <p className="text-[11px] font-medium text-slate-500">Total na Lista</p>
                    <p className="text-lg font-bold font-mono tabular-nums text-slate-900 mt-0.5">
                      {counts.total}
                    </p>
                  </div>

                  <div className="p-3 rounded-lg bg-sky-50/70 border border-sky-200/80">
                    <p className="text-[11px] font-medium text-sky-700 flex items-center gap-1">
                      <Send className="w-3 h-3" />
                      Enviados
                    </p>
                    <p className="text-lg font-bold font-mono tabular-nums text-sky-900 mt-0.5">
                      {counts.enviado}
                    </p>
                  </div>

                  <div className="p-3 rounded-lg bg-slate-50 border border-slate-200/80">
                    <p className="text-[11px] font-medium text-slate-500 flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      Pendentes
                    </p>
                    <p className="text-lg font-bold font-mono tabular-nums text-slate-800 mt-0.5">
                      {counts.pendente}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => void openRecipientsModal(camp, 'respondeu')}
                    className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-left hover:bg-emerald-100/70 transition-colors"
                  >
                    <p className="text-[11px] font-medium text-emerald-700 flex items-center gap-1">
                      <MessageCircle className="w-3 h-3" />
                      Responderam (Leads)
                    </p>
                    <p className="text-lg font-bold font-mono tabular-nums text-emerald-900 mt-0.5">
                      {counts.respondeu}
                    </p>
                  </button>

                  <div className="p-3 rounded-lg bg-amber-50/70 border border-amber-200/80">
                    <p className="text-[11px] font-medium text-amber-800 flex items-center gap-1">
                      <Ban className="w-3 h-3" />
                      Descadastrados (SAIR)
                    </p>
                    <p className="text-lg font-bold font-mono tabular-nums text-amber-900 mt-0.5">
                      {counts.optOut}
                    </p>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Leads / Recipients Modal */}
      {inspectingCampaign && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50">
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-3xl bg-white border border-slate-200 rounded-xl overflow-hidden flex flex-col max-h-[85vh]"
          >
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between shrink-0">
              <div>
                <h3 className="font-display text-base font-semibold text-slate-900">
                  Leads &amp; Destinatários — {inspectingCampaign.nome}
                </h3>
                <p className="text-xs text-slate-500">
                  Acompanhe os clientes que engajaram para entregar o bônus ou prêmio.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setInspectingCampaign(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="px-6 py-3 border-b border-slate-100 bg-slate-50 flex flex-wrap items-center gap-2 shrink-0">
              {(
                [
                  { id: 'respondeu', label: 'Responderam (Leads)' },
                  { id: 'all', label: 'Todos' },
                  { id: 'enviado', label: 'Enviados' },
                  { id: 'pendente', label: 'Pendentes' },
                  { id: 'opt_out', label: 'Descadastrados (SAIR)' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setRecipientFilter(tab.id)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors ${
                    recipientFilter === tab.id
                      ? 'bg-blue-700 text-white'
                      : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="flex-1 overflow-y-auto p-6">
              {loadingRecipients ? (
                <div className="space-y-2">
                  {[1, 2, 3].map((n) => (
                    <div key={n} className="h-10 bg-slate-100 rounded animate-pulse" />
                  ))}
                </div>
              ) : filteredRecipients.length === 0 ? (
                <div className="text-center py-8 text-xs text-slate-500">
                  Nenhum contato encontrado neste filtro.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 text-[11px] font-semibold text-slate-500 uppercase">
                        <th className="py-2 pr-4">Cliente</th>
                        <th className="py-2 pr-4">WhatsApp</th>
                        <th className="py-2 pr-4">Status</th>
                        <th className="py-2 pr-4">Var.</th>
                        <th className="py-2">Horário</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-xs">
                      {filteredRecipients.map((r) => {
                        const meta = RECIPIENT_STATUS_META[r.status] || RECIPIENT_STATUS_META.pendente;
                        const timestamp = r.respondeuEm || r.enviadoEm;
                        return (
                          <tr key={r.id}>
                            <td className="py-2.5 pr-4 font-medium text-slate-900">
                              <span className="inline-flex items-center gap-1.5">
                                {r.status === 'respondeu' && (
                                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                                )}
                                {r.nome}
                              </span>
                            </td>
                            <td className="py-2.5 pr-4 font-mono text-slate-700">{r.telefone}</td>
                            <td className="py-2.5 pr-4">
                              <span
                                className={`inline-flex px-2 py-0.5 rounded-md text-[11px] font-medium ${meta.className}`}
                              >
                                {meta.label}
                              </span>
                            </td>
                            <td className="py-2.5 pr-4 font-mono text-slate-500">V{r.variacaoUsada}</td>
                            <td className="py-2.5 font-mono text-slate-500">
                              {timestamp ? new Date(timestamp).toLocaleString('pt-BR') : '—'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
