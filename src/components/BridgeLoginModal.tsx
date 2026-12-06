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
  ClipboardPaste,
  Smartphone,
  Monitor,
} from 'lucide-react';
import { api } from '../lib/api';
import type { ServerItem } from '../types';

interface BridgeLoginModalProps {
  open: boolean;
  server: ServerItem;
  onClose: () => void;
  onConnected?: (updatedServer: ServerItem) => void;
}

function isBookmarkletScriptText(value: string): boolean {
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  return (
    lower.startsWith('javascript:') ||
    lower.startsWith('(function(') ||
    trimmed.includes("payload='PAINELSYNC_BRIDGE::'") ||
    trimmed.includes('JSON.stringify({bridgeToken:')
  );
}

const BOOKMARKLET_SCRIPT_PASTE_ERROR =
  'Sua área de transferência ainda contém o Script de Favorito (Passo 2), e não a sessão capturada. Execute esse script dentro da aba logada do painel externo até aparecer o alerta "Sessão capturada! Volte agora para o PainelSync." e só então clique aqui.';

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
  const [deviceGuide, setDeviceGuide] = useState<'mobile' | 'desktop'>('mobile');
  const [pastedPayload, setPastedPayload] = useState('');
  const [showManualField, setShowManualField] = useState(false);
  const [submittingPaste, setSubmittingPaste] = useState(false);
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [connectedServer, setConnectedServer] = useState<ServerItem | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const countdownIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pasteInputRef = useRef<HTMLTextAreaElement | null>(null);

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
    setPasteError(null);
    setPastedPayload('');
    setShowManualField(false);
    setSubmittingPaste(false);
    setIsConnected(false);
    setConnectedServer(null);
    setCopiedBookmarklet(false);
    setCopiedConsole(false);
    const isLikelyMobile =
      typeof navigator !== 'undefined' && /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent);
    setDeviceGuide(isLikelyMobile ? 'mobile' : 'desktop');

    let active = true;

    api
      .createBridgeToken(server.id)
      .then((res) => {
        if (!active) return;
        setBridgeToken(res.bridgeToken);
        setBookmarklet(res.bookmarkletScript);
        setExpiresIn(res.expiresInSeconds || 900);
        setLoading(false);

        openPopupWindow(server.url);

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
        }, 2500);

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
      try {
        const ta = document.createElement('textarea');
        ta.value = bookmarklet;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        setCopiedBookmarklet(true);
        setTimeout(() => setCopiedBookmarklet(false), 2500);
      } catch {
        // ignore
      }
    }
  };

  const handleCopyConsoleScript = async () => {
    if (!bookmarklet) return;
    const rawCode = bookmarklet.replace(/^javascript:/i, '');
    try {
      await navigator.clipboard.writeText(rawCode);
      setCopiedConsole(true);
      setTimeout(() => setCopiedConsole(false), 2500);
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = rawCode;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        setCopiedConsole(true);
        setTimeout(() => setCopiedConsole(false), 2500);
      } catch {
        // ignore
      }
    }
  };

  const submitCapturedPayload = async (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed) {
      setPasteError('Nenhum texto encontrado. Execute o favorito no painel externo primeiro e depois cole aqui.');
      setShowManualField(true);
      setTimeout(() => pasteInputRef.current?.focus(), 50);
      return;
    }

    if (isBookmarkletScriptText(trimmed)) {
      setPastedPayload('');
      setPasteError(BOOKMARKLET_SCRIPT_PASTE_ERROR);
      return;
    }

    setSubmittingPaste(true);
    setPasteError(null);
    try {
      const res = await api.connectBridgeSession({
        serverId: server.id,
        bridgeToken,
        payload: trimmed,
      });

      if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
      if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);

      const updated = res.server || {
        ...server,
        status: 'CONNECTED' as const,
        lastConnectionStage: 'STAGE_2_BROWSER_AI' as const,
        lastStageSummary: res.message || 'Conectado via Ponte Anti-CSP (Cookies/Token AES-256)',
      };
      setIsConnected(true);
      setConnectedServer(updated);
      onConnected?.(updated);
    } catch (err) {
      setShowManualField(true);
      setPasteError(
        err instanceof Error
          ? err.message
          : 'Não foi possível validar a sessão colada. Verifique se o código começa com PAINELSYNC_BRIDGE::.',
      );
    } finally {
      setSubmittingPaste(false);
    }
  };

  const handlePasteAndConnectClick = async () => {
    setPasteError(null);

    const manualText = pastedPayload.trim();
    if (manualText && !isBookmarkletScriptText(manualText)) {
      await submitCapturedPayload(manualText);
      return;
    }

    if (manualText && isBookmarkletScriptText(manualText)) {
      setPastedPayload('');
    }

    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
        const clipText = (await navigator.clipboard.readText()).trim();
        if (clipText) {
          if (isBookmarkletScriptText(clipText)) {
            setPasteError(BOOKMARKLET_SCRIPT_PASTE_ERROR);
            return;
          }
          setPastedPayload(clipText);
          await submitCapturedPayload(clipText);
          return;
        }
      }
      setShowManualField(true);
      setPasteError(
        'Área de transferência vazia ou sem sessão PAINELSYNC_BRIDGE::. Execute o favorito no painel externo e cole no campo abaixo.',
      );
      setTimeout(() => pasteInputRef.current?.focus(), 50);
    } catch {
      setShowManualField(true);
      setPasteError(
        'O navegador solicitou permissão manual para ler a área de transferência. Cole o código PAINELSYNC_BRIDGE::... (Ctrl+V / Colar) no campo abaixo e clique novamente no botão.',
      );
      setTimeout(() => pasteInputRef.current?.focus(), 50);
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
                Conectar Painel — Assistente Direto
                <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-400/30">
                  Imune a CSP &amp; Cloudflare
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
        <div className="p-6 overflow-y-auto space-y-4 flex-1">
          {loading ? (
            <div className="py-12 flex flex-col items-center justify-center gap-3 text-center">
              <Loader2 className="w-8 h-8 animate-spin text-indigo-600" />
              <p className="text-xs font-semibold text-slate-700">
                Gerando ponte segura temporária...
              </p>
              <p className="text-[11px] text-slate-500">
                Preparando captura de sessão imune a bloqueios CSP.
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
                  Os cookies e tokens de sessão foram validados, criptografados com AES-256 e salvos no PainelSync.
                </p>
              </div>

              <div className="w-full max-w-md p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-left space-y-1.5 text-xs">
                <div className="flex items-center justify-between text-emerald-950 font-semibold">
                  <span className="flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-emerald-700" />
                    Status da Conexão
                  </span>
                  <span className="px-2 py-0.5 rounded-full bg-emerald-200/80 text-emerald-900 text-[10px] font-bold uppercase tracking-wider">
                    CONNECTED
                  </span>
                </div>
                <p className="text-[11px] text-emerald-800">
                  {connectedServer?.lastStageSummary || 'Conectado via Ponte Anti-CSP (Cookies/Token AES-256)'}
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
            <div className="space-y-4">
              {/* Banner informativo + Timer */}
              <div className="p-3 rounded-xl bg-indigo-50 border border-indigo-200 flex items-center justify-between gap-3 text-xs text-indigo-950">
                <span className="font-medium text-[11px]">
                  Captura local via área de transferência (sem bloqueio de CSP do painel externo)
                </span>
                <div className="inline-flex items-center gap-1 text-[11px] font-mono text-indigo-700 bg-indigo-100/70 px-2 py-0.5 rounded-md shrink-0">
                  <Clock className="w-3 h-3" />
                  {timeFormatted}
                </div>
              </div>

              {/* Passo 1 */}
              <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70 space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-slate-900 text-white text-[11px] font-bold flex items-center justify-center shrink-0">
                      1
                    </span>
                    <h4 className="text-xs font-bold text-slate-900">
                      Abrir e Logar no Painel Externo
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
                  Entre com usuário e senha na janela do painel externo até visualizar a dashboard logada.
                </p>
                {!windowOpened && (
                  <div className="text-[11px] text-amber-800 bg-amber-50 p-2 rounded-lg border border-amber-200 flex items-start gap-1.5">
                    <HelpCircle className="w-3.5 h-3.5 text-amber-700 shrink-0 mt-0.5" />
                    <span>
                      Popup bloqueado?{' '}
                      <a
                        href={server.url}
                        target="_blank"
                        rel="noreferrer"
                        className="font-bold underline text-amber-900"
                      >
                        Clique aqui para abrir em nova aba
                      </a>
                      .
                    </span>
                  </div>
                )}
              </div>

              {/* Passo 2 */}
              <div className="p-3.5 rounded-xl border border-indigo-200 bg-indigo-50/40 space-y-2.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-indigo-600 text-white text-[11px] font-bold flex items-center justify-center shrink-0">
                      2
                    </span>
                    <h4 className="text-xs font-bold text-slate-900">
                      Executar Script no Painel Externo
                    </h4>
                  </div>
                  <span className="text-[10px] font-bold uppercase tracking-wide text-indigo-700 bg-indigo-100 px-2 py-0.5 rounded">
                    Anti-CSP
                  </span>
                </div>

                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <button
                    type="button"
                    onClick={handleCopyBookmarklet}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg shadow-sm transition-colors"
                    title="Copiar código javascript:... para salvar nos favoritos"
                  >
                    {copiedBookmarklet ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-300" />
                        <span>Script de Favorito Copiado!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>Copiar Script de Favorito</span>
                      </>
                    )}
                  </button>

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

                {/* Instruções claras Celular vs PC */}
                <div className="rounded-lg bg-white border border-indigo-100 p-2.5 space-y-2">
                  <div className="flex items-center gap-1.5 border-b border-slate-100 pb-1.5">
                    <button
                      type="button"
                      onClick={() => setDeviceGuide('mobile')}
                      className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-semibold transition-colors ${
                        deviceGuide === 'mobile'
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      <Smartphone className="w-3 h-3" />
                      No Celular
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeviceGuide('desktop')}
                      className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-semibold transition-colors ${
                        deviceGuide === 'desktop'
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      <Monitor className="w-3 h-3" />
                      No Computador
                    </button>
                  </div>

                  {deviceGuide === 'mobile' ? (
                    <ol className="text-[11px] text-slate-600 space-y-1 list-decimal list-inside leading-relaxed">
                      <li>
                        Clique em <strong>Copiar Script de Favorito</strong> acima.
                      </li>
                      <li>
                        Na aba do painel externo logado, salve a página nos <strong>Favoritos (★)</strong>, toque em <strong>Editar</strong>, cole o script no campo <strong>URL</strong> e salve com o nome <strong>PainelSync</strong>.
                      </li>
                      <li>
                        Ainda no painel externo, toque na barra de endereços, digite <strong>PainelSync</strong> e toque no favorito salvo (★) até ver o alerta <strong>&ldquo;Sessão capturada!&rdquo;</strong>.
                      </li>
                    </ol>
                  ) : (
                    <div className="space-y-2">
                      <p className="text-[11px] text-slate-600 leading-relaxed">
                        Arraste o botão abaixo para a barra de favoritos e clique nele na aba do painel logado (ou cole o código no Console <strong>F12</strong>) até ver o alerta <strong>&ldquo;Sessão capturada!&rdquo;</strong>.
                      </p>
                      <div className="flex items-center justify-between text-[11px] text-slate-500 pt-1 border-t border-slate-100">
                        <span className="flex items-center gap-1">
                          <Bookmark className="w-3.5 h-3.5 text-indigo-500" />
                          Arraste para a barra de favoritos:
                        </span>
                        <a
                          href={bookmarklet}
                          onClick={(e) => {
                            e.preventDefault();
                            void handleCopyBookmarklet();
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-indigo-700 bg-indigo-100 hover:bg-indigo-200 rounded-md cursor-grab active:cursor-grabbing border border-indigo-300 transition-colors"
                          title="Arraste para a barra de favoritos do navegador"
                        >
                          ⚡ PainelSync Capturar
                        </a>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Passo 3: Botão grande e visível Colar Sessão Capturada e Conectar */}
              <div className="p-4 rounded-xl border-2 border-emerald-300 bg-emerald-50/50 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-emerald-600 text-white text-[11px] font-bold flex items-center justify-center shrink-0">
                      3
                    </span>
                    <h4 className="text-xs font-bold text-slate-900">
                      Finalizar Conexão no PainelSync
                    </h4>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setShowManualField((prev) => !prev);
                      setTimeout(() => pasteInputRef.current?.focus(), 50);
                    }}
                    className="text-[11px] font-semibold text-emerald-800 hover:text-emerald-950 underline"
                  >
                    {showManualField ? 'Ocultar campo manual' : 'Colar manualmente'}
                  </button>
                </div>

                <p className="text-[11px] text-slate-600 leading-relaxed">
                  Só depois de ver o alerta <strong>&ldquo;Sessão capturada! Volte agora para o PainelSync.&rdquo;</strong> no painel externo, clique no botão abaixo:
                </p>

                <button
                  type="button"
                  disabled={submittingPaste}
                  onClick={() => void handlePasteAndConnectClick()}
                  className="w-full inline-flex items-center justify-center gap-2 py-3 px-4 text-sm font-bold text-white bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 rounded-xl shadow-md transition-all disabled:opacity-60 cursor-pointer"
                >
                  {submittingPaste ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Validando e Criptografando Sessão...</span>
                    </>
                  ) : (
                    <>
                      <ClipboardPaste className="w-4 h-4" />
                      <span>Colar Sessão Capturada e Conectar</span>
                    </>
                  )}
                </button>

                {(showManualField || pastedPayload.length > 0) && (
                  <div className="space-y-1.5 pt-1">
                    <div className="flex items-center justify-between">
                      <label
                        htmlFor="bridge-manual-paste"
                        className="block text-[11px] font-semibold text-slate-700"
                      >
                        Resultado da Captura (começa com PAINELSYNC_BRIDGE::{'{...}'})
                      </label>
                      {pastedPayload && (
                        <button
                          type="button"
                          onClick={() => {
                            setPastedPayload('');
                            setPasteError(null);
                          }}
                          className="text-[10px] font-semibold text-slate-500 hover:text-slate-800 underline"
                        >
                          Limpar
                        </button>
                      )}
                    </div>
                    <textarea
                      id="bridge-manual-paste"
                      ref={pasteInputRef}
                      rows={3}
                      value={pastedPayload}
                      onChange={(e) => {
                        setPastedPayload(e.target.value);
                        if (pasteError) setPasteError(null);
                      }}
                      placeholder={'Cole aqui o resultado capturado: PAINELSYNC_BRIDGE::{"originUrl":...}'}
                      className="w-full px-3 py-2 text-[11px] font-mono bg-white border border-emerald-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>
                )}

                {pasteError && (
                  <div className="flex items-start gap-2 p-2.5 rounded-lg bg-amber-50 border border-amber-300 text-[11px] text-amber-950">
                    <AlertCircle className="w-3.5 h-3.5 text-amber-700 shrink-0 mt-0.5" />
                    <span>{pasteError}</span>
                  </div>
                )}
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
