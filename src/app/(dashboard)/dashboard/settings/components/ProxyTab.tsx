"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@omniroute/ui-kit/tabs";
import Select from "@/shared/components/Select";
import { useNotificationStore } from "@/store/notificationStore";
import GlobalConfigTab from "./proxy/GlobalConfigTab";
import ProxyPoolTab from "./proxy/ProxyPoolTab";
import FreePoolTab from "./proxy/FreePoolTab";
import DocumentationTab from "./proxy/DocumentationTab";
import SubscriptionTab from "./proxy/SubscriptionTab";
import ModelEgressPanel, {
  type ModelEgressHealthInfo,
  type ModelEgressItem,
  type UsEgressHealth,
  type UsEgressStatus,
} from "./proxy/ModelEgressPanel";

type TabId =
  | "global-config"
  | "proxy-pool"
  | "free-pool"
  | "documentation"
  | "subscriptions"
  | "us-egress";

// The new tab has no translated label yet; the existing translateOrFallback helper
// renders this default until the fixer lane adds a settings key.
const TABS: Array<{ id: TabId; labelKey: string; fallback: string }> = [
  { id: "global-config", labelKey: "proxyGlobalConfigTab", fallback: "Global config" },
  { id: "proxy-pool", labelKey: "proxyPoolTab", fallback: "Proxy pool" },
  { id: "free-pool", labelKey: "freePoolTab", fallback: "Free pool" },
  { id: "documentation", labelKey: "proxyDocumentationTab", fallback: "Documentation" },
  { id: "subscriptions", labelKey: "proxySubscriptionsTab", fallback: "Subscriptions" },
  { id: "us-egress", labelKey: "proxyUsEgressTab", fallback: "US egress" },
];

type EgressConnection = {
  id?: string;
  provider?: string;
  authType?: string;
  name?: string;
  displayName?: string;
  email?: string;
};

type RawEgressHealth = {
  configured: boolean;
  reachable: boolean;
  status: "not_configured" | "missing_proxy" | "healthy" | "degraded" | "down" | "unknown";
  target: string | null;
  latency_ms: number | null;
};

const HEALTH_STATUS_KEY: Record<RawEgressHealth["status"], string> = {
  not_configured: "healthNotConfigured",
  missing_proxy: "statusMissingProxy",
  healthy: "statusHealthy",
  degraded: "statusDegraded",
  down: "statusDown",
  unknown: "statusUnknown",
};

function toPanelHealth(raw: RawEgressHealth): UsEgressHealth {
  const status: UsEgressStatus =
    raw.status === "healthy" ? "ok" : raw.status === "not_configured" ? "unconfigured" : "unreachable";
  return {
    configured: raw.configured,
    reachable: raw.reachable,
    status,
    target: raw.target ?? undefined,
    latency_ms: raw.latency_ms,
  };
}

function connectionLabel(connection: EgressConnection): string {
  return connection.displayName || connection.name || connection.email || connection.provider || connection.id || "";
}

export default function ProxyTab() {
  const t = useTranslations("settings");
  const te = useTranslations("proxyRegistry.egressPanel");
  const notify = useNotificationStore();
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const translateOrFallback = (key: string, fallback: string) =>
    typeof t.has === "function" && !t.has(key) ? fallback : t(key);

  const activeTab = useMemo<TabId>(() => {
    const tabParam = searchParams.get("tab") as TabId | null;
    return tabParam && TABS.some((tab) => tab.id === tabParam) ? tabParam : "global-config";
  }, [searchParams]);

  const [connections, setConnections] = useState<EgressConnection[]>([]);
  const [selection, setSelection] = useState<{ provider: string; authType: string }>({
    provider: "",
    authType: "",
  });
  const [models, setModels] = useState<ModelEgressItem[]>([]);
  const [health, setHealth] = useState<UsEgressHealth | null>(null);
  const [healthInfo, setHealthInfo] = useState<ModelEgressHealthInfo | undefined>();
  const [loading, setLoading] = useState(false);
  const [healthLoading, setHealthLoading] = useState(false);

  const { provider, authType } = selection;

  // Load the provider/auth picker lazily — the other five tabs stay untouched.
  useEffect(() => {
    if (activeTab !== "us-egress") return;
    const controller = new AbortController();
    fetch("/api/providers", { signal: controller.signal, cache: "no-store" })
      .then(async (res) => (res.ok ? ((await res.json()) as { connections?: EgressConnection[] }) : null))
      .then((data) => {
        if (controller.signal.aborted || !data) return;
        const rows = data.connections ?? [];
        setConnections(rows);
        setSelection((current) => {
          if (current.provider) return current;
          const first = rows.find((row) => row.provider) ?? rows[0];
          return {
            provider: first?.provider ?? "",
            authType: first?.authType ?? "",
          };
        });
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [activeTab]);

  // Models + health are loaded on tab open and whenever the picker changes.
  useEffect(() => {
    if (activeTab !== "us-egress") return;
    const controller = new AbortController();

    // Loading flags and fetch updates run in an async callback, not synchronously
    // in the effect body. Cleanup still aborts both in-flight requests.
    void Promise.resolve().then(() => {
      if (controller.signal.aborted) return;
      const params = new URLSearchParams();
      if (provider) params.set("provider", provider);
      if (authType) params.set("authType", authType);

      setLoading(true);
      fetch(`/api/manifest-compat/egress/models?${params.toString()}`, {
        signal: controller.signal,
        cache: "no-store",
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(String(res.status));
          return (await res.json()) as { models?: ModelEgressItem[] };
        })
        .then((data) => {
          if (!controller.signal.aborted) setModels(data.models ?? []);
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setModels([]);
            notify.error(te("saveError"));
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });

      setHealthLoading(true);
      fetch("/api/manifest-compat/egress/health", { signal: controller.signal, cache: "no-store" })
        .then(async (res) => {
          if (!res.ok) throw new Error(String(res.status));
          return (await res.json()) as RawEgressHealth;
        })
        .then((raw) => {
          if (controller.signal.aborted) return;
          setHealth(toPanelHealth(raw));
          const statusKey = HEALTH_STATUS_KEY[raw.status] ?? "statusUnknown";
          setHealthInfo({
            status: raw.configured
              ? `${te("healthStatus")}: ${te(statusKey)}`
              : te("healthNotConfigured"),
            target: raw.target ? `${te("healthTarget")}: ${raw.target}` : undefined,
            latency: raw.configured
              ? `${te("healthLatency")}: ${
                  raw.latency_ms != null ? `${raw.latency_ms} ms` : te("notMeasured")
                }`
              : undefined,
            note: te("healthNoProbe"),
          });
        })
        .catch(() => {
          if (!controller.signal.aborted) setHealth(null);
        })
        .finally(() => {
          if (!controller.signal.aborted) setHealthLoading(false);
        });
    });

    return () => controller.abort();
    // `notify`/`te` are stable translation/store handles, not request inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, provider, authType]);

  const providerOptions = useMemo(() => {
    const ids = [...new Set(connections.map((row) => row.provider).filter(Boolean))] as string[];
    return [
      { value: "", label: te("filterAll") },
      ...ids.sort().map((id) => ({ value: id, label: id })),
    ];
  }, [connections, te]);

  const authOptions = useMemo(() => {
    const types = [
      ...new Set(
        connections
          .filter((row) => !provider || row.provider === provider)
          .map((row) => row.authType)
          .filter(Boolean)
      ),
    ] as string[];
    return [
      { value: "", label: te("filterAll") },
      ...types.sort().map((type) => ({ value: type, label: type })),
    ];
  }, [connections, provider, te]);

  const panelLabels = useMemo(
    () => ({
      title: te("title"),
      subtitle: te("description"),
      direct: te("egressDirect"),
      us: te("egressUs"),
      auto: te("explicitNo"),
      notConfigured: te("healthNotConfigured"),
      online: `${te("healthReachable")} ({latency} ms)`,
      onlineNoLatency: te("healthReachable"),
      unreachable: te("statusDown"),
      tableEgress: te("tableEgress"),
      tableExplicit: te("tableExplicit"),
      actionDirect: te("actionDirect"),
      actionUs: te("actionUs"),
    }),
    [te]
  );

  const handleToggle = useCallback(
    async (model: string, next: "us" | "direct") => {
      const previous = models;
      setModels((rows) =>
        rows.map((row) =>
          row.model === model ? { ...row, egress: next, explicit: true } : row
        )
      );
      const resolvedProvider =
        provider || (model.includes("/") ? model.slice(0, model.indexOf("/")) : "");
      try {
        if (!resolvedProvider) throw new Error(te("saveError"));
        const response = await fetch("/api/manifest-compat/egress/models", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            provider: resolvedProvider,
            model,
            egress: next,
            ...(authType ? { authType } : {}),
          }),
        });
        if (!response.ok) {
          throw new Error(response.status === 400 ? te("noTarget") : te("saveError"));
        }
        notify.success(te("saveSuccess"));
      } catch (error) {
        setModels(previous);
        notify.error(error instanceof Error ? error.message : te("saveError"));
      }
    },
    [models, provider, authType, notify, te]
  );

  const handleTabChange = (tab: TabId) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set("tab", tab);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };

  return (
    <Tabs
      variant="underline"
      value={activeTab}
      onValueChange={(next) => handleTabChange(next as TabId)}
      className="flex flex-col gap-4"
    >
      <TabsList
        aria-label={translateOrFallback("proxySubTabsAria", "Proxy sections")}
        className="max-w-full overflow-x-auto"
      >
        {TABS.map((tab) => (
          <TabsTrigger key={tab.id} value={tab.id} className="whitespace-nowrap">
            {translateOrFallback(tab.labelKey, tab.fallback)}
          </TabsTrigger>
        ))}
      </TabsList>

      <TabsContent value="global-config">
        <GlobalConfigTab />
      </TabsContent>
      <TabsContent value="proxy-pool">
        <ProxyPoolTab />
      </TabsContent>
      <TabsContent value="free-pool">
        <FreePoolTab />
      </TabsContent>
      <TabsContent value="documentation">
        <DocumentationTab />
      </TabsContent>
      <TabsContent value="subscriptions">
        <SubscriptionTab />
      </TabsContent>
      <TabsContent value="us-egress">
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <Select
            native
            nativeSize="sm"
            label={te("providerFilter")}
            value={provider}
            onChange={(event) =>
              setSelection({ provider: event.target.value, authType: "" })
            }
            options={providerOptions}
            className="min-w-0 flex-1 sm:max-w-[16rem]"
          />
          <Select
            native
            nativeSize="sm"
            label={te("authTypeFilter")}
            value={authType}
            onChange={(event) => setSelection((current) => ({ ...current, authType: event.target.value }))}
            options={authOptions}
            className="min-w-0 flex-1 sm:max-w-[12rem]"
          />
          <span className="ml-auto max-w-full truncate text-2xs text-text-muted" title={connectionLabel(connections.find((row) => row.provider === provider) ?? {})}>
            {provider || te("filterAll")}
          </span>
        </div>
        <ModelEgressPanel
          provider={provider}
          authType={authType}
          models={models}
          supportsUsEgress
          health={health}
          healthInfo={healthInfo}
          loading={loading}
          healthLoading={healthLoading}
          onToggle={handleToggle}
          labels={panelLabels}
        />
      </TabsContent>
    </Tabs>
  );
}
