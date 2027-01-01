import { RefreshCw } from "lucide-react";
import { AppTopBar } from "@/components/AppTopBar";
import { useWorkspace } from "@/hooks/useWorkspace";

export function WorkspaceLoadError() {
  const { refresh } = useWorkspace();
  return (
    <div className="min-h-screen bg-background" dir="rtl">
      <AppTopBar />
      <main className="mx-auto max-w-3xl px-4 py-10 text-center">
        <div className="rounded-2xl border border-destructive/20 bg-card p-8 shadow-sm">
          <h1 className="font-display text-2xl text-foreground">שגיאה בטעינת סביבת העבודה</h1>
          <p role="alert" className="mt-2 text-sm text-muted-foreground">
            לא הצלחנו לטעון את האירועים הזמינים.
          </p>
          <button
            type="button"
            onClick={() => void refresh()}
            className="mt-5 inline-flex min-h-11 items-center gap-2 rounded-xl bg-rose px-4 text-sm font-medium text-white hover:bg-rose/90"
          >
            <RefreshCw size={15} aria-hidden="true" /> נסה שוב
          </button>
        </div>
      </main>
    </div>
  );
}
