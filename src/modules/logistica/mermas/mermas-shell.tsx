"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { syncMermasFromBsale } from "@/app/actions/logistica/mermas";
import { useMermasModule } from "./mermas-module-provider";

export function MermasShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { bootstrap, invalidateRequests, ensureRequestsLoaded, invalidateWarehouse, ensureWarehouseLoaded } = useMermasModule();
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState("");
  const [syncError, setSyncError] = useState("");

  useEffect(() => {
    if (pathname !== "/dashboard/logistica/mermas") return;
    const view = searchParams.get("view");
    if (view === "authorization" && !bootstrap.canViewAuthorization) {
      router.replace("/dashboard/logistica/mermas");
    } else if (view === "configuration" && !bootstrap.canViewSettings) {
      router.replace("/dashboard/logistica/mermas");
    }
  }, [bootstrap.canViewAuthorization, bootstrap.canViewSettings, pathname, router, searchParams]);

  async function sync() {
    setSyncing(true);
    setSyncMessage("");
    setSyncError("");
    try {
      const result = await syncMermasFromBsale();
      if (!result.success) {
        setSyncError(result.error ?? "No se pudo sincronizar Mermas Bsale");
        return;
      }
      setSyncMessage(`${result.newDetails} detalles Bsale ingeridos · disponibles para asociación manual`);
      await invalidateRequests();
      invalidateWarehouse();
      if (bootstrap.canViewWarehouse) await ensureWarehouseLoaded(true);
      if (pathname === "/dashboard/logistica/mermas") {
        await ensureRequestsLoaded(searchParams.get("q") ?? "", true);
      }
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : "No se pudo sincronizar Mermas Bsale");
    } finally {
      setSyncing(false);
    }
  }

  return (
    <div className="min-h-[calc(100vh-7.5rem)] bg-theme-bg">
        {bootstrap.canSync && (
          <div className="flex justify-end px-2 pt-1">
            <button
              type="button"
              onClick={() => void sync()}
              disabled={syncing}
              title="Sincronizar Bsale"
              className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11px] font-medium text-theme-text-muted transition-colors hover:bg-theme-text/5 hover:text-theme-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent/50 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
              <span>Sincronizar Bsale</span>
            </button>
          </div>
        )}
        {(syncMessage || syncError) && <div className={`px-2 pt-1 text-xs ${syncError ? "text-red-600" : "text-emerald-700 dark:text-emerald-300"}`}>{syncError || syncMessage}</div>}
        {children}
    </div>
  );
}
