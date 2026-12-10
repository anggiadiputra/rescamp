import { lazy, Suspense } from "react";
import { BrowserRouter, Routes, Route, Navigate, useLocation } from "react-router-dom";
import { AuthProvider, useAuth } from "./contexts/AuthContext";
import { SettingsProvider } from "./contexts/SettingsContext";
import { DataCacheProvider } from "./contexts/DataCacheContext";
import { DashboardLayout } from "./components/layout/DashboardLayout";
import { PublicLayout } from "./components/layout/PublicLayout";
import AppSkeleton from "./components/ui/AppSkeleton";
import { hasOperatorCapabilities } from "./lib/types";
import { loginPathFor } from "./lib/redirect";
// Eager on purpose: "/" is prerendered into index.html. As a lazy chunk the
// Suspense fallback (AppSkeleton) replaced that markup until the chunk loaded,
// so every visit flashed landing → skeleton → landing (CLS/LCP hit).
import LandingPage from "./pages/LandingPage";

const LoginPage = lazy(() => import("./pages/LoginPage"));
const RegisterPage = lazy(() => import("./pages/RegisterPage"));
const ForgotPasswordPage = lazy(() => import("./pages/ForgotPasswordPage"));
const ResetPasswordPage = lazy(() => import("./pages/ResetPasswordPage"));
const DashboardPage = lazy(() => import("./pages/DashboardPage"));
const DomainsPage = lazy(() => import("./pages/DomainsPage"));
const DomainDetailPage = lazy(() => import("./pages/DomainDetailPage"));
const DomainRegisterPage = lazy(() => import("./pages/DomainRegisterPage"));
const DnsManagePage = lazy(() => import("./pages/DnsManagePage"));
const DomainTransferPage = lazy(() => import("./pages/DomainTransferPage"));
const ForwardingPage = lazy(() => import("./pages/ForwardingPage"));
const CustomersPage = lazy(() => import("./pages/CustomersPage"));
const BillingPage = lazy(() => import("./pages/BillingPage"));
const BillingPayPage = lazy(() => import("./pages/BillingPayPage"));
const PricesPage = lazy(() => import("./pages/PricesPage"));
const SettingsPage = lazy(() => import("./pages/SettingsPage"));
const PaymentMonitoringPage = lazy(() => import("./pages/PaymentMonitoringPage"));
const ProfilePage = lazy(() => import("./pages/ProfilePage"));
const CompleteProfilePage = lazy(() => import("./pages/CompleteProfilePage"));
const VerifyPage = lazy(() => import("./pages/VerifyPage"));

function PageLoader() {
  // Skeleton yang sama dengan shell statis di app.html, supaya transisi mulus:
  // skeleton (bundle) -> skeleton (cek sesi / lazy chunk) -> konten. Tidak ada
  // lagi pergantian gaya ke spinner kecil di tengah.
  return <AppSkeleton />;
}

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <PageLoader />;
  if (!user) return <Navigate to={loginPathFor(location.pathname + location.search)} replace />;
  if (user.role === "customer" && !user.hasProfile) return <Navigate to="/complete-profile" replace />;
  return <DashboardLayout>{children}</DashboardLayout>;
}

// B-6: OperatorRoute replaces ResellerRoute+AdminRoute. A reseller IS an
// admin (the platform operator); the legacy third role no longer exists.
function OperatorRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <PageLoader />;
  if (!user) return <Navigate to={loginPathFor(location.pathname + location.search)} replace />;
  if (user.role === "customer" && !user.hasProfile) return <Navigate to="/complete-profile" replace />;
  if (!hasOperatorCapabilities(user.role)) return <Navigate to="/dashboard" replace />;
  return <DashboardLayout>{children}</DashboardLayout>;
}

function PublicRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (user) return <Navigate to="/dashboard" replace />;
  return <PublicLayout>{children}</PublicLayout>;
}

export default function App() {
  return (
    <DataCacheProvider>
      <AuthProvider>
        <SettingsProvider>
          <BrowserRouter>
            <Suspense fallback={<PageLoader />}>
              <Routes>
                <Route path="/" element={<LandingPage />} />
                <Route path="/login" element={<PublicRoute><LoginPage /></PublicRoute>} />
                <Route path="/register" element={<PublicRoute><RegisterPage /></PublicRoute>} />
                <Route path="/forgot-password" element={<PublicRoute><ForgotPasswordPage /></PublicRoute>} />
                <Route path="/reset-password" element={<PublicLayout><ResetPasswordPage /></PublicLayout>} />
                <Route path="/dashboard" element={<ProtectedRoute><DashboardPage /></ProtectedRoute>} />
                <Route path="/domains" element={<ProtectedRoute><DomainsPage /></ProtectedRoute>} />
                <Route path="/domains/register" element={<ProtectedRoute><DomainRegisterPage /></ProtectedRoute>} />
                <Route path="/domains/:id" element={<ProtectedRoute><DomainDetailPage /></ProtectedRoute>} />
                <Route path="/domains/:id/dns" element={<ProtectedRoute><DnsManagePage /></ProtectedRoute>} />
                <Route path="/domains/:id/forwarding" element={<ProtectedRoute><ForwardingPage /></ProtectedRoute>} />
                <Route path="/domains/transfer" element={<ProtectedRoute><DomainTransferPage /></ProtectedRoute>} />
                <Route path="/customers" element={<OperatorRoute><CustomersPage /></OperatorRoute>} />
                <Route path="/billing" element={<ProtectedRoute><BillingPage /></ProtectedRoute>} />
                <Route path="/billing/pay/:orderId" element={<ProtectedRoute><BillingPayPage /></ProtectedRoute>} />
                <Route path="/prices" element={<ProtectedRoute><PricesPage /></ProtectedRoute>} />
                <Route path="/profile" element={<ProtectedRoute><ProfilePage /></ProtectedRoute>} />
                <Route path="/settings" element={<OperatorRoute><SettingsPage /></OperatorRoute>} />
                <Route path="/payments/monitoring" element={<OperatorRoute><PaymentMonitoringPage /></OperatorRoute>} />
                <Route path="/complete-profile" element={<CompleteProfilePage />} />
                <Route path="/verify/:param1?/:param2?/:param3?" element={<VerifyPage />} />
                <Route path="/verify/*" element={<VerifyPage />} />
                <Route path="*" element={<PublicLayout><div className="text-center py-16"><p className="text-lg text-gray-500">404 — Page not found</p></div></PublicLayout>} />
              </Routes>
            </Suspense>
          </BrowserRouter>
        </SettingsProvider>
      </AuthProvider>
    </DataCacheProvider>
  );
}
