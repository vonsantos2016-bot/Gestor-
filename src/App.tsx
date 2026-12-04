/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useState } from 'react';
import { Layout } from './components/Layout';
import { clearSessionTokens } from './lib/api';
import { AdminPanelPage } from './pages/AdminPanelPage';
import { AuthPage } from './pages/AuthPage';
import { CampaignsPage } from './pages/CampaignsPage';
import { CustomersPage } from './pages/CustomersPage';
import { DashboardPage } from './pages/DashboardPage';
import { FinancialPage } from './pages/FinancialPage';
import { GatewaysPage } from './pages/GatewaysPage';
import { LogsPage } from './pages/LogsPage';
import { PlansPage } from './pages/PlansPage';
import { PublicPayPage } from './pages/PublicPayPage';
import { ServersPage } from './pages/ServersPage';
import { StoreItemsPage } from './pages/StoreItemsPage';
import { StoreOrdersPage } from './pages/StoreOrdersPage';
import { WhatsappPage } from './pages/WhatsappPage';
import { WorkspaceSectionsPage } from './pages/WorkspaceSectionsPage';
import type { AppRoute, Tenant, User } from './types';

const VALID_ROUTES = new Set<AppRoute>([
  '/dashboard',
  '/servers',
  '/customers',
  '/plans',
  '/financial',
  '/financial-extra',
  '/quotes',
  '/store-items',
  '/store-sales',
  '/whatsappsettings',
  '/messages',
  '/campaigns',
  '/tools',
  '/gateways',
  '/company',
  '/my-plan',
  '/logs',
  '/about',
  '/adminpanel',
]);

function extractPublicPayToken(pathname: string): string | null {
  const match = pathname.match(/^\/pagar\/([^/?#]+)$/);
  return match ? decodeURIComponent(match[1]) : null;
}

function resolveRouteFromPath(pathname: string): AppRoute {
  if (VALID_ROUTES.has(pathname as AppRoute)) {
    return pathname as AppRoute;
  }
  return '/dashboard';
}

export default function App() {
  const [publicChargeToken, setPublicChargeToken] = useState<string | null>(() =>
    extractPublicPayToken(window.location.pathname),
  );
  const [user, setUser] = useState<User | null>(null);
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [route, setRoute] = useState<AppRoute>(() => resolveRouteFromPath(window.location.pathname));
  const [toast, setToast] = useState<{ id: number; type: 'success' | 'error'; message: string } | null>(
    null,
  );

  useEffect(() => {
    const onPopState = () => {
      const token = extractPublicPayToken(window.location.pathname);
      setPublicChargeToken(token);
      if (!token) {
        setRoute(resolveRouteFromPath(window.location.pathname));
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((nextRoute: AppRoute) => {
    setPublicChargeToken(null);
    setRoute(nextRoute);
    if (window.location.pathname !== nextRoute) {
      window.history.pushState({}, '', nextRoute);
    }
  }, []);

  const notify = useCallback((type: 'success' | 'error', message: string) => {
    const id = Date.now();
    setToast({ id, type, message });
    setTimeout(() => {
      setToast((current) => (current?.id === id ? null : current));
    }, 5000);
  }, []);

  const handleAuthenticated = useCallback(
    (authUser: User, authTenant: Tenant) => {
      setUser(authUser);
      setTenant(authTenant);
      const target = resolveRouteFromPath(window.location.pathname);
      if (target === '/adminpanel' && authUser.role !== 'SUPER_ADMIN') {
        navigate('/dashboard');
      } else {
        navigate(target);
      }
    },
    [navigate],
  );

  const handleLogout = useCallback(() => {
    clearSessionTokens();
    setUser(null);
    setTenant(null);
    setToast(null);
    if (window.location.pathname !== '/login') {
      window.history.pushState({}, '', '/login');
    }
  }, []);

  // Public PIX Checkout Page (/pagar/:chargeToken) works without login
  if (publicChargeToken) {
    return <PublicPayPage chargeToken={publicChargeToken} />;
  }

  if (!user || !tenant) {
    return <AuthPage onAuthenticated={handleAuthenticated} />;
  }

  const activeRoute: AppRoute =
    route === '/adminpanel' && user.role !== 'SUPER_ADMIN' ? '/dashboard' : route;

  return (
    <Layout
      route={activeRoute}
      onNavigate={navigate}
      user={user}
      tenant={tenant}
      onLogout={handleLogout}
      toast={toast}
      onDismissToast={() => setToast(null)}
    >
      {activeRoute === '/dashboard' && <DashboardPage onNavigate={navigate} />}
      {activeRoute === '/servers' && <ServersPage onNotify={notify} />}
      {activeRoute === '/customers' && <CustomersPage onNotify={notify} />}
      {activeRoute === '/plans' && <PlansPage onNotify={notify} />}
      {activeRoute === '/financial' && <FinancialPage mode="invoices" onNotify={notify} />}
      {activeRoute === '/financial-extra' && <FinancialPage mode="extra" onNotify={notify} />}
      {activeRoute === '/quotes' && <FinancialPage mode="quotes" onNotify={notify} />}
      {activeRoute === '/store-items' && <StoreItemsPage onNotify={notify} />}
      {activeRoute === '/store-sales' && <StoreOrdersPage onNotify={notify} />}
      {activeRoute === '/gateways' && <GatewaysPage tenant={tenant} onNotify={notify} />}
      {activeRoute === '/whatsappsettings' && (
        <WhatsappPage mode="connection" tenantId={tenant.id} onNotify={notify} />
      )}
      {activeRoute === '/messages' && (
        <WhatsappPage mode="messages" tenantId={tenant.id} onNotify={notify} />
      )}
      {activeRoute === '/campaigns' && <CampaignsPage onNotify={notify} />}
      {activeRoute === '/tools' && (
        <WorkspaceSectionsPage section="tools" tenant={tenant} onNotify={notify} />
      )}
      {activeRoute === '/company' && (
        <WorkspaceSectionsPage
          section="company"
          tenant={tenant}
          onTenantUpdated={setTenant}
          onNotify={notify}
        />
      )}
      {activeRoute === '/my-plan' && (
        <WorkspaceSectionsPage section="my-plan" tenant={tenant} onNotify={notify} />
      )}
      {activeRoute === '/about' && (
        <WorkspaceSectionsPage section="about" tenant={tenant} onNotify={notify} />
      )}
      {activeRoute === '/logs' && <LogsPage onNotify={notify} />}
      {activeRoute === '/adminpanel' && user.role === 'SUPER_ADMIN' && (
        <AdminPanelPage onNotify={notify} />
      )}
    </Layout>
  );
}
