import React, { useEffect, useRef, useState } from 'react';
import {
  ExternalLink,
  ShieldCheck,
  CheckCircle2,
  Copy,
  Check,
  Loader2,
  X,
  Sparkles,
  Clock,
  Terminal,
  Bookmark,
  AlertCircle,
  HelpCircle,
} from 'lucide-react';
import { api } from '../lib/api';
import type { ServerItem } from '../types';

interface BridgeLoginModalProps {
  open: boolean;
  server: ServerItem;
  onClose: () => void;
  onConnected?: (updatedServer: ServerItem) => void;
}

export function BridgeLoginModal({
  open,
  server,
  onClose,
  onConnected,
}: BridgeLoginModalProps) {
  const [loading, setLoading] = useState(true);
  const [bridgeToken, setBridgeToken] = useState<string>('');
  const [bookmarklet, setBookmarklet] = useState<string>('');
  const [expiresIn, setExpiresIn] = useState<number>(900);
  const [windowOpened, setWindowOpened] = useState<boolean>(false);
  const [copiedBookmarklet, setCopiedBookmarklet] = useState(false);
  const [copiedConsole, setCopiedConsole] = useState(false);
  const [isConnected, setIsConnected] = useState(false);
  const [connectedServer, setConnectedServer] = useState<ServerItem | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const countdownIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const openPopupWindow = (targetUrl: string) => {
    try {
      const w = 1040;
      const h = 740;
      const left = Math.max(0, Math.round(window.screen.width / 2 - w / 2));
      const top = Math.max(0, Math.round(window.screen.height / 2 - h / 2));
      const pop = window.open(
        targetUrl,
        'PainelSyncBridgeAuth',
        `width=${w},height=${h},top=${top},left=${left},scrollbars=yes,resizable=yes,status=no,toolbar=no,menubar=no`,
      );
      if (pop) {
        setWindowOpened(true);
        pop.focus();
      } else {
        setWindowOpened(false);
      }
    } catch {
      setWindowOpened(false);
    }
  };

  useEffect(() => {
    if (!open || !server?.id) {
      if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
      if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
      return;
    }

    setLoading(true);
    setError(null);
    setIsConnected(false);
    setConnectedServer(null);
    setCopiedBookmarklet(false);
    setCopiedConsole(false);

    let active = true;

    api
      .createBridgeToken(server.id)
      .then((res) => {
        if (!active) return;
        setBridgeToken(res.bridgeToken);
        setBookmarklet(res.bookmarkletScript);
        setExpiresIn(res.expiresInSeconds || 900);
        setLoading(false);

        // Tenta abrir automaticamente a janela popup auxiliar
        openPopupWindow(server.url);

        // Inicia polling a cada 2 segundos
        pollIntervalRef.current = setInterval(async () => {
          if (!active) return;
          try {
            const status = await api.getBridgeStatus(server.id, res.bridgeToken);
            if (status.connected) {
              if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
              if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
              setIsConnected(true);
              setConnectedServer(status.server);
              onConnected?.(status.server);
            }
          } catch {
            // Continua tentando
          }
        }, 2000);

        // Contador regressivo de expiração
        countdownIntervalRef.current = setInterval(() => {
          if (!active) return;
          setExpiresIn((prev) => {
            if (prev <= 1) {
              if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
              if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
              return 0;
            }
            return prev - 1;
          });
        }, 1000);
      })
      .catch((err) => {
        if (!active) return;
        setLoading(false);
        setError(err instanceof Error ? err.message : 'Falha ao inicializar ponte de conexão.');
      });

    return () => {
      active = false;
      if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
      if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
    };
  }, [open, server?.id, server?.url]);

  if (!open) return null;

  const handleCopyBookmarklet = async () => {
    if (!bookmarklet) return;
    try {
      await navigator.clipboard.writeText(bookmarklet);
      setCopiedBookmarklet(true);
      setTimeout(() => setCopiedBookmarklet(false), 2500);
    } catch {
      // Fallback
    }
  };

  const handleCopyConsoleScript = async () => {
    if (!bookmarklet) return;
    try {
      // Remove prefixo javascript: para colar direto no Console F12
      const rawCode = bookmarklet.replace(/^javascript:/i, '');
      await navigator.clipboard.writeText(rawCode);
      setCopiedConsole(true);
      setTimeout(() => setCopiedConsole(false), 2500);
    } catch {
      // Fallback
    }
  };

  const minutes = Math.floor(expiresIn / 60);
  const seconds = expiresIn % 60;
  const timeFormatted = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-150"
    >
      <div
        className="w-full max-w-xl bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[92vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Cabeçalho */}
        <div className="px-6 py-4.5 bg-gradient-to-r from-indigo-900 via-slate-900 to-indigo-950 text-white flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-indigo-500/20 border border-indigo-400/30 text-indigo-300">
              <Sparkles className="w-5 h-5 text-indigo-300" />
            </div>
            <div>
              <h2 className="text-sm font-bold tracking-tight text-white flex items-center gap-2">
                Janela de Login Conectada
                <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-400/30">
                  Anti-Cloudflare 100%
                </span>
              </h2>
              <p className="text-[11px] text-slate-300">
                {server.name} · {server.url}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-white hover:bg-white/10 rounded-lg transition-colors"
            title="Fechar"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Corpo */}
        <div className="p-6 overflow-y-auto space-y-5 flex-1">
          {loading ? (
            <div className="py-12 flex flex-col items-center justify-center gap-3 text-center">
              <Loader2 className="w-8 h-8 animate-spin text-indigo-600" />
              <p className="text-xs font-semibold text-slate-700">
                Gerando ponte segura temporária...
              </p>
              <p className="text-[11px] text-slate-500">
                Preparando credenciais criptografadas de sessão.
              </p>
            </div>
          ) : error ? (
            <div className="p-4 rounded-xl bg-red-50 border border-red-200 text-red-900 space-y-2">
              <div className="flex items-center gap-2 text-xs font-bold text-red-950">
                <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
                <span>Falha na Ponte de Conexão</span>
              </div>
              <p className="text-xs text-red-800">{error}</p>
              <button
                type="button"
                onClick={onClose}
                className="mt-2 px-3 py-1.5 text-xs font-semibold text-red-900 bg-red-100 hover:bg-red-200 rounded-lg transition-colors"
              >
                Fechar e tentar novamente
              </button>
            </div>
          ) : isConnected ? (
            <div className="py-6 flex flex-col items-center justify-center gap-4 text-center">
              <div className="w-16 h-16 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center shadow-inner animate-in zoom-in-75 duration-300">
                <CheckCircle2 className="w-10 h-10 text-emerald-600" />
              </div>
              <div className="space-y-1 max-w-sm">
                <h3 className="text-base font-bold text-slate-900">
                  Painel Conectado com Sucesso!
                </h3>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Os cookies e chaves de sessão foram capturados, criptografados com AES-256 e salvos no PainelSync.
                </p>
              </div>

              <div className="w-full max-w-md p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-left space-y-1.5 text-xs">
                <div className="flex items-center justify-between text-emerald-950 font-semibold">
                  <span className="flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-emerald-700" />
                    Status da Conexão
                  </span>
                  <span className="px-2 py-0.5 rounded-full bg-emerald-200/80 text-emerald-900 text-[10px] font-bold uppercase tracking-wider">
                    ONLINE / CONECTADO
                  </span>
                </div>
                <p className="text-[11px] text-emerald-800">
                  {connectedServer?.lastStageSummary || 'Conectado via Janela de Login Auxiliar (Ponte 1-Clique)'}
                </p>
              </div>

              <button
                type="button"
                onClick={onClose}
                className="w-full max-w-xs mt-2 py-2.5 px-4 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl shadow-md transition-colors"
              >
                Concluir e Voltar aos Servidores
              </button>
            </div>
          ) : (
            <div className="space-y-5">
              {/* Alerta de status / polling */}
              <div className="p-3.5 rounded-xl bg-indigo-50 border border-indigo-200 flex items-center justify-between gap-3 text-xs text-indigo-950">
                <div className="flex items-center gap-2.5">
                  <span className="relative flex h-2.5 w-2.5">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-indigo-400 opacity-75"></span>
                    <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-indigo-600"></span>
                  </span>
                  <span className="font-semibold">
                    Aguardando envio da sessão... (detectado automaticamente)
                  </span>
                </div>
                <div className="inline-flex items-center gap-1 text-[11px] font-mono text-indigo-700 bg-indigo-100/70 px-2 py-0.5 rounded-md">
                  <Clock className="w-3 h-3" />
                  {timeFormatted}
                </div>
              </div>

              {/* Passo a Passo Visual */}
              <div className="space-y-3">
                {/* Passo 1 */}
                <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70 space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="w-5 h-5 rounded-full bg-slate-900 text-white text-[11px] font-bold flex items-center justify-center shrink-0">
                        1
                      </span>
                      <h4 className="text-xs font-bold text-slate-900">
                        Abrir o Painel Externo
                      </h4>
                    </div>
                    <button
                      type="button"
                      onClick={() => openPopupWindow(server.url)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 bg-indigo-100 hover:bg-indigo-200 rounded-lg transition-colors"
                    >
                      <ExternalLink className="w-3 h-3" />
                      {windowOpened ? 'Reabrir Janela' : 'Abrir Janela'}
                    </button>
                  </div>
                  <p className="text-[11px] text-slate-600 leading-relaxed">
                    A janela do seu painel externo é aberta diretamente no seu navegador, contornando qualquer bloqueio de IP ou Captcha da Cloudflare.
                  </p>
                  {!windowOpened && (
                    <div className="text-[11px] text-amber-800 bg-amber-50 p-2 rounded-lg border border-amber-200 flex items-start gap-1.5">
                      <HelpCircle className="w-3.5 h-3.5 text-amber-700 shrink-0 mt-0.5" />
                      <span>
                        Se a janela popup foi bloqueada pelo navegador,{' '}
                        <a
                          href={server.url}
                          target="_blank"
                          rel="noreferrer"
                          className="font-bold underline text-amber-900"
                        >
                          clique aqui para abrir em nova aba
                        </a>
                        .
                      </span>
                    </div>
                  )}
                </div>

                {/* Passo 2 */}
                <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70 space-y-1.5">
                  <div className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-slate-900 text-white text-[11px] font-bold flex items-center justify-center shrink-0">
                      2
                    </span>
                    <h4 className="text-xs font-bold text-slate-900">
                      Faça Login no Painel Externo
                    </h4>
                  </div>
                  <p className="text-[11px] text-slate-600 leading-relaxed">
                    Na janela que se abriu, preencha normalmente seu usuário e senha até ver a dashboard do painel.
                  </p>
                </div>

                {/* Passo 3 */}
                <div className="p-3.5 rounded-xl border-2 border-indigo-200 bg-indigo-50/40 space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="w-5 h-5 rounded-full bg-indigo-600 text-white text-[11px] font-bold flex items-center justify-center shrink-0">
                        3
                      </span>
                      <h4 className="text-xs font-bold text-slate-900">
                        Sincronizar em 1-Clique
                      </h4>
                    </div>
                    <span className="text-[10px] font-bold uppercase tracking-wide text-indigo-700 bg-indigo-100 px-2 py-0.5 rounded">
                      Gatilho Instantâneo
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-600 leading-relaxed">
                    Após entrar no painel, use uma das opções abaixo para enviar a sessão ao PainelSync e fechar a janela auxiliar:
                  </p>

                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-1">
                    {/* Botão Copiar Gatilho */}
                    <button
                      type="button"
                      onClick={handleCopyBookmarklet}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg shadow-sm transition-colors"
                      title="Copiar código javascript:... para colar na barra de endereços ou salvar nos favoritos"
                    >
                      {copiedBookmarklet ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-300" />
                          <span>Gatilho Copiado!</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          <span>Copiar Gatilho de Sincronização</span>
                        </>
                      )}
                    </button>

                    {/* Botão Copiar para Console */}
                    <button
                      type="button"
                      onClick={handleCopyConsoleScript}
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap"
                      title="Copiar código para colar no Console do Navegador (F12)"
                    >
                      {copiedConsole ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-600" />
                          <span>Código F12 Copiado!</span>
                        </>
                      ) : (
                        <>
                          <Terminal className="w-3.5 h-3.5 text-slate-600" />
                          <span>Copiar para Console (F12)</span>
                        </>
                      )}
                    </button>
                  </div>

                  {/* Botão arrastável para a barra de favoritos */}
                  <div className="pt-2 border-t border-indigo-200/60 flex items-center justify-between text-[11px] text-slate-500">
                    <span className="flex items-center gap-1">
                      <Bookmark className="w-3.5 h-3.5 text-indigo-500" />
                      Ou arraste este botão para sua barra de favoritos:
                    </span>
                    <a
                      href={bookmarklet}
                      onClick={(e) => {
                        e.preventDefault();
                        handleCopyBookmarklet();
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-indigo-700 bg-indigo-100 hover:bg-indigo-200 rounded-md cursor-grab active:cursor-grabbing border border-indigo-300 transition-colors"
                      title="Arraste para a barra de favoritos do navegador"
                    >
                      ⚡ PainelSync Sync
                    </a>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Rodapé */}
        <div className="px-6 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between">
          <span className="text-[11px] text-slate-500 flex items-center gap-1">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
            Criptografia AES-256 ponta a ponta
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 rounded-lg transition-colors"
          >
            {isConnected ? 'Concluir' : 'Cancelar'}
          </button>
        </div>
      </div>
    </div>
  );
}
