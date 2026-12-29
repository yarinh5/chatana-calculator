import { useEffect, useState } from "react";
import { AppTopBar } from "@/components/AppTopBar";
import { DocumentLibrary } from "@/components/documents/DocumentLibrary";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { useWorkspaceLinkOptions } from "@/hooks/useWorkspaceLinkOptions";
import { useSubscription } from "@/hooks/useSubscription";
import { useVendors } from "@/hooks/useVendors";
import { useWorkspace } from "@/hooks/useWorkspace";

export default function Documents() {
  const { user } = useAuth();
  const workspace = useWorkspace();
  const eventId = workspace.activeEventId;
  const subscription = useSubscription(eventId, { includeExpenseCount: false });
  const canView = !!workspace.activeWorkspace && workspace.can("documents_view");
  const canEdit = canView && workspace.can("documents_edit") && subscription.canEdit;
  const canViewVendors = canView && workspace.can("vendors_view");
  const canViewExpenses = canView && workspace.can("expenses_view");
  const vendors = useVendors(eventId, { canView: canViewVendors, canEdit: false });
  const links = useWorkspaceLinkOptions(eventId, user?.id ?? null, {
    canViewExpenses,
    canViewPayments: canViewExpenses && workspace.can("payments_view"),
    isPremiumActive: subscription.canUsePayments,
  });
  const [loadedEventId, setLoadedEventId] = useState<string | null>(null);

  useEffect(() => {
    if (eventId && !subscription.loading && !subscription.error) setLoadedEventId(eventId);
  }, [eventId, subscription.loading, subscription.error]);

  const hasLoadedCurrentEvent = loadedEventId === eventId;

  let state: { title: string; retry?: () => void } | null = null;
  if (workspace.loading || (subscription.loading && !hasLoadedCurrentEvent))
    state = { title: "טוען סביבת עבודה" };
  else if (workspace.error)
    state = { title: "שגיאה בטעינת סביבת העבודה", retry: () => void workspace.refresh() };
  else if (!workspace.activeWorkspace) state = { title: "אין סביבת עבודה להצגה" };
  else if (!canView) state = { title: "אין לך הרשאה לצפייה במסמכים באירוע הזה" };
  else if (subscription.error && !hasLoadedCurrentEvent)
    state = { title: "שגיאה בטעינת מצב המנוי", retry: () => void subscription.refresh() };

  return (
    <div className="min-h-screen bg-background" dir="rtl">
      <AppTopBar subscription={subscription} />
      <main className="mx-auto max-w-6xl px-3 py-5 sm:px-4 md:px-6">
        {state ? (
          <div className="rounded-xl border border-border bg-card p-8 text-center">
            <p>{state.title}</p>
            {state.retry && (
              <Button variant="outline" className="mt-4" onClick={state.retry}>
                נסה שוב
              </Button>
            )}
          </div>
        ) : (
          <>
            {subscription.error && (
              <div
                role="alert"
                className="mb-4 rounded-xl border border-border bg-secondary p-4 text-sm"
              >
                לא הצלחנו לרענן את מצב המנוי. המסמכים שנשמרו זמינים לצפייה והעריכה חסומה עד לבדיקה
                חוזרת.
                <Button
                  variant="outline"
                  className="mr-3"
                  onClick={() => void subscription.refresh()}
                >
                  נסה שוב
                </Button>
              </div>
            )}
            {canViewVendors && vendors.error && (
              <div
                role="alert"
                className="mb-4 rounded-xl border border-border bg-secondary p-4 text-sm"
              >
                לא הצלחנו לטעון ספקים. אפשר להעלות מסמך בלי קישור לספק.
                <Button variant="outline" className="mr-3" onClick={() => void vendors.refresh()}>
                  נסה שוב
                </Button>
              </div>
            )}
            {canViewExpenses && links.expenses.loading && (
              <p role="status" className="mb-4 text-sm text-muted-foreground">
                טוענים הוצאות לקישור מסמכים...
              </p>
            )}
            {links.expenses.error && (
              <div
                role="alert"
                className="mb-4 rounded-xl border border-border bg-secondary p-4 text-sm"
              >
                לא הצלחנו לטעון הוצאות. אפשר להעלות מסמך בלי קישור להוצאה.
                <Button
                  variant="outline"
                  className="mr-3"
                  onClick={() => void links.expenses.refresh()}
                >
                  נסה שוב
                </Button>
              </div>
            )}
            {links.payments.loading && (
              <p role="status" className="mb-4 text-sm text-muted-foreground">
                טוענים תשלומים לקישור מסמכים...
              </p>
            )}
            {links.payments.error && (
              <div
                role="alert"
                className="mb-4 rounded-xl border border-border bg-secondary p-4 text-sm"
              >
                לא הצלחנו לטעון תשלומים. אפשר להעלות מסמך בלי קישור לתשלום.
                <Button
                  variant="outline"
                  className="mr-3"
                  onClick={() => void links.payments.refresh()}
                >
                  נסה שוב
                </Button>
              </div>
            )}
            <DocumentLibrary
              key={JSON.stringify([user?.id, eventId, workspace.can("documents_edit")])}
              eventId={eventId!}
              eventName={workspace.activeWorkspace!.event_name}
              canEdit={canEdit}
              canFinalize={canView && workspace.can("documents_edit")}
              vendorOptions={
                canViewVendors && !vendors.loading && !vendors.error
                  ? vendors.vendors.map((vendor) => ({
                      id: vendor.id,
                      name: vendor.business_name,
                      status: vendor.status,
                    }))
                  : undefined
              }
              expenseOptions={links.expenses.options ?? undefined}
              paymentOptions={links.payments.options ?? undefined}
            />
          </>
        )}
      </main>
    </div>
  );
}
