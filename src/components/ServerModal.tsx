import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  Cpu,
  ExternalLink,
  Loader2,
  Plug,
  Server,
  Shield,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import type { ServerConnectionMode, ServerConnectionStage, ServerItem } from '../types';
import { BridgeLoginModal } from './BridgeLoginModal';

interface ServerModalProps {
  open: boolean;
  server: ServerItem | null;
  initialConnectionMode?: ServerConnectionMode;
  onClose: () => void;
  onSaved: () => void;
}

export function ServerModal({
  open,
  server,
  initialConnectionMode = 'STANDARD',
  onClose,
  onSaved,
}: ServerModalProps) {
  const [connectionMode, setConnectionMode] = useState<ServerConnectionMode>('STANDARD');
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [clientsPath, setClientsPath] = useState('');
  const [configPath, setConfigPath] = useState('');
  const [antiBlockOpen, setAntiBlockOpen] = useState(false);
  const [antiBlockEndpoint, setAntiBlockEndpoint] = useState('');
  const [manualSessionCookie, setManualSessionCookie] = useState('');
  const [sandbox, setSandbox] = useState(false);

  const [connecting, setConnecting] = useState(false);
  const [globalAntiBlockActive, setGlobalAntiBlockActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorStageLabel, setErrorStageLabel] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [successStage, setSuccessStage] = useState<ServerConnectionStage | null>(null);
  const [bridgeTargetServer, setBridgeTargetServer] = useState<ServerItem | null>(null);
  const [savingDraftForBridge, setSavingDraftForBridge] = useState(false);

  const handleOpenBridge = async () => {
    setError(null);
    if (server) {
      setBridgeTargetServer(server);
      return;
    }
    const cleanUrl = url.trim();
    if (!cleanUrl) {
      setError('Informe a URL do painel para abrir a Janela de Login Direto.');
      return;
    }
    if (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://')) {
      setError('A URL deve começar com https:// ou http://');
      return;
    }
    setSavingDraftForBridge(true);
    try {
      const serverName = name.trim() || extractDomainName(cleanUrl);
      const created = await api.createServer({
        name: serverName,
        type: 'CUSTOM',
        url: cleanUrl,
        clientsPath: normalizeRoutePathInput(clientsPath),
        configPath: normalizeRoutePathInput(configPath),
        integrationMode: 'WEB_SESSION',
        connectionMode: 'ADVANCED_AI',
        sandbox,
        creditsTotal: 500,
        creditsRemaining: 500,
        credentials: {
          username: username.trim() || 'operador',
          password: password.trim() || 'temporario',
          apiKey: '',
          proxy: '',
          ...(antiBlockEndpoint.trim() ? { antiBlockEndpoint: antiBlockEndpoint.trim() } : {}),
          ...(manualSessionCookie.trim() ? { manualSessionCookie: manualSessionCookie.trim() } : {}),
        },
      });
      setBridgeTargetServer(created.item);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha ao preparar servidor para o login direto.');
    } finally {
      setSavingDraftForBridge(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setError(null);
    setErrorStageLabel(null);
    setSuccessMessage(null);
    setSuccessStage(null);

    let active = true;
    api
      .getSupportInfo()
      .then((info) => {
        if (active) setGlobalAntiBlockActive(Boolean(info.globalAntiBlockActive));
      })
      .catch(() => {
        if (active) setGlobalAntiBlockActive(false);
      });

    if (server) {
      setConnectionMode(server.connectionMode === 'ADVANCED_AI' ? 'ADVANCED_AI' : 'STANDARD');
      setName(server.name);
      setUrl(server.url);
      setClientsPath(server.clientsPath || '');
      setConfigPath(server.configPath || '');
      setUsername(server.credentials.username || '');
      setPassword(server.credentials.hasPassword ? '••••••••' : '');
      const hasAntiBlockEndpoint = Boolean(
        server.credentials.hasProxy || server.credentials.hasRemoteBrowserWs,
      );
      const hasManualCookie = Boolean(server.credentials.hasManualSessionCookie);
      setAntiBlockEndpoint(hasAntiBlockEndpoint ? '••••••••' : '');
      setManualSessionCookie(hasManualCookie ? '••••••••' : '');
      const hadCfError = /cloudflare|403/i.test(server.lastStageSummary || '');
      setAntiBlockOpen(hasAntiBlockEndpoint || hasManualCookie || hadCfError);
      setSandbox(server.sandbox);
    } else {
      setConnectionMode(initialConnectionMode);
      setName('');
      setUrl('');
      setClientsPath('');
      setConfigPath('');
      setUsername('');
      setPassword('');
      setAntiBlockEndpoint('');
      setManualSessionCookie('');
      setAntiBlockOpen(false);
      setSandbox(false);
    }

    return () => {
      active = false;
    };
  }, [open, server, initialConnectionMode]);

  if (!open) return null;

  const isAdvanced = connectionMode === 'ADVANCED_AI';

  // Deriva o nome do servidor automaticamente da URL se o usuário não preencher
  const extractDomainName = (rawUrl: string): string => {
    try {
      const parsed = new URL(rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`);
      return parsed.hostname.replace(/^www\./, '') || 'Painel Externo';
    } catch {
      return 'Painel Externo';
    }
  };

  const normalizeRoutePathInput = (raw: string): string => {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    return `/${trimmed.replace(/^\/+/, '')}`;
  };

  const handleConnect = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setErrorStageLabel(null);
    setSuccessMessage(null);
    setSuccessStage(null);

    const cleanUrl = url.trim();
    const cleanUser = username.trim();
    const normalizedClientsPath = isAdvanced ? '' : normalizeRoutePathInput(clientsPath);
    const normalizedConfigPath = isAdvanced ? '' : normalizeRoutePathInput(configPath);
    if (!isAdvanced) {
      setClientsPath(normalizedClientsPath);
      setConfigPath(normalizedConfigPath);
    }

    if (isAdvanced && !name.trim()) {
      setError('Informe o nome do servidor.');
      return;
    }
    if (!cleanUrl) {
      setError('Informe a URL do painel.');
      return;
    }
    if (!cleanUser) {
      setError('Informe o usuário do painel.');
      return;
    }
    if (!server && !password) {
      setError('Informe a senha do painel.');
      return;
    }

    setConnecting(true);

    try {
      const serverName = name.trim() || extractDomainName(cleanUrl);
      let targetServerId = server?.id;

      if (server) {
        const updatePayload: Parameters<typeof api.updateServer>[1] = {
          name: serverName,
          url: cleanUrl,
          connectionMode,
          clientsPath: normalizedClientsPath,
          configPath: normalizedConfigPath,
          sandbox,
          autoConnect: isAdvanced && !sandbox,
          credentials: {
            username: cleanUser,
          },
        };
        if (password && password !== '••••••••' && updatePayload.credentials) {
          updatePayload.credentials.password = password;
        }
        if (isAdvanced && updatePayload.credentials) {
          if (antiBlockEndpoint !== '••••••••') {
            updatePayload.credentials.antiBlockEndpoint = antiBlockEndpoint.trim();
          }
          if (manualSessionCookie !== '••••••••') {
            updatePayload.credentials.manualSessionCookie = manualSessionCookie.trim();
          }
        }
        const updated = await api.updateServer(server.id, updatePayload);
        targetServerId = updated.item.id;
      } else {
        const created = await api.createServer({
          name: serverName,
          type: 'CUSTOM',
          url: cleanUrl,
          clientsPath: normalizedClientsPath,
          configPath: normalizedConfigPath,
          integrationMode: isAdvanced ? 'WEB_SESSION' : 'REST_API',
          connectionMode,
          sandbox,
          creditsTotal: 500,
          creditsRemaining: 500,
          credentials: {
            username: cleanUser,
            password,
            apiKey: '',
            proxy: '',
            ...(isAdvanced && antiBlockEndpoint.trim()
              ? { antiBlockEndpoint: antiBlockEndpoint.trim() }
              : {}),
            ...(isAdvanced && manualSessionCookie.trim()
              ? { manualSessionCookie: manualSessionCookie.trim() }
              : {}),
          },
        });
        targetServerId = created.item.id;
      }

      // Modo Avançado (produção): fecha imediatamente e acompanha via badge + polling no card
      if (isAdvanced && !sandbox) {
        onSaved();
        onClose();
        return;
      }

      const testRes = await api.testServerConnection(targetServerId);
      if (testRes.ok) {
        if (isAdvanced) {
          setSuccessStage(testRes.stage || 'SANDBOX');
          setSuccessMessage(testRes.stageLabel || 'Conectado via Modo Simulação (Preview)!');
        } else {
          setSuccessMessage('Conexão realizada com sucesso!');
        }
        setTimeout(() => {
          onSaved();
          onClose();
        }, isAdvanced ? 900 : 800);
      } else {
        setError(
          testRes.error ||
            (testRes.server?.status === 'OFFLINE' || testRes.server?.status === 'ERROR'
              ? 'Usuário ou senha incorretos.'
              : 'Painel fora do ar no momento.'),
        );
      }
    } catch (err) {
      const errMeta = err as Error & {
        stage?: ServerConnectionStage;
        stageLabel?: string;
      };
      const msg = err instanceof Error ? err.message : 'Falha ao conectar no painel.';
      if (isAdvanced) {
        setErrorStageLabel(errMeta.stageLabel || null);
        setError(msg);
      } else if (msg.includes('Cloudflare')) {
        setError(msg);
      } else if (msg.includes('AUTH_FAILED') || msg.includes('401') || msg.includes('403')) {
        setError('Usuário ou senha incorretos.');
      } else if (msg.includes('ETIMEDOUT') || msg.includes('ECONNREFUSED') || msg.includes('ENOTFOUND')) {
        setError('Painel fora do ar no momento.');
      } else if (msg.includes('SSRF') || msg.includes('inválida')) {
        setError('Endereço do painel inválido ou inacessível.');
      } else {
        setError(msg);
      }
    } finally {
      setConnecting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50">
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-lg max-h-[92vh] overflow-y-auto bg-white border border-slate-200 rounded-xl shadow-xl"
      >
        {/* Cabeçalho */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
          <div>
            <h2 className="font-display text-base font-bold text-slate-900">
              {server ? 'Editar Conexão' : 'Conectar Painel'}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Escolha o modo de conexão e informe as credenciais do painel externo.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg transition-colors"
            aria-label="Fechar"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleConnect} className="p-6 space-y-4">
          {/* Cards de Seleção de Modo */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => {
                setConnectionMode('STANDARD');
                setError(null);
                setErrorStageLabel(null);
              }}
              className={`text-left p-3.5 rounded-xl border transition-all ${
                connectionMode === 'STANDARD'
                  ? 'border-blue-600 bg-blue-50/70 ring-1 ring-blue-600'
                  : 'border-slate-200 bg-white hover:border-slate-300'
              }`}
            >
              <div className="flex items-center gap-2">
                <Server
                  className={`w-4 h-4 shrink-0 ${
                    connectionMode === 'STANDARD' ? 'text-blue-700' : 'text-slate-500'
                  }`}
                />
                <span className="text-xs font-bold text-slate-900">Modo Padrão</span>
              </div>
              <p className="mt-1.5 text-[11px] text-slate-600 leading-relaxed">
                Conexão tradicional com rotas opcionais de API/clientes.
              </p>
            </button>

            <button
              type="button"
              onClick={() => {
                setConnectionMode('ADVANCED_AI');
                setError(null);
                setErrorStageLabel(null);
              }}
              className={`text-left p-3.5 rounded-xl border transition-all ${
                connectionMode === 'ADVANCED_AI'
                  ? 'border-indigo-600 bg-indigo-50/80 ring-1 ring-indigo-600 shadow-sm'
                  : 'border-indigo-200 bg-gradient-to-br from-indigo-50/40 to-white hover:border-indigo-300'
              }`}
            >
              <div className="flex items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5">
                  <Sparkles
                    className={`w-4 h-4 shrink-0 ${
                      connectionMode === 'ADVANCED_AI' ? 'text-indigo-700' : 'text-indigo-500'
                    }`}
                  />
                  <span className="text-xs font-bold text-slate-900">Modo Avançado</span>
                </div>
                <span className="px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide rounded bg-indigo-600 text-white">
                  Zero-Config
                </span>
              </div>
              <p className="mt-1.5 text-[11px] text-slate-600 leading-relaxed">
                Auto-IA &amp; Anti-Bloqueio em cascata (HTTP Stealth + Gemini 3.1 + Cache).
              </p>
            </button>
          </div>

          {isAdvanced && (
            <>
              <div className="p-3 rounded-lg bg-indigo-50/70 border border-indigo-200 text-[11px] text-indigo-900 space-y-2">
                <div className="flex items-start gap-2">
                  <Cpu className="w-4 h-4 shrink-0 text-indigo-700 mt-0.5" />
                  <span>
                    Informe apenas Nome, URL HTTPS, Usuário e Senha. O motor executa Estágio 1 (HTTP
                    Stealth), Estágio 2 (Navegador + Gemini 3.1 com trava de RAM) e Estágio 3
                    (Receita em Cache criptografada).
                  </span>
                </div>
                {globalAntiBlockActive && (
                  <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-semibold">
                    <Shield className="w-3 h-3 shrink-0" />
                    Infraestrutura Anti-Cloudflare Ativa Globalmente
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Nome do Servidor
                </label>
                <input
                  type="text"
                  required
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Ex: Painel Principal Alpha"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-indigo-600 transition-colors"
                />
              </div>

              <div className="p-3.5 rounded-xl border border-indigo-200 bg-gradient-to-br from-indigo-50/70 via-white to-indigo-50/30 space-y-2">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-indigo-950">
                      <Sparkles className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                      <span>Janela de Login Conectada (Ponte 1-Clique)</span>
                    </div>
                    <p className="text-[11px] text-slate-600 leading-relaxed">
                      Faça login no painel externo pelo seu próprio navegador (contornando 100% qualquer Cloudflare) e sincronize instantaneamente.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleOpenBridge}
                    disabled={savingDraftForBridge || !url.trim()}
                    className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg shadow-sm transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                  >
                    {savingDraftForBridge ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <ExternalLink className="w-3.5 h-3.5" />
                    )}
                    Abrir Painel para Login Direto
                  </button>
                </div>
              </div>
            </>
          )}

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              URL do Painel {isAdvanced ? '(HTTPS)' : ''}
            </label>
            <input
              type="url"
              required
              autoFocus={!isAdvanced}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://painel.exemplo.com"
              className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 transition-colors"
            />
            <p className="mt-1 text-[11px] text-slate-500">
              Endereço de acesso web do painel externo (com https://).
            </p>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Usuário</label>
            <input
              type="text"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="admin ou revenda"
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 transition-colors"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Senha</label>
            <input
              type="password"
              required={!server}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={server?.credentials.hasPassword ? '••••••••' : 'Sua senha do painel'}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 transition-colors"
            />
          </div>

          {/* Acordeão discreto Anti-Cloudflare / WAF exibido no Modo Avançado */}
          {isAdvanced && (
            <div className="border border-slate-200 rounded-lg bg-slate-50/70 overflow-hidden">
              <button
                type="button"
                onClick={() => setAntiBlockOpen((prev) => !prev)}
                className="w-full px-3 py-2.5 flex items-center justify-between gap-2 text-left text-xs font-semibold text-slate-700 hover:bg-slate-100/70 transition-colors"
              >
                <span className="inline-flex items-center gap-1.5">
                  <Shield className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                  <span>Contorno Manual (Proxy/cURL específico deste servidor)</span>
                  {(server?.credentials.hasProxy ||
                    server?.credentials.hasRemoteBrowserWs ||
                    server?.credentials.hasManualSessionCookie) && (
                    <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-emerald-100 text-emerald-800">
                      Configurado
                    </span>
                  )}
                </span>
                <ChevronDown
                  className={`w-4 h-4 text-slate-500 transition-transform ${
                    antiBlockOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>

              {antiBlockOpen && (
                <div className="px-3 pb-3 pt-1 space-y-3 border-t border-slate-200 bg-white">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Proxy HTTP/SOCKS ou WebSocket Browser (wss://...)
                    </label>
                    <input
                      type="text"
                      value={antiBlockEndpoint}
                      onChange={(e) => setAntiBlockEndpoint(e.target.value)}
                      placeholder="wss://chrome.browserless.io?token=... ou socks5://user:pass@ip:1080"
                      className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-indigo-600 transition-colors"
                    />
                    <p className="mt-1 text-[11px] text-slate-500">
                      Contorna bloqueios Cloudflare/403 sem exigir Chromium local no container.
                    </p>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Cookie de Sessão / cURL Autenticado (caso o painel exija CAPTCHA/Cloudflare)
                    </label>
                    <textarea
                      rows={3}
                      value={manualSessionCookie}
                      onChange={(e) => setManualSessionCookie(e.target.value)}
                      placeholder="Cole o cabeçalho Cookie (cf_clearance=...; session=...) ou comando cURL do DevTools"
                      className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-indigo-600 transition-colors resize-y"
                    />
                    <p className="mt-1 text-[11px] text-slate-500">
                      Armazenado criptografado em AES-256-GCM; usado automaticamente caso o WAF exija CAPTCHA.
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Campos extras exibidos APENAS no Modo Padrão */}
          {!isAdvanced && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Rota de Clientes (opcional)
                </label>
                <input
                  type="text"
                  value={clientsPath}
                  onChange={(e) => setClientsPath(e.target.value)}
                  onBlur={() => setClientsPath((prev) => normalizeRoutePathInput(prev))}
                  placeholder="Padrão: /iptv/clients"
                  className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 transition-colors"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Rota de Planos/Config (opcional)
                </label>
                <input
                  type="text"
                  value={configPath}
                  onChange={(e) => setConfigPath(e.target.value)}
                  onBlur={() => setConfigPath((prev) => normalizeRoutePathInput(prev))}
                  placeholder="Padrão: /store/config"
                  className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 transition-colors"
                />
              </div>
            </div>
          )}

          <div className="pt-1">
            <label className="flex items-center gap-2 cursor-pointer text-xs text-slate-600">
              <input
                type="checkbox"
                checked={sandbox}
                onChange={(e) => setSandbox(e.target.checked)}
                className="w-3.5 h-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              <span>Ativar Modo Simulação (Preview)</span>
            </label>
          </div>

          {/* Feedback de erro */}
          {error && (
            <div className="flex items-start gap-2 p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-800">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="space-y-1">
                {errorStageLabel && (
                  <p className="font-semibold text-red-900">{errorStageLabel}</p>
                )}
                <p>{error}</p>
              </div>
            </div>
          )}

          {/* Feedback de sucesso */}
          {successMessage && (
            <div className="flex items-center gap-2 p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 font-medium">
              <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
              <div>
                <p>{successMessage}</p>
                {successStage && (
                  <p className="text-[11px] text-emerald-700 font-normal mt-0.5">
                    Sessão criptografada e salva com segurança ({successStage}).
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Ações */}
          <div className="flex items-center justify-end gap-2.5 pt-4 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              disabled={connecting}
              className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors disabled:opacity-50"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={connecting}
              className={`inline-flex items-center gap-2 px-5 py-2 text-xs font-semibold text-white rounded-lg transition-colors disabled:opacity-50 shadow-sm ${
                isAdvanced ? 'bg-indigo-600 hover:bg-indigo-700' : 'bg-blue-700 hover:bg-blue-800'
              }`}
            >
              {connecting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  {isAdvanced ? 'Executando Cascata IA...' : 'Conectando...'}
                </>
              ) : (
                <>
                  {isAdvanced ? <Sparkles className="w-3.5 h-3.5" /> : <Plug className="w-3.5 h-3.5" />}
                  {isAdvanced ? 'Conectar Modo Avançado' : 'Conectar'}
                </>
              )}
            </button>
          </div>
        </form>
      </div>

      {bridgeTargetServer && (
        <BridgeLoginModal
          open={Boolean(bridgeTargetServer)}
          server={bridgeTargetServer}
          onClose={() => setBridgeTargetServer(null)}
          onConnected={() => {
            setSuccessStage('STAGE_2_BROWSER_AI');
            setSuccessMessage('Sessão conectada e sincronizada com sucesso!');
            setBridgeTargetServer(null);
            setTimeout(() => {
              onSaved();
              onClose();
            }, 1000);
          }}
        />
      )}
    </div>
  );
}
