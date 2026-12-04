import { useState } from 'react';
import type { ReactNode } from 'react';
import {
  Activity,
  Award,
  Building2,
  ChevronDown,
  ChevronRight,
  CreditCard,
  Download,
  FileText,
  Info,
  Layers,
  LayoutDashboard,
  LogOut,
  Megaphone,
  Menu,
  MessageSquare,
  Package,
  Radio,
  Receipt,
  Server,
  ShieldCheck,
  ShoppingBag,
  Smartphone,
  Users,
  Wallet,
  Wrench,
  X,
} from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';
import type { AppRoute, Tenant, User } from '../types';

interface NavItem {
  route: AppRoute;
  label: string;
  icon: typeof LayoutDashboard;
  superAdminOnly?: boolean;
}

interface NavGroup {
  id: string;
  title: string;
  items: NavItem[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    id: 'gerenciamento',
    title: 'GERENCIAMENTO',
    items: [
      { route: '/servers', label: 'Servidores', icon: Server },
      { route: '/customers', label: 'Clientes', icon: Users },
      { route: '/plans', label: 'Planos', icon: Layers },
    ],
  },
  {
    id: 'financeiro',
    title: 'FINANCEIRO',
    items: [
      { route: '/financial', label: 'Financeiro', icon: Wallet },
      { route: '/financial-extra', label: 'Financeiro Extra', icon: Receipt },
      { route: '/quotes', label: 'Orçamentos', icon: FileText },
    ],
  },
  {
    id: 'loja',
    title: 'LOJA',
    items: [
      { route: '/store-items', label: 'Itens da Loja', icon: Package },
      { route: '/store-sales', label: 'Vendas da Loja', icon: ShoppingBag },
    ],
  },
  {
    id: 'comunicacao',
    title: 'COMUNICAÇÃO',
    items: [
      { route: '/whatsappsettings', label: 'Conectar WhatsApp', icon: MessageSquare },
      { route: '/messages', label: 'Mensagens & Canais', icon: Radio },
      { route: '/campaigns', label: 'Campanhas & Disparos', icon: Megaphone },
    ],
  },
  {
    id: 'utilidades',
    title: 'UTILIDADES',
    items: [{ route: '/tools', label: 'Ferramentas', icon: Wrench }],
  },
  {
    id: 'gateways',
    title: 'GATEWAYS DE PAGAMENTO',
    items: [{ route: '/gateways', label: 'Gateways PIX', icon: CreditCard }],
  },
  {
    id: 'sistema',
    title: 'SISTEMA',
    items: [
      { route: '/company', label: 'Minha Empresa', icon: Building2 },
      { route: '/my-plan', label: 'Meu Plano', icon: Award },
      { route: '/logs', label: 'Logs de Auditoria', icon: Activity },
      { route: '/about', label: 'Sobre o Sistema', icon: Info },
      { route: '/adminpanel', label: 'Admin Panel', icon: ShieldCheck, superAdminOnly: true },
    ],
  },
];

const ROUTE_TITLES: Record<AppRoute, string> = {
  '/dashboard': 'Dashboard',
  '/servers': 'Servidores',
  '/customers': 'Clientes',
  '/plans': 'Planos',
  '/financial': 'Financeiro',
  '/financial-extra': 'Financeiro Extra',
  '/quotes': 'Orçamentos',
  '/store-items': 'Itens da Loja',
  '/store-sales': 'Vendas da Loja',
  '/whatsappsettings': 'Conectar WhatsApp',
  '/messages': 'Mensagens & Canais',
  '/campaigns': 'Campanhas & Disparos',
  '/tools': 'Ferramentas',
  '/gateways': 'Gateways PIX',
  '/company': 'Minha Empresa',
  '/my-plan': 'Meu Plano',
  '/logs': 'Logs de Auditoria',
  '/about': 'Sobre o Sistema',
  '/adminpanel': 'Painel Super Admin',
};

interface LayoutProps {
  route: AppRoute;
  onNavigate: (route: AppRoute) => void;
  user: User;
  tenant: Tenant;
  onLogout: () => void;
  toast: { id: number; type: 'success' | 'error'; message: string } | null;
  onDismissToast: () => void;
  children: ReactNode;
}

export function Layout({
  route,
  onNavigate,
  user,
  tenant,
  onLogout,
  toast,
  onDismissToast,
  children,
}: LayoutProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [installGuideOpen, setInstallGuideOpen] = useState(false);
  const { isInstalled, isIos, promptInstall } = usePWAInstall();

  const toggleGroup = (id: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleSelectRoute = (target: AppRoute) => {
    onNavigate(target);
    setMobileOpen(false);
  };

  const handleInstallClick = async () => {
    const result = await promptInstall();
    if (result === 'ios-guide' || result === 'unavailable') {
      setInstallGuideOpen(true);
    }
  };

  const expiryFormatted = new Date(tenant.expiresAt).toLocaleDateString('pt-BR');

  const sidebarContent = (
    <div className="flex flex-col h-full bg-slate-950 text-slate-200 border-r border-slate-800">
      {/* Brand Header */}
      <div className="h-16 px-5 flex items-center justify-between border-b border-slate-800 shrink-0">
        <button
          type="button"
          onClick={() => handleSelectRoute('/dashboard')}
          className="font-display text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0 text-left focus-visible:outline-2 focus-visible:outline-sky-500 rounded"
        >
          PainelSync
        </button>
        <button
          type="button"
          onClick={() => setMobileOpen(false)}
          className="lg:hidden p-1.5 text-slate-400 hover:text-white rounded-md"
          aria-label="Fechar menu"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      {/* Top Operator Profile: Tenant ID, Subscription Expiry & Install App PWA */}
      <div className="px-4 py-4 border-b border-slate-800/90 bg-slate-900/60 space-y-3">
        <div className="space-y-1">
          <p className="text-sm font-semibold text-white truncate">{user.name}</p>
          <p className="text-[11px] font-mono text-sky-400 truncate">ID: {tenant.id}</p>
          <p className="text-[11px] text-slate-400 tabular-nums truncate">
            {tenant.name} · Vence em <strong className="text-slate-200">{expiryFormatted}</strong>
          </p>
        </div>

        {!isInstalled && (
          <button
            type="button"
            onClick={() => void handleInstallClick()}
            className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-500 rounded-lg transition-colors whitespace-nowrap"
          >
            <Smartphone className="w-3.5 h-3.5 shrink-0" />
            Instalar App
          </button>
        )}
      </div>

      {/* Categorized Collapsible Navigation */}
      <nav className="flex-1 px-3 py-3 space-y-3 overflow-y-auto" aria-label="Menu principal">
        <button
          type="button"
          onClick={() => handleSelectRoute('/dashboard')}
          className={`w-full flex items-center gap-3 px-3 py-2 text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${
            route === '/dashboard'
              ? 'bg-sky-600/20 text-sky-300 border border-sky-500/30'
              : 'text-slate-300 hover:bg-slate-900 hover:text-white'
          }`}
        >
          <LayoutDashboard
            className={`w-4 h-4 shrink-0 ${
              route === '/dashboard' ? 'text-sky-400' : 'text-slate-400'
            }`}
          />
          <span>Dashboard</span>
        </button>

        {NAV_GROUPS.map((group) => {
          const visibleItems = group.items.filter(
            (item) => !item.superAdminOnly || user.role === 'SUPER_ADMIN',
          );
          if (visibleItems.length === 0) return null;
          const isCollapsed = Boolean(collapsedGroups[group.id]);

          return (
            <div key={group.id} className="space-y-1">
              <button
                type="button"
                onClick={() => toggleGroup(group.id)}
                className="w-full flex items-center justify-between px-3 py-1 text-[10px] font-bold tracking-wider text-slate-500 hover:text-slate-300 uppercase"
              >
                <span>{group.title}</span>
                {isCollapsed ? (
                  <ChevronRight className="w-3.5 h-3.5" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5" />
                )}
              </button>

              {!isCollapsed && (
                <div className="space-y-0.5">
                  {visibleItems.map((item) => {
                    const Icon = item.icon;
                    const active = route === item.route;
                    return (
                      <button
                        key={item.route}
                        type="button"
                        onClick={() => handleSelectRoute(item.route)}
                        className={`w-full flex items-center gap-3 px-3 py-2 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                          active
                            ? 'bg-sky-600/20 text-sky-300'
                            : 'text-slate-400 hover:bg-slate-900 hover:text-white'
                        }`}
                      >
                        <Icon
                          className={`w-4 h-4 shrink-0 ${
                            active ? 'text-sky-400' : 'text-slate-500'
                          }`}
                        />
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </nav>

      {/* Footer Actions */}
      <div className="p-4 border-t border-slate-800 space-y-2">
        <a
          href="/download-project"
          className="w-full flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium text-sky-300 bg-slate-900 border border-slate-800 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
        >
          <Download className="w-3.5 h-3.5 shrink-0" />
          Baixar Projeto (.zip)
        </a>
        <button
          type="button"
          onClick={onLogout}
          className="w-full flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium text-slate-300 bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
        >
          <LogOut className="w-3.5 h-3.5 shrink-0" />
          Sair da Conta
        </button>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-64 shrink-0 sticky top-0 h-screen">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-950/60"
            onClick={() => setMobileOpen(false)}
            aria-hidden="true"
          />
          <div className="relative w-64 max-w-[82vw] h-full z-10">{sidebarContent}</div>
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-16 bg-white border-b border-slate-200 px-4 sm:px-8 flex items-center justify-between gap-6 sticky top-0 z-30">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="lg:hidden p-2 -ml-2 text-slate-600 hover:text-slate-900 rounded-lg"
              aria-label="Abrir menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0 truncate">
              <span className="text-slate-400 font-medium whitespace-nowrap">PainelSync</span>
              <span className="text-slate-300" aria-hidden="true">
                /
              </span>
              <h1 className="font-display font-semibold text-slate-900 truncate">
                {ROUTE_TITLES[route]}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <span className="hidden sm:inline text-xs text-slate-500 whitespace-nowrap">
              {tenant.name}
            </span>
            <button
              type="button"
              onClick={() => handleSelectRoute('/customers')}
              className="px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              Gerenciar Clientes
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-8 max-w-[1360px] w-full mx-auto">
          {toast && (
            <div
              role="status"
              className={`mb-6 flex items-center justify-between gap-4 px-4 py-3 rounded-lg border text-sm ${
                toast.type === 'error'
                  ? 'bg-red-50 border-red-200 text-red-800'
                  : 'bg-emerald-50 border-emerald-200 text-emerald-800'
              }`}
            >
              <span>{toast.message}</span>
              <button
                type="button"
                onClick={onDismissToast}
                className="text-xs font-medium underline underline-offset-2 shrink-0"
              >
                Fechar
              </button>
            </div>
          )}

          {children}
        </main>
      </div>

      {/* PWA Install Instructions Modal (iOS / Fallback) */}
      {installGuideOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60">
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-sm bg-white border border-slate-200 rounded-xl p-6 space-y-4 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-display text-base font-bold text-slate-900">
                Instalar PainelSync App
              </h3>
              <button
                type="button"
                onClick={() => setInstallGuideOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              {isIos
                ? 'No Safari do iPhone/iPad, toque no ícone de Compartilhar na barra inferior e escolha "Adicionar à Tela de Início".'
                : 'No Chrome, Edge ou Android, abra o menu do navegador (⋮) e clique em "Instalar PainelSync" ou "Adicionar à tela inicial".'}
            </p>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setInstallGuideOpen(false)}
                className="px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg"
              >
                Entendi
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
