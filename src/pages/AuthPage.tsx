import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Lock, ShieldCheck } from 'lucide-react';
import { api, setSessionTokens } from '../lib/api';
import type { Tenant, User } from '../types';

type AuthTab = 'login' | 'register' | 'forgot' | 'bootstrap';

interface AuthPageProps {
  onAuthenticated: (user: User, tenant: Tenant) => void;
}

export function AuthPage({ onAuthenticated }: AuthPageProps) {
  const [tab, setTab] = useState<AuthTab>('login');
  const [needsBootstrap, setNeedsBootstrap] = useState(false);
  const [loadingBootstrap, setLoadingBootstrap] = useState(true);

  const [name, setName] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api
      .getBootstrapStatus()
      .then((res) => {
        if (!active) return;
        setNeedsBootstrap(res.needsBootstrap);
        if (res.needsBootstrap) {
          setTab('bootstrap');
        }
      })
      .catch(() => {
        // Ignore network glitch on initial probe
      })
      .finally(() => {
        if (active) setLoadingBootstrap(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfo(null);
    setSubmitting(true);

    try {
      if (tab === 'bootstrap') {
        const res = await api.bootstrapAdmin({
          name: name.trim(),
          email: email.trim(),
          password,
          companyName: companyName.trim() || 'PainelSync Operações',
        });
        setSessionTokens(res.accessToken, res.refreshToken);
        onAuthenticated(res.user, res.tenant);
        return;
      }

      if (tab === 'login') {
        const res = await api.login({ email: email.trim(), password });
        setSessionTokens(res.accessToken, res.refreshToken);
        onAuthenticated(res.user, res.tenant);
        return;
      }

      if (tab === 'register') {
        const res = await api.register({
          name: name.trim(),
          email: email.trim(),
          password,
          companyName: companyName.trim() || `${name.trim()} Workspace`,
        });
        setSessionTokens(res.accessToken, res.refreshToken);
        onAuthenticated(res.user, res.tenant);
        return;
      }

      if (tab === 'forgot') {
        const res = await api.forgotPassword(email.trim());
        setInfo(res.message);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao processar solicitação.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col justify-center py-12 px-4 sm:px-6 lg:px-8">
      <div className="sm:mx-auto sm:w-full sm:max-w-md">
        <div className="text-center">
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            PainelSync
          </h1>
          <p className="mt-2 text-sm text-slate-600">
            Gestão multi-tenant de servidores, clientes, cobranças Pix e WhatsApp.
          </p>
        </div>

        <div className="mt-8 bg-white border border-slate-200 rounded-xl p-6 sm:p-8">
          {!loadingBootstrap && (
            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg mb-6">
              {needsBootstrap && (
                <button
                  type="button"
                  onClick={() => {
                    setTab('bootstrap');
                    setError(null);
                    setInfo(null);
                  }}
                  className={`flex-1 py-1.5 px-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    tab === 'bootstrap'
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Super Admin
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setTab('login');
                  setError(null);
                  setInfo(null);
                }}
                className={`flex-1 py-1.5 px-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  tab === 'login'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Entrar
              </button>
              <button
                type="button"
                onClick={() => {
                  setTab('register');
                  setError(null);
                  setInfo(null);
                }}
                className={`flex-1 py-1.5 px-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  tab === 'register'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Criar Conta Trial
              </button>
            </div>
          )}

          {tab === 'bootstrap' && (
            <div className="mb-5 p-3.5 rounded-lg bg-blue-50 border border-blue-200 text-xs text-blue-900 space-y-1">
              <div className="flex items-center gap-1.5 font-semibold">
                <ShieldCheck className="w-4 h-4 text-blue-700 shrink-0" />
                Configuração Inicial da Plataforma
              </div>
              <p className="text-blue-800">
                Defina o acesso do Super Admin principal para inicializar o ambiente com tenants,
                servidores, clientes e logs de demonstração.
              </p>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            {(tab === 'register' || tab === 'bootstrap') && (
              <>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Seu Nome Completo
                  </label>
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Ex: Carlos Eduardo"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Nome do Workspace / Empresa
                  </label>
                  <input
                    type="text"
                    value={companyName}
                    onChange={(e) => setCompanyName(e.target.value)}
                    placeholder={tab === 'bootstrap' ? 'PainelSync Operações' : 'Sua Operação Digital'}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                  />
                </div>
              </>
            )}

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">E-mail</label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="nome@empresa.com.br"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>

            {tab !== 'forgot' && (
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-medium text-slate-700">Senha</label>
                  {tab === 'login' && (
                    <button
                      type="button"
                      onClick={() => {
                        setTab('forgot');
                        setError(null);
                        setInfo(null);
                      }}
                      className="text-xs text-blue-700 hover:underline"
                    >
                      Esqueci minha senha
                    </button>
                  )}
                </div>
                <input
                  type="password"
                  required
                  minLength={tab === 'login' ? 1 : 8}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={tab === 'login' ? 'Sua senha' : 'Mínimo 8 caracteres'}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                />
              </div>
            )}

            {error && (
              <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-3">
                {error}
              </p>
            )}

            {info && (
              <p className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg p-3">
                {info}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full flex items-center justify-center gap-2 py-2.5 px-4 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors disabled:opacity-50"
            >
              <Lock className="w-4 h-4" />
              {submitting
                ? 'Processando...'
                : tab === 'bootstrap'
                  ? 'Configurar Super Admin e Entrar'
                  : tab === 'login'
                    ? 'Entrar no Painel'
                    : tab === 'register'
                      ? 'Criar Tenant Trial (14 dias)'
                      : 'Solicitar Redefinição'}
            </button>

            {tab === 'forgot' && (
              <button
                type="button"
                onClick={() => {
                  setTab('login');
                  setError(null);
                  setInfo(null);
                }}
                className="w-full py-2 text-xs font-medium text-slate-600 hover:text-slate-900"
              >
                Voltar para o login
              </button>
            )}
          </form>
        </div>

        <p className="mt-6 text-center text-xs text-slate-500">
          Credenciais protegidas com AES-256-GCM · Isolamento estrito por tenant
        </p>
      </div>
    </div>
  );
}
