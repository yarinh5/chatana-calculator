import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Outlet } from "react-router-dom";
import { WorkspaceProvider } from "@/hooks/useWorkspace";

const queryClient = new QueryClient();

export default function WorkspaceLayout() {
  return (
    <QueryClientProvider client={queryClient}>
      <WorkspaceProvider>
        <Outlet />
      </WorkspaceProvider>
    </QueryClientProvider>
  );
}
