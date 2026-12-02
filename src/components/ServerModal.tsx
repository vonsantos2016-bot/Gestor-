import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { CheckCircle2, Loader2, Plug, ShieldAlert, X } from 'lucide-react';
import { api } from '../lib/api';
import type { ServerItem } from '../types';

interface ServerModalProps {
  open: boolean;
  server: ServerItem | null;
  onClose: () => void;
  onSaved: () => void;
}

export function ServerModal({ open, server, onClose, onSaved }: ServerModalProps) {
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [clientsPath, setClientsPath] = useState('');
  const [configPath, setConfigPath] = useState('');
  const [sandbox, setSandbox] = useState(false);

  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSuccessMessage(null);

    if (server) {
      setName(server.name);
      setUrl(server.url);
      setClientsPath(server.clientsPath || '');
      setConfigPath(server.configPath || '');
      setUsername(server.credentials.username || '');
      setPassword(server.credentials.hasPassword ? '••••••••' : '');
      setSandbox(server.sandbox);
    } else {
      setName('');
      setUrl('');
      setClientsPath('');
      setConfigPath('');
      setUsername('');
      setPassword('');
      setSandbox(false);
    }
  }, [open, server]);

  if (!open) return null;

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
    setSuccessMessage(null);

    const cleanUrl = url.trim();
    const cleanUser = username.trim();
    const normalizedClientsPath = normalizeRoutePathInput(clientsPath);
    const normalizedConfigPath = normalizeRoutePathInput(configPath);
    setClientsPath(normalizedClientsPath);
    setConfigPath(normalizedConfigPath);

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
        // Atualiza servidor existente
        const updatePayload: Parameters<typeof api.updateServer>[1] = {
          name: serverName,
          url: cleanUrl,
          clientsPath: normalizedClientsPath,
          configPath: normalizedConfigPath,
          sandbox,
          credentials: {
            username: cleanUser,
          },
        };
        if (password && password !== '••••••••' && updatePayload.credentials) {
          updatePayload.credentials.password = password;
        }
        const updated = await api.updateServer(server.id, updatePayload);
        targetServerId = updated.item.id;
      } else {
        // Cadastra novo servidor
        const created = await api.createServer({
          name: serverName,
          type: 'CUSTOM',
          url: cleanUrl,
          clientsPath: normalizedClientsPath,
          configPath: normalizedConfigPath,
          integrationMode: 'REST_API',
          sandbox,
          creditsTotal: 500,
          creditsRemaining: 500,
          credentials: {
            username: cleanUser,
            password,
            apiKey: '',
            proxy: '',
          },
        });
        targetServerId = created.item.id;
      }

      // Testa a conexão imediatamente
      const testRes = await api.testServerConnection(targetServerId);
      if (testRes.ok) {
        setSuccessMessage('Conexão realizada com sucesso!');
        setTimeout(() => {
          onSaved();
          onClose();
        }, 800);
      } else {
        setError(testRes.server?.status === 'OFFLINE' ? 'Usuário ou senha incorretos.' : 'Painel fora do ar no momento.');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Falha ao conectar no painel.';
      if (msg.includes('Cloudflare')) {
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
        className="w-full max-w-md max-h-[92vh] overflow-y-auto bg-white border border-slate-200 rounded-xl shadow-xl"
      >
        {/* Cabeçalho */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
          <div>
            <h2 className="font-display text-base font-bold text-slate-900">
              {server ? 'Editar Conexão' : 'Conectar Painel'}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Conexão automática informando apenas URL, Usuário e Senha.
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

        {/* Formulário com apenas os 3 campos principais */}
        <form onSubmit={handleConnect} className="p-6 space-y-4">
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              URL do Painel
            </label>
            <input
              type="url"
              required
              autoFocus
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
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Usuário
            </label>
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
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Senha
            </label>
            <input
              type="password"
              required={!server}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={server?.credentials.hasPassword ? '••••••••' : 'Sua senha do painel'}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 transition-colors"
            />
          </div>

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
              <span>{error}</span>
            </div>
          )}

          {/* Feedback de sucesso */}
          {successMessage && (
            <div className="flex items-center gap-2 p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 font-medium">
              <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
              <span>{successMessage}</span>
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
              className="inline-flex items-center gap-2 px-5 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors disabled:opacity-50 shadow-sm"
            >
              {connecting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  Conectando...
                </>
              ) : (
                <>
                  <Plug className="w-3.5 h-3.5" />
                  Conectar
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
