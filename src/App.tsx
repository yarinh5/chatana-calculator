import { lazy, Suspense, useEffect, useState } from "react";
import {
  createBrowserRouter,
  createRoutesFromElements,
  RouterProvider,
  Route,
  Navigate,
  Link,
  Outlet,
  useLocation,
} from "react-router-dom";
import { Loader2 } from "lucide-react";
import { AuthProvider, useAuth } from "@/hooks/use-auth";
import { safeReturnPage } from "@/lib/safe-redirect";
import { invitationPage, sitePage } from "@/lib/public-pages";

const WorkspaceLayout = lazy(() => import("./WorkspaceLayout"));
const Landing = lazy(() => import("@/pages/Landing"));
const Login = lazy(() => import("@/pages/Login"));
const Register = lazy(() => import("@/pages/Register"));
const ForgotPassword = lazy(() => import("@/pages/ForgotPassword"));
const ResetPassword = lazy(() => import("@/pages/ResetPassword"));
const Dashboard = lazy(() => import("@/pages/Dashboard"));
const GuestList = lazy(() => import("@/pages/GuestList"));
const Admin = lazy(() => import("@/pages/Admin"));
const AdminMarketCatalog = lazy(() => import("@/pages/AdminMarketCatalog"));
const Pricing = lazy(() => import("@/pages/Pricing"));
const Workspace = lazy(() => import("@/pages/Workspace"));
const WorkspaceJoin = lazy(() => import("@/pages/WorkspaceJoin"));
const Rsvp = lazy(() => import("@/pages/Rsvp"));
const PublicRsvp = lazy(() => import("@/pages/PublicRsvp"));
const Vendors = lazy(() => import("@/pages/Vendors"));
const SeatingStudio = lazy(() => import("@/pages/SeatingStudio"));
const Scenarios = lazy(() => import("@/pages/Scenarios"));
const Tasks = lazy(() => import("@/pages/Tasks"));
const Documents = lazy(() => import("@/pages/Documents"));
const TransportPlanner = lazy(() => import("@/pages/TransportPlanner"));
const Notifications = lazy(() => import("@/pages/Notifications"));
const MarketPrices = lazy(() => import("@/pages/MarketPrices"));

function FullPageLoader() {
  return (
    <div className="flex min-h-screen items-center justify-center">
      <Loader2 className="size-8 animate-spin text-rose" />
    </div>
  );
}

// The original tab can resume the invitation after resetting in a mail tab.
// Leaving these two pages or reloading discards the invitation.
function LoginFlow() {
  const [invite, setInvite] = useState<string | null>(null);
  return <Outlet context={{ invite, setInvite }} />;
}

function ProtectedRoute({ adminOnly }: { adminOnly?: boolean }) {
  const { session, isAdmin, loading } = useAuth();
  const { pathname } = useLocation();
  // The auth event can redirect before the top bar finishes signing out.
  // Only an anonymous arrival should supply a destination to the next login.
  const [hadSession, setHadSession] = useState(!!session);
  useEffect(() => {
    if (session) setHadSession(true);
  }, [session]);
  if (loading) return <FullPageLoader />;
  if (!session)
    return <Navigate to="/login" state={hadSession ? null : safeReturnPage(pathname)} replace />;
  if (adminOnly && !isAdmin) return <Navigate to="/dashboard" replace />;
  return <Outlet />;
}

function NotFound() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-7xl font-bold text-foreground">404</h1>
        <h2 className="mt-4 text-xl font-semibold text-foreground">העמוד לא נמצא</h2>
        <div className="mt-6">
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            חזרה לדף הבית
          </Link>
        </div>
      </div>
    </div>
  );
}

const router = createBrowserRouter(
  createRoutesFromElements(
    <>
      <Route
        path="/rsvp/:token"
        element={
          <Suspense fallback={<FullPageLoader />}>
            <PublicRsvp />
          </Suspense>
        }
      />
      <Route
        element={
          <AuthProvider>
            <Suspense fallback={<FullPageLoader />}>
              <Outlet />
            </Suspense>
          </AuthProvider>
        }
      >
        <Route path="/" element={<Landing />} />
        <Route element={<LoginFlow />}>
          <Route path="/login" element={<Login />} />
          <Route path="/forgot-password" element={<ForgotPassword />} />
        </Route>
        <Route path="/register" element={<Register />} />
        <Route path="/reset-password" element={<ResetPassword />} />
        <Route element={<WorkspaceLayout />}>
          <Route path="/pricing" element={<Pricing />} />
          <Route path="/workspace/join/:token" element={<WorkspaceJoin />} />
          <Route element={<ProtectedRoute />}>
            <Route path="/dashboard" element={<Dashboard />} />
            <Route path="/guests" element={<GuestList />} />
            <Route path="/workspace" element={<Workspace />} />
            <Route path="/rsvp" element={<Rsvp />} />
            <Route path="/vendors" element={<Vendors />} />
            <Route path="/seating" element={<SeatingStudio />} />
            <Route path="/tasks" element={<Tasks />} />
            <Route path="/documents" element={<Documents />} />
            <Route path="/transport" element={<TransportPlanner />} />
            <Route path="/notifications" element={<Notifications />} />
            <Route path="/market-prices" element={<MarketPrices />} />
            <Route path="/scenarios" element={<Scenarios />} />
          </Route>
          <Route element={<ProtectedRoute adminOnly />}>
            <Route path="/admin/market-prices" element={<AdminMarketCatalog />} />
            <Route path="/admin" element={<Admin />} />
          </Route>
        </Route>
        <Route path="*" element={<NotFound />} />
      </Route>
    </>,
  ),
);

export default function App() {
  useEffect(() => {
    // A workspace invitation can turn into a login or a dashboard without a reload.
    const updateTitle = () => {
      document.title = (invitationPage(router.state.location.pathname) ?? sitePage).title;
    };
    updateTitle();
    return router.subscribe(updateTitle);
  }, []);
  return <RouterProvider router={router} />;
}
