"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { toast } from "sonner";
import axios, { AxiosError } from "axios";
import {
  ArrowLeft,
  ArrowLeftRight,
  Archive,
  ChevronDown,
  Code2,
  Copy,
  Cpu,
  Disc,
  Eye,
  HardDrive,
  Hash,
  Lightbulb,
  Loader2,
  MemoryStick,
  Network,
  Package,
  Pencil,
  PictureInPicture2,
  Play,
  RotateCcw,
  RotateCw,
  Scaling,
  ScrollText,
  Server,
  Square,
  SquareTerminal,
  Terminal,
  Trash2,
} from "lucide-react";
import { SiTailscale } from "react-icons/si";
import { TemplateIcon } from "@/components/template-icon";
import { api, apiBaseUrl, apiError } from "@/lib/api";
import type { IdeCapability, IdeStatus, VmDetail } from "@/lib/types";
import { openReadyIde } from "@/lib/ide-open";
import { copyText } from "@/lib/clipboard";
import { pollUntil } from "@/lib/ide-launch";
import { POLL_REQUEST_TIMEOUT_MS, startPoll } from "@/lib/poll";
import { useIdeInstallFlag } from "@/lib/use-ide-install";
import { missingVmMessage } from "@/lib/vm-missing";
import { formatRam, formatBytes, formatUptime, formatDate } from "@/lib/format";
import { VmStatusBadge } from "@/components/vm/vm-status-badge";
import { HoldBanner, isVmHeld } from "@/components/vm/hold-banner";
import { AdminManagedBadge, AdminManagedNote } from "@/components/vm/admin-managed-notice";
import { NotesCard } from "@/components/vm/notes-card";
import { TagsCard } from "@/components/vm/tags-card";
import { ProjectCard } from "@/components/vm/project-card";
import { MetricsCard } from "@/components/vm/metrics-card";
import { ActivityCard } from "@/components/vm/activity-card";
import { ResizeDialog } from "@/components/vm/resize-dialog";
import { RebuildDialog } from "@/components/vm/rebuild-dialog";
import { MigrateDialog } from "@/components/vm/migrate-dialog";
import { MateStatesPanel } from "@/components/vm/matestates-panel";
import { SnapshotsPanel } from "@/components/vm/snapshots-panel";
import { PowerSchedulePanel } from "@/components/vm/power-schedule-panel";
import { BackupPolicyPanel } from "@/components/vm/backup-policy-panel";
import { SharePanel } from "@/components/vm/share-panel";
import { DisksPanel } from "@/components/vm/disks-panel";
import { PassthroughPanel } from "@/components/vm/passthrough-panel";
import { RecoveryPanel } from "@/components/vm/recovery-panel";
import { IdeLogDialog } from "@/components/vm/ide-log-dialog";
import { AlertsPanel } from "@/components/vm/alerts-panel";
import { useAuthStore } from "@/lib/auth-store";
import { useIsDesktop } from "@/hooks/use-is-desktop";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FormField } from "@/components/form-field";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

/** Client-side optimistic state while a power action is in flight. */
type Transition = "starting" | "stopping" | "restarting" | null;

/** Which of the page's modal dialogs is open (all driven from the Actions menu). */
type ActiveDialog = "rename" | "resize" | "rebuild" | "convert" | "migrate" | "duplicate" | "delete" | null;

/** DigitalOcean-style top-level sections of the detail page. */
const TAB_VALUES = ["overview", "insights", "backups", "activity", "settings"] as const;
type TabValue = (typeof TAB_VALUES)[number];

function isTabValue(v: string | null): v is TabValue {
  return !!v && (TAB_VALUES as readonly string[]).includes(v);
}

function DetailRow({
  icon: Icon,
  label,
  value,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-2.5 text-sm">
      <span className="flex items-center gap-2 text-muted-foreground">
        <Icon className="size-4" />
        {label}
      </span>
      <span className="font-medium">{value}</span>
    </div>
  );
}

/** A Settings-tab row: label + explanation on the left, one action on the right. */
function SettingRow({
  title,
  description,
  action,
}: {
  title: string;
  description: React.ReactNode;
  action: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-3">
      <div className="min-w-0">
        <p className="text-sm font-medium">{title}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      </div>
      <div className="shrink-0">{action}</div>
    </div>
  );
}

export default function VmDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const isAdmin = useAuthStore((s) => s.user?.role === "admin");

  const [vm, setVm] = useState<VmDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [transition, setTransition] = useState<Transition>(null);
  const [elapsed, setElapsed] = useState(0);
  const [tplName, setTplName] = useState("");
  const [newName, setNewName] = useState("");
  const [dupName, setDupName] = useState("");
  // Typed-name confirmation for the destructive delete — must match vm.name exactly.
  const [deleteText, setDeleteText] = useState("");
  const [dialog, setDialog] = useState<ActiveDialog>(null);
  const [ideLogOpen, setIdeLogOpen] = useState(false);

  // The ProxMate IDE is a desktop-only feature (a pop-out editor) — hidden in
  // mobile mode (below the `md` breakpoint), tracked live so a resize updates it.
  const isDesktop = useIsDesktop();

  // ProxMate IDE availability for this user (admin policy) — gates the Console
  // menu entry. Fetched once; failure just hides the entry.
  const [ideCap, setIdeCap] = useState<IdeCapability | null>(null);
  useEffect(() => {
    api
      .get<IdeCapability>("/ide/config")
      .then((r) => setIdeCap(r.data))
      .catch(() => setIdeCap(null));
  }, []);

  // ProxMate IDE — lazy install on first "Open IDE". While installing, the VM is
  // locked (the backend rejects console/stop/delete) and we show a loading state,
  // then open the editor once the guest is serving. The local flag also clears as
  // soon as the polled VM shows the install finished.
  const [ideInstalling, setIdeInstalling] = useIdeInstallFlag(vm?.ideState);
  // The install / relocate waits run for minutes; they stop once the page is left.
  const pageAlive = useRef(true);
  useEffect(() => {
    pageAlive.current = true;
    return () => {
      pageAlive.current = false;
    };
  }, []);

  async function openIde() {
    if (!vm) return;
    const vmId = vm.id;
    const fallbackUrl = `${apiBaseUrl}/ide/${vmId}/proxy/`;
    // With a separate IDE origin the backend answers that address plus a one-use
    // ticket; otherwise it answers null and the IDE opens on this origin.
    const resolveUrl = () =>
      api.post<{ url: string | null }>(`/ide/${vmId}/launch`, {}).then((r) => r.data.url ?? fallbackUrl);
    const windowName = `proxmate-ide-${vmId}`;
    const features = "popup,width=1500,height=940";
    const openWindow = (url: string) => window.open(url, windowName, features);
    const popup = () => openReadyIde({ open: openWindow, resolveUrl, checkReinstall: async () => false });
    const failed = () => toast.error("Couldn't open the ProxMate IDE. Try again.");
    // The browser only allows a pop-up shortly after a click, so after a long wait
    // (or if a blocker refused it) hand the user a button that opens it from a fresh click.
    const popupOrOffer = async (message: string) => {
      const r = await popup();
      if (r === "opened") return;
      if (r === "failed") {
        failed();
        return;
      }
      toast.success(message, {
        action: {
          label: "Open IDE",
          onClick: () =>
            void popup().then((again) => {
              if (again === "failed") failed();
            }),
        },
        duration: 60_000,
      });
    };
    if (vm.ideState === "ready") {
      // An install from an older ProxMate has no per-VM guest credential and the
      // proxy won't open it, so reinstall it (the same flow as a first install).
      // The window opens before the check so the click still allows the popup.
      const result = await openReadyIde({
        open: openWindow,
        resolveUrl,
        checkReinstall: () =>
          api.get<IdeStatus>(`/ide/${vmId}/status`).then((r) => !!r.data.reinstallRequired),
      });
      if (result === "opened") return;
      if (result === "failed") {
        failed();
        return;
      }
      if (result === "blocked") {
        await popupOrOffer("ProxMate IDE is ready.");
        return;
      }
      toast.info("This IDE was installed by an older ProxMate version and needs a reinstall before it can open. Reinstalling now…");
    }
    setIdeInstalling(true);
    try {
      await api.post(`/ide/${vmId}/provision`, {});
      toast.info("Installing the ProxMate IDE — this takes about a minute…");
      const r = await pollUntil({
        fetch: () =>
          api
            .get<IdeStatus>(`/ide/${vmId}/status`, { timeout: POLL_REQUEST_TIMEOUT_MS })
            .then((res) => res.data.state)
            .catch(() => "installing" as const),
        done: (state) => state === "ready" || state === "failed",
        intervalMs: 3000,
        timeoutMs: 12 * 60 * 1000,
        cancelled: () => !pageAlive.current,
      });
      if (r.status === "done" && r.value === "ready") {
        await popupOrOffer("ProxMate IDE is ready.");
      } else if (r.status === "done") {
        toast.error("The IDE install didn't finish. Check the VM and try again.", {
          action: { label: "View install log", onClick: () => setIdeLogOpen(true) },
          duration: 12000,
        });
      } else if (r.status === "timeout") {
        toast.error("The IDE install is taking unusually long — check the VM and try again.");
      }
    } catch (err) {
      // The backend tags CPU-guardrail refusals so we can offer the right remedy
      // instead of a dead-end toast.
      const code = (err as { response?: { data?: { code?: string } } })?.response?.data?.code;
      if (code === "node_no_avx") {
        setIdeRelocatePrompt(true);
      } else if (code === "reboot_required") {
        toast.error(apiError(err), {
          action: { label: "Restart now", onClick: () => void action("restart", "restart") },
          duration: 12000,
        });
      } else {
        toast.error(apiError(err));
      }
    } finally {
      setIdeInstalling(false);
      load();
    }
  }

  // 'node_no_avx' escape hatch: the node's silicon can't run the IDE, so offer a
  // one-click server-picked move (stop → migrate → start), then retry the IDE.
  const [ideRelocatePrompt, setIdeRelocatePrompt] = useState(false);
  const [ideRelocating, setIdeRelocating] = useState(false);

  async function runIdeRelocate() {
    if (!vm) return;
    setIdeRelocating(true);
    try {
      const r = await api.post<{ target: string }>(`/ide/${vm.id}/relocate`, {});
      toast.info(`Moving ${vm.name} to a capable node (${r.data.target}) — it will shut down, move, and start again…`);
      const vmId = vm.id;
      const poll = await pollUntil<{ state: "none" | "running" | "done" | "failed"; error?: string }>({
        fetch: () =>
          api
            .get<{ state: "none" | "running" | "done" | "failed"; error?: string }>(`/ide/${vmId}/relocate-status`, {
              timeout: POLL_REQUEST_TIMEOUT_MS,
            })
            .then((x) => x.data)
            .catch(() => ({ state: "running" as const })),
        done: (st) => st.state !== "running",
        intervalMs: 5000,
        timeoutMs: 45 * 60 * 1000,
        cancelled: () => !pageAlive.current,
      });
      if (poll.status === "cancelled") return;
      if (poll.status === "timeout") {
        toast.error("The move is taking unusually long — check the VM's status.");
        return;
      }
      const st = poll.value;
      if (st.state === "done") {
        toast.success("Move complete — opening the IDE…");
        await load();
        await openIde();
        return;
      }
      if (st.state === "failed") {
        toast.error(st.error || "The move didn't finish. Check the VM and try again.");
        return;
      }
      toast.info("The move finished — open the IDE again.");
    } catch (err) {
      toast.error(apiError(err));
    } finally {
      setIdeRelocating(false);
      load();
    }
  }

  const ideBusy = ideInstalling || ideRelocating || vm?.ideState === "installing";
  // Cloud-init is still provisioning a freshly-deployed VM — the backend locks
  // destructive actions (409) until it settles; we mirror that in the UI.
  const deploying = vm?.deployState === "deploying";
  // A create answers as soon as its row exists; the machine is built and started
  // in the background, and the poll below follows it to running. Actions on it are
  // refused (409) until then.
  const creating = vm?.status === "creating";

  // Active tab, deep-linkable via ?tab= (e.g. /vms/abc?tab=backups). Kept in the
  // URL with replaceState so switching tabs never adds history entries.
  const [tab, setTabState] = useState<TabValue>(() => {
    if (typeof window === "undefined") return "overview";
    const t = new URLSearchParams(window.location.search).get("tab");
    return isTabValue(t) ? t : "overview";
  });
  const setTab = useCallback((t: TabValue) => {
    setTabState(t);
    const url = new URL(window.location.href);
    if (t === "overview") url.searchParams.delete("tab");
    else url.searchParams.set("tab", t);
    window.history.replaceState(null, "", url);
  }, []);

  const transitionRef = useRef<Transition>(null);
  const startRef = useRef(0);
  const mounted = useRef(true);
  const safety = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Set the optimistic transition + a safety timeout so it can never get stuck.
  const setTrans = useCallback((t: Transition) => {
    transitionRef.current = t;
    setTransition(t);
    if (t) { startRef.current = Date.now(); setElapsed(0); }
    if (safety.current) clearTimeout(safety.current);
    if (t) safety.current = setTimeout(() => { transitionRef.current = null; setTransition(null); }, 120_000);
  }, []);

  // Tick the elapsed-seconds counter while a transition is in flight, so you can
  // see how long a start/stop/reboot is taking.
  useEffect(() => {
    if (!transition) return;
    setElapsed(Math.floor((Date.now() - startRef.current) / 1000));
    const iv = setInterval(() => setElapsed(Math.floor((Date.now() - startRef.current) / 1000)), 1000);
    return () => clearInterval(iv);
  }, [transition]);

  // Last status seen, so a machine that disappears while creating isn't shown as a bad link.
  const lastStatus = useRef<string | null>(null);

  const fetchVm = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await api.get<VmDetail>(`/vms/${id}`, { signal, timeout: POLL_REQUEST_TIMEOUT_MS });
      if (!mounted.current) return;
      lastStatus.current = res.data.status;
      setVm(res.data);
      setError(null);
      // Clear the optimistic transition once the real status reaches its target.
      const t = transitionRef.current;
      const s = res.data.status;
      if (t === "starting" && s === "running") setTrans(null);
      else if (t === "stopping" && (s === "stopped" || s === "error")) setTrans(null);
    } catch (err) {
      if (!mounted.current) return;
      // A slow request that was abandoned is retried by the next poll.
      if (axios.isCancel(err) || (err instanceof AxiosError && err.code === "ECONNABORTED")) return;
      const missing =
        err instanceof AxiosError && err.response?.status === 404
          ? missingVmMessage(err.response.data as { error?: string; code?: string } | undefined, lastStatus.current)
          : null;
      setError(missing ?? apiError(err));
    }
  }, [id, setTrans]);
  // Callers (and the panels' change callbacks) refresh without a signal of their own.
  const load = useCallback(() => fetchVm(), [fetchVm]);

  // Live refresh: poll the VM so status, IP, uptime, and console-readiness update
  // on their own — no manual page refresh. Paused when the tab isn't visible. A
  // request slower than POLL_REQUEST_TIMEOUT_MS is abandoned, so it never holds
  // back the polls after it.
  useEffect(() => {
    mounted.current = true;
    const stop = startPoll({
      run: (signal) => fetchVm(signal),
      intervalMs: 2500,
      active: () => document.visibilityState === "visible",
    });
    return () => {
      mounted.current = false;
      stop();
      if (safety.current) clearTimeout(safety.current);
    };
  }, [fetchVm]);

  async function action(kind: "start" | "stop" | "restart", path: string) {
    setTrans(kind === "start" ? "starting" : kind === "stop" ? "stopping" : "restarting");
    try {
      await api.post(`/vms/${id}/${path}`);
      await load();
      // A reboot stays "running", so there's no clean completion signal — clear it shortly.
      if (kind === "restart") {
        setTimeout(() => {
          if (transitionRef.current === "restarting") setTrans(null);
        }, 8000);
      }
    } catch (err) {
      toast.error(apiError(err));
      setTrans(null);
    }
  }

  async function onDelete() {
    setPending("delete");
    try {
      await api.delete(`/vms/${id}`);
      toast.success("VM deleted.");
      router.push("/vms");
    } catch (err) {
      toast.error(apiError(err));
      setPending("delete-failed");
    }
  }

  async function onRename() {
    const trimmed = newName.trim();
    if (!trimmed) {
      toast.error("Give the VM a name.");
      return;
    }
    if (!/^[a-zA-Z0-9-]+$/.test(trimmed)) {
      toast.error("Use letters, numbers and hyphens only.");
      return;
    }
    setPending("rename");
    try {
      await api.patch(`/vms/${id}`, { name: trimmed });
      toast.success("VM renamed.");
      await load();
      setPending(null);
      setDialog(null);
    } catch (err) {
      toast.error(apiError(err));
      setPending(null);
    }
  }

  async function onConvert() {
    if (!tplName.trim()) {
      toast.error("Give the template a name.");
      return;
    }
    setPending("convert");
    try {
      await api.post(`/vms/${id}/convert-template`, { name: tplName.trim() });
      toast.success("Converted to a template — find it in the Template Store.");
      router.push("/templates");
    } catch (err) {
      toast.error(apiError(err));
      setPending(null);
    }
  }

  async function onDuplicate() {
    const trimmed = dupName.trim();
    if (!/^[a-zA-Z0-9-]+$/.test(trimmed)) {
      toast.error("Use letters, numbers and hyphens only.");
      return;
    }
    setPending("duplicate");
    try {
      const res = await api.post<{ id: string }>(`/vms/${id}/duplicate`, { name: trimmed });
      toast.success("Duplicated — opening the copy.");
      router.push(`/vms/${res.data.id}`);
    } catch (err) {
      toast.error(apiError(err));
      setPending(null);
    }
  }

  async function onCopy(label: string, value: string) {
    const ok = await copyText(value);
    if (ok) toast.success(`${label} copied.`);
    else toast.error("Couldn't copy — select the address and copy manually.");
  }

  if (error) {
    return (
      <div className="mx-auto max-w-5xl">
        <Button variant="ghost" render={<Link href="/vms" />} className="mb-4">
          <ArrowLeft /> Back to VMs
        </Button>
        <Card>
          <CardContent className="py-8 text-center text-sm text-destructive">{error}</CardContent>
        </Card>
      </div>
    );
  }

  if (!vm) {
    return (
      <div className="mx-auto max-w-5xl">
        <Skeleton className="mb-6 h-9 w-48" />
        <Skeleton className="mb-4 h-10 w-full max-w-md" />
        <Skeleton className="h-64" />
      </div>
    );
  }

  const acting = transition !== null;
  // While the VM is locked (IDE installing or cloud-init still deploying) the
  // backend rejects power/delete/migrate — disable those controls so the lock is
  // visible, not just a surprise 409 after a click.
  const busy = acting || ideBusy || deploying || creating || (pending !== null && pending !== "delete-failed");
  const running = vm.status === "running";
  const stopped = vm.status === "stopped" || vm.status === "error";
  // A held or errored machine can only be repaired or deleted: the backend refuses
  // start, console and IDE, so those controls are disabled (and the banner says why).
  const held = isVmHeld(vm);
  // Access: the API grants per-capability (share presets Viewer/Operator/Manager;
  // owner/admin hold everything) — the UI just hides what won't work.
  const caps = new Set(vm.caps ?? []);
  const canPower = caps.has("power");
  const canConsole = caps.has("console");
  // A Viewer share may watch the console but not type into it (the relay drops
  // its input); it gets a "View console" menu instead of the full one.
  const canViewConsole = !canConsole && caps.has("console_view");
  const canConfigure = caps.has("configure");
  // An admin-provisioned VM (deploy-for-tenant) is sized by the admin — the owning
  // tenant may operate it but not resize it (backend 403s too). Admins always can.
  const canResize = canConfigure && (isAdmin || !vm.adminManaged);
  // Rebuild wipes the admin's deployment (and template growth re-sizes the disk),
  // so it carries the same admin-only lock (backend 403s too).
  const canRebuild = isAdmin || !vm.adminManaged;
  const canBackups = caps.has("backups");
  const canIde = caps.has("ide");
  // Owner-exclusive surface (delete, rebuild, shares, migrate): never for shares.
  const isManager = vm.access === "owner" || vm.access === "admin" || isAdmin;
  const isViewer = vm.access === "viewer";
  // Containers (LXC) don't support the QEMU-only features: rebuild, convert to
  // template, live migration, extra data disks, and snapshots.
  const isLxc = vm.type === "lxc";
  // The IDE install log: the VM's owner, or an admin helping them (the server
  // enforces the same rule). QEMU only, like the IDE.
  const canReadIdeLog = !isLxc && canIde && (vm.access === "owner" || isAdmin);

  // Shares without the matching capability don't get the Backups / Settings tabs —
  // if a deep link asks for one anyway, land on Overview instead of an empty panel.
  const activeTab: TabValue =
    (tab === "backups" && !canBackups) || (tab === "settings" && !canConfigure) ? "overview" : tab;

  return (
    <div className="mx-auto max-w-5xl">
      <Button variant="ghost" render={<Link href="/vms" />} className="mb-4">
        <ArrowLeft /> Back to VMs
      </Button>

      {/* A machine still being built: the create runs in the background and this
          page follows it to running on its own. */}
      {creating && (
        <div className="mb-4 flex items-center gap-3 rounded-lg border border-primary/40 bg-primary/5 p-4 text-sm">
          <Loader2 className="size-5 shrink-0 animate-spin text-primary" />
          <div>
            <p className="font-medium">Creating this VM…</p>
            <p className="text-muted-foreground">
              ProxMate is building the machine and starting it. This page updates on its own when
              it&rsquo;s running — you can safely navigate away and come back.
            </p>
          </div>
        </div>
      )}

      {/* IDE install lock: while the IDE is provisioning, the VM's console / power /
          delete are blocked (backend-enforced) so nothing corrupts mid-install. */}
      {ideBusy && (
        <div className="mb-4 flex items-center gap-3 rounded-lg border border-primary/40 bg-primary/5 p-4 text-sm">
          <Loader2 className="size-5 shrink-0 animate-spin text-primary" />
          <div>
            <p className="font-medium">Installing the ProxMate IDE on this VM…</p>
            <p className="text-muted-foreground">
              This takes about a minute. The console, power, and delete actions are locked until it
              finishes — you can safely navigate away and come back.
            </p>
          </div>
        </div>
      )}

      {/* Cloud-init deploy lock: a freshly-deployed VM keeps provisioning after it
          boots. Power / delete / migrate are backend-locked until it settles. */}
      {deploying && !ideBusy && (
        <div className="mb-4 flex items-center gap-3 rounded-lg border border-primary/40 bg-primary/5 p-4 text-sm">
          <Loader2 className="size-5 shrink-0 animate-spin text-primary" />
          <div>
            <p className="font-medium">Finishing setup on this VM…</p>
            <p className="text-muted-foreground">
              Cloud-init is installing packages and configuring the guest. Power, delete, and migrate
              are locked until it&rsquo;s ready — this usually takes a minute or two. You can safely
              navigate away and come back.
            </p>
          </div>
        </div>
      )}

      <HoldBanner vm={vm} />

      {/* DigitalOcean-style header: identity + status on the left, the two things
          you reach for most — Console and Actions — pinned on the right. */}
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="font-heading text-2xl font-semibold tracking-tight">{vm.name}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
            <VmStatusBadge status={transition ?? vm.status} />
            {transition && (
              <span className="tabular-nums" title="Time in this transition">
                {elapsed}s
              </span>
            )}
            {isLxc && (
              <span className="rounded border px-1.5 py-0.5 text-[10px] font-medium">LXC</span>
            )}
            <AdminManagedBadge vm={vm} isAdmin={isAdmin} />
            {vm.hasPassthrough && (
              <span className="flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                <Cpu className="size-2.5" /> GPU/PCI
              </span>
            )}
            <span className="flex items-center gap-1">
              <Server className="size-3.5" />
              {vm.proxmoxNode}
            </span>
            <span className="flex items-center gap-1">
              <Hash className="size-3.5" />
              {vm.proxmoxVmId}
            </span>
            <span className="hidden max-w-56 items-center gap-1.5 sm:flex">
              <TemplateIcon os={vm.os} name={vm.os} className="size-3.5 shrink-0" />
              <span className="truncate" title={vm.os}>
                {vm.os}
              </span>
            </span>
          </div>
          <AdminManagedNote vm={vm} isAdmin={isAdmin} />
        </div>

        {(canConsole || canViewConsole || canPower || canConfigure) && (
          <div className="flex items-center gap-2">
            {canViewConsole && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="outline" disabled={!running || held}>
                    <Eye />
                    View console
                    <ChevronDown className="size-3.5 text-muted-foreground" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" className="min-w-56">
                <DropdownMenuItem onClick={() => router.push(`/vms/${vm.id}/console`)}>
                  <Terminal />
                  Graphical (view only)
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => router.push(`/vms/${vm.id}/console?mode=text`)}>
                  <SquareTerminal />
                  Text (view only)
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onClick={() =>
                    window.open(
                      `/console-popout/${vm.id}`,
                      `proxmate-console-${vm.id}`,
                      "popup,width=960,height=540",
                    )
                  }
                >
                  <PictureInPicture2 />
                  Pop out text console
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            )}

            {canConsole && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="outline" disabled={!running || acting || ideBusy || held}>
                    <Terminal />
                    Console
                    <ChevronDown className="size-3.5 text-muted-foreground" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" className="min-w-56">
                <DropdownMenuItem disabled={ideBusy} onClick={() => router.push(`/vms/${vm.id}/console`)}>
                  <Terminal />
                  Graphical (noVNC)
                </DropdownMenuItem>
                <DropdownMenuItem disabled={ideBusy} onClick={() => router.push(`/vms/${vm.id}/console?mode=text`)}>
                  <SquareTerminal />
                  Text — links, copy/paste
                </DropdownMenuItem>
                {/* The IDE opens only for the VM's owner (the server refuses
                    admins and sharees), so say so instead of offering a dead end. */}
                {ideCap?.available && canIde && vm.type !== "lxc" && isDesktop && vm.access !== "owner" && (
                  <DropdownMenuItem disabled>
                    <Code2 />
                    ProxMate IDE — owner only
                  </DropdownMenuItem>
                )}
                {ideCap?.available && canIde && vm.type !== "lxc" && isDesktop && vm.access === "owner" && (
                  <DropdownMenuItem
                    disabled={!running || ideBusy || held}
                    onClick={() => {
                      if (!isDesktop) return; // desktop-only feature (defense-in-depth)
                      openIde();
                    }}
                  >
                    {ideBusy ? <Loader2 className="animate-spin" /> : <Code2 />}
                    {vm.ideState === "ready"
                      ? "ProxMate IDE — code + AI"
                      : ideBusy
                        ? "Installing IDE…"
                        : "ProxMate IDE — install & open"}
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onClick={() =>
                    window.open(
                      `/console-popout/${vm.id}`,
                      `proxmate-console-${vm.id}`,
                      "popup,width=960,height=540",
                    )
                  }
                >
                  <PictureInPicture2 />
                  Pop out text console
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            )}

            {(canPower || canConfigure) && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button disabled={ideBusy}>
                    Actions
                    <ChevronDown className="size-3.5" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" className="min-w-52">
                {canPower && (
                <DropdownMenuGroup>
                  <DropdownMenuItem disabled={busy || running || held} onClick={() => action("start", "start")}>
                    <Play />
                    Start
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={busy || stopped} onClick={() => action("stop", "stop")}>
                    <Square />
                    Stop
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={busy || !running} onClick={() => action("restart", "restart")}>
                    <RotateCw />
                    Restart
                  </DropdownMenuItem>
                </DropdownMenuGroup>
                )}
                {canConfigure && (
                <>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuItem
                    disabled={busy}
                    onClick={() => {
                      setNewName(vm.name);
                      setDialog("rename");
                    }}
                  >
                    <Pencil />
                    Rename
                  </DropdownMenuItem>
                  {canResize && (
                    <DropdownMenuItem disabled={busy} onClick={() => setDialog("resize")}>
                      <Scaling />
                      Resize
                    </DropdownMenuItem>
                  )}
                  {/* Rebuild re-images the disk — owner/admin only, like Delete,
                      and admin-only on admin-managed VMs (same lock as resize). */}
                  {!isLxc && isManager && canRebuild && (
                    <DropdownMenuItem disabled={busy} onClick={() => setDialog("rebuild")}>
                      <RotateCcw />
                      Rebuild
                    </DropdownMenuItem>
                  )}
                  {!isLxc && (
                    <DropdownMenuItem
                      disabled={busy}
                      onClick={() => {
                        setDupName(`${vm.name}-copy`);
                        setDialog("duplicate");
                      }}
                    >
                      <Copy />
                      Duplicate
                    </DropdownMenuItem>
                  )}
                </DropdownMenuGroup>
                </>
                )}
                {isAdmin && !isLxc && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuGroup>
                      <DropdownMenuItem disabled={busy} onClick={() => setDialog("migrate")}>
                        <ArrowLeftRight />
                        Migrate to node
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={busy}
                        onClick={() => {
                          setTplName("");
                          setDialog("convert");
                        }}
                      >
                        <Package />
                        Save as template
                      </DropdownMenuItem>
                    </DropdownMenuGroup>
                  </>
                )}
                {/* Delete is owner/admin-only — shares never see it (API enforces too). */}
                {isManager && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" disabled={busy} onClick={() => setDialog("delete")}>
                      <Trash2 />
                      Delete…
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            )}
          </div>
        )}
      </div>

      {isViewer && (
        <Card className="mb-6 border-amber-500/40 bg-amber-500/5">
          <CardContent className="py-3 text-sm text-muted-foreground">
            You have <span className="font-medium text-foreground">viewer</span> access to this VM,
            shared by its owner. You can view its details and activity and watch its console, but not operate or change it.
          </CardContent>
        </Card>
      )}

      {!isViewer && vm.access !== "owner" && vm.access !== "admin" && (
        <Card className="mb-6">
          <CardContent className="py-3 text-sm text-muted-foreground">
            Shared with you as <span className="font-medium text-foreground">{vm.access}</span> — some
            actions are reserved for the owner.
          </CardContent>
        </Card>
      )}

      {vm.rescueBoot && (
        <Card className="mb-6 border-amber-500/40 bg-amber-500/5">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm text-muted-foreground">
            <span>
              <span className="font-medium text-foreground">Rescue mode</span> — this machine is booted
              from the rescue ISO. Repair it via the console, then exit rescue to boot from disk again.
            </span>
            {canConfigure && (
              <Button variant="outline" size="sm" onClick={() => setTab("settings")}>
                Manage in Settings
              </Button>
            )}
          </CardContent>
        </Card>
      )}

      {canReadIdeLog && (vm.ideState === "failed" || vm.ideState === "installing") && (
        <Card className={"mb-6 " + (vm.ideState === "failed" ? "border-destructive/40 bg-destructive/5" : "")}>
          <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm text-muted-foreground">
            <span>
              <span className="font-medium text-foreground">ProxMate IDE</span> —{" "}
              {vm.ideState !== "failed"
                ? "installing. You can follow the install log while it runs."
                : vm.ideFailReason === "unreachable"
                  ? "the IDE installed, but ProxMate can't reach it over the network. An admin needs to check the route and firewall between ProxMate and this VM."
                  : "the last install didn't finish. The install log usually says why."}
            </span>
            <Button variant="outline" size="sm" onClick={() => setIdeLogOpen(true)}>
              <ScrollText />
              View install log
            </Button>
          </CardContent>
        </Card>
      )}
      {canReadIdeLog && (
        <IdeLogDialog vmId={vm.id} vmName={vm.name} open={ideLogOpen} onOpenChange={setIdeLogOpen} />
      )}

      <Tabs value={activeTab} onValueChange={(v) => setTab(v as TabValue)}>
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="insights">Insights</TabsTrigger>
          {canBackups && <TabsTrigger value="backups">Backups &amp; Snapshots</TabsTrigger>}
          <TabsTrigger value="activity">Activity</TabsTrigger>
          {canConfigure && <TabsTrigger value="settings">Settings</TabsTrigger>}
        </TabsList>

        <TabsContent value="overview" className="pt-4">
          <div className="grid items-start gap-4 lg:grid-cols-5">
            <div className="grid gap-4 lg:col-span-3">
              <Card>
                <CardHeader>
                  <CardTitle>Live status</CardTitle>
                </CardHeader>
                <CardContent className="divide-y">
                  {vm.live ? (
                    <>
                      <DetailRow icon={Play} label="State" value={vm.live.status} />
                      <DetailRow
                        icon={Cpu}
                        label="CPU usage"
                        value={vm.live.cpu !== undefined ? `${(vm.live.cpu * 100).toFixed(1)}%` : "—"}
                      />
                      <DetailRow
                        icon={MemoryStick}
                        label="Memory used"
                        value={
                          vm.live.mem !== undefined
                            ? `${formatBytes(vm.live.mem)} / ${formatBytes(vm.live.maxmem)}`
                            : "—"
                        }
                      />
                      <DetailRow icon={RotateCw} label="Uptime" value={formatUptime(vm.live.uptime)} />
                    </>
                  ) : (
                    <p className="py-6 text-center text-sm text-muted-foreground">
                      Live status unavailable. The VM may be stopped or Proxmox is unreachable.
                    </p>
                  )}
                  <DetailRow icon={Hash} label="Created" value={formatDate(vm.createdAt)} />
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Configuration</CardTitle>
                </CardHeader>
                <CardContent className="divide-y">
                  <DetailRow icon={Cpu} label="vCPU" value={`${vm.cpu} cores`} />
                  <DetailRow icon={MemoryStick} label="Memory" value={formatRam(vm.ram)} />
                  <DetailRow icon={HardDrive} label="Disk" value={`${vm.storage} GB`} />
                  <div className="flex items-center justify-between gap-4 py-2.5 text-sm">
                    <span className="flex items-center gap-2 text-muted-foreground">
                      <Disc className="size-4" />
                      OS image
                    </span>
                    <span className="flex min-w-0 items-center gap-1.5 font-medium">
                      <TemplateIcon os={vm.os} name={vm.os} className="size-4 shrink-0" />
                      <span className="truncate" title={vm.os}>
                        {vm.os}
                      </span>
                    </span>
                  </div>
                </CardContent>
              </Card>

              {canConfigure && <NotesCard vmId={vm.id} initial={vm.description} onSaved={load} />}
            </div>

            <div className="grid gap-4 lg:col-span-2">
              <Card>
                <CardHeader>
                  <CardTitle>Connection details</CardTitle>
                </CardHeader>
                <CardContent className="divide-y">
                  <div className="flex items-center justify-between gap-4 py-2.5 text-sm">
                    <span className="flex items-center gap-2 text-muted-foreground">
                      <Network className="size-4" />
                      IP address
                    </span>
                    <span className="flex items-center gap-1 font-medium">
                      {vm.ipAddress ?? "—"}
                      {vm.ipAddress && (
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          onClick={() => onCopy("IP address", vm.ipAddress!)}
                          title="Copy IP address"
                          aria-label="Copy IP address"
                        >
                          <Copy />
                        </Button>
                      )}
                    </span>
                  </div>
                  {vm.tailscaleIp && (
                    <div className="flex items-center justify-between gap-4 py-2.5 text-sm">
                      <span
                        className="flex items-center gap-2 text-muted-foreground"
                        title="Tailscale is running inside this machine — reach it at this address from any device on your tailnet."
                      >
                        <SiTailscale className="size-4" />
                        Tailscale IP
                      </span>
                      <span className="flex items-center gap-1 font-medium">
                        {vm.tailscaleIp}
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          onClick={() => onCopy("Tailscale IP", vm.tailscaleIp!)}
                          title="Copy Tailscale IP"
                          aria-label="Copy Tailscale IP"
                        >
                          <Copy />
                        </Button>
                      </span>
                    </div>
                  )}
                  <DetailRow icon={Server} label="Node" value={vm.proxmoxNode} />
                  <DetailRow icon={Hash} label="VMID" value={vm.proxmoxVmId} />
                </CardContent>
              </Card>

              {canBackups && (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2 text-sm">
                      <Archive className="size-4 text-muted-foreground" />
                      Backups
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-sm text-muted-foreground">
                      Weekly MateStates backups with rolling retention
                      {!isLxc ? ", plus instant snapshots for quick restore points" : ""}.
                    </p>
                    <Button variant="outline" size="sm" className="mt-3" onClick={() => setTab("backups")}>
                      Manage backups
                    </Button>
                  </CardContent>
                </Card>
              )}

              {isManager && <ProjectCard vmId={vm.id} tags={vm.tags} onSaved={load} />}

              {canConfigure && <TagsCard vmId={vm.id} initial={vm.tags} onSaved={load} />}

              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-sm">
                    <Lightbulb className="size-4 text-amber-500" />
                    Optimization tips
                  </CardTitle>
                </CardHeader>
                <CardContent className="grid gap-1.5 text-sm text-muted-foreground">
                  {isLxc ? (
                    <p>
                      <span className="font-medium text-foreground">Lightweight by design</span> — this is an
                      LXC container: it shares the host kernel, boots in seconds, and reports its IP and stats
                      without a guest agent. Live migration, extra data disks, and snapshots aren&apos;t
                      available for containers.
                    </p>
                  ) : (
                    <>
                      <p>
                        <span className="font-medium text-foreground">VirtIO is already configured</span> —
                        this VM uses a VirtIO SCSI disk and VirtIO network for max throughput.
                      </p>
                      <p>
                        <span className="font-medium text-foreground">Install the guest agent</span> so memory
                        stats and clean shutdown work. Inside the VM (Debian/Ubuntu):{" "}
                        <code className="rounded bg-muted px-1 py-0.5 text-xs">
                          sudo apt update &amp;&amp; sudo apt install qemu-guest-agent
                        </code>
                      </p>
                    </>
                  )}
                  <p>
                    <span className="font-medium text-foreground">Reach it from outside ProxMate</span> —
                    use{" "}
                    <Link href="/help" className="text-primary underline-offset-4 hover:underline">
                      Tailscale (private SSH) or Cloudflare Tunnel (public web)
                    </Link>
                    . Don&apos;t ask for port forwarding — it isn&apos;t allowed on this cluster.
                  </p>
                </CardContent>
              </Card>
            </div>
          </div>
        </TabsContent>

        <TabsContent value="insights" className="pt-4">
          <MetricsCard vmId={vm.id} tall />
          <p className="mt-3 text-xs text-muted-foreground">
            Live ticks every second (rolling two-minute window, zoomed to the activity); Day and Week
            come from Proxmox&apos;s metric store and fill in as the VM keeps running.
          </p>
        </TabsContent>

        {canBackups && (
          <TabsContent value="backups">
            <MateStatesPanel vmId={vm.id} vmName={vm.name} />
            <BackupPolicyPanel vmId={vm.id} />
            {!isLxc && <SnapshotsPanel vmId={vm.id} vmName={vm.name} />}
          </TabsContent>
        )}

        <TabsContent value="activity" className="pt-4">
          <ActivityCard vmId={vm.id} />
        </TabsContent>

        {canConfigure && (
          <TabsContent value="settings">
            <Card className="mt-4">
              <CardHeader>
                <CardTitle className="text-sm">General</CardTitle>
              </CardHeader>
              <CardContent className="divide-y">
                <SettingRow
                  title="Name"
                  description={
                    <>
                      <span className="font-medium text-foreground">{vm.name}</span> — shown here and on
                      Proxmox.
                    </>
                  }
                  action={
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setNewName(vm.name);
                        setDialog("rename");
                      }}
                    >
                      <Pencil />
                      Rename
                    </Button>
                  }
                />
                <SettingRow
                  title="Size"
                  description={`${vm.cpu} vCPU · ${formatRam(vm.ram)} · ${vm.storage} GB disk. Disk can only grow.`}
                  action={
                    <Button variant="outline" disabled={busy} onClick={() => setDialog("resize")}>
                      <Scaling />
                      Resize
                    </Button>
                  }
                />
              </CardContent>
            </Card>

            <PowerSchedulePanel vmId={vm.id} />

            {!isLxc && <DisksPanel vmId={vm.id} onChanged={load} readOnly={!canResize} />}

            {!isLxc && (
              <PassthroughPanel
                vmId={vm.id}
                vmName={vm.name}
                isAdmin={isAdmin}
                canWrite={isManager}
                onChanged={load}
              />
            )}

            <AlertsPanel vmId={vm.id} canWrite={canConfigure} />

            {!isLxc && <RecoveryPanel vm={vm} busy={busy} onChanged={load} />}
            {isLxc && (
              <p className="mt-4 text-xs text-muted-foreground">
                Password reset, SSH-key add and file push go through the QEMU guest agent, so containers
                don&apos;t offer them.
              </p>
            )}

            {isManager && <SharePanel vmId={vm.id} />}

            {isAdmin && !isLxc && (
              <Card className="mt-4">
                <CardHeader>
                  <CardTitle className="text-sm">Admin</CardTitle>
                </CardHeader>
                <CardContent className="divide-y">
                  <SettingRow
                    title="Migrate to another node"
                    description={`Currently on ${vm.proxmoxNode}. Live for a running VM; cross-architecture moves are blocked.`}
                    action={
                      <Button variant="outline" disabled={busy} onClick={() => setDialog("migrate")}>
                        <ArrowLeftRight />
                        Migrate
                      </Button>
                    }
                  />
                  <SettingRow
                    title="Save as template"
                    description="Stop this VM and convert it into a reusable Template Store image."
                    action={
                      <Button
                        variant="outline"
                        disabled={busy}
                        onClick={() => {
                          setTplName("");
                          setDialog("convert");
                        }}
                      >
                        <Package />
                        Convert
                      </Button>
                    }
                  />
                </CardContent>
              </Card>
            )}

            <Card className="mt-4 border-destructive/40">
              <CardHeader>
                <CardTitle className="text-sm text-destructive">Danger zone</CardTitle>
              </CardHeader>
              <CardContent className="divide-y">
                {!isLxc && canRebuild && (
                  <SettingRow
                    title="Rebuild"
                    description="Re-image from a fresh ISO or template. Keeps name and resources — erases the current disk."
                    action={
                      <Button variant="outline" disabled={busy} onClick={() => setDialog("rebuild")}>
                        <RotateCcw />
                        Rebuild
                      </Button>
                    }
                  />
                )}
                <SettingRow
                  title={isLxc ? "Delete container" : "Delete VM"}
                  description="Permanently destroy it and its disk on Proxmox. This cannot be undone."
                  action={
                    <Button variant="destructive" disabled={busy} onClick={() => setDialog("delete")}>
                      <Trash2 />
                      Delete
                    </Button>
                  }
                />
              </CardContent>
            </Card>
          </TabsContent>
        )}
      </Tabs>

      {/* ── Dialogs (opened from the Actions menu and the Settings tab) ───────── */}

      <AlertDialog open={dialog === "rename"} onOpenChange={(o: boolean) => setDialog(o ? "rename" : null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Rename {vm.name}</AlertDialogTitle>
            <AlertDialogDescription>
              Changes the VM&apos;s name here and on Proxmox. Letters, numbers and hyphens only.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <FormField label="New name" htmlFor="newName">
            <Input
              id="newName"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="e.g. web-server-02"
            />
          </FormField>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={onRename} disabled={pending === "rename"}>
              {pending === "rename" ? <Loader2 className="animate-spin" /> : <Pencil />}
              Rename
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <ResizeDialog
        vm={vm}
        isAdmin={isAdmin}
        open={dialog === "resize"}
        onOpenChange={(o) => setDialog(o ? "resize" : null)}
        onResized={load}
      />

      {!isLxc && (
        <RebuildDialog
          vm={vm}
          open={dialog === "rebuild"}
          onOpenChange={(o) => setDialog(o ? "rebuild" : null)}
          onRebuilt={load}
        />
      )}

      {isAdmin && !isLxc && (
        <MigrateDialog
          vmId={vm.id}
          currentNode={vm.proxmoxNode}
          running={running}
          open={dialog === "migrate"}
          onOpenChange={(o) => setDialog(o ? "migrate" : null)}
          onDone={load}
        />
      )}

      {/* IDE relocate offer — this node's CPU can't run the IDE (no AVX). */}
      <AlertDialog open={ideRelocatePrompt} onOpenChange={setIdeRelocatePrompt}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Move {vm.name} to a capable node?</AlertDialogTitle>
            <AlertDialogDescription>
              This node&apos;s CPU doesn&apos;t support AVX, which the ProxMate IDE&apos;s AI agent
              needs — no reboot can add it. ProxMate can move this VM to a node that supports it:
              the VM will <span className="font-medium text-foreground">shut down, move, and start
              again</span> (usually a few minutes), then the IDE will open automatically.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Not now</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setIdeRelocatePrompt(false);
                void runIdeRelocate();
              }}
            >
              Move &amp; open the IDE
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={dialog === "duplicate"} onOpenChange={(o: boolean) => setDialog(o ? "duplicate" : null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Duplicate {vm.name}</AlertDialogTitle>
            <AlertDialogDescription>
              Makes a full, independent copy — same size, OS, disk contents and tags — as a brand-new
              machine you own. The source must be{" "}
              <span className="font-medium text-foreground">stopped</span> first, and the copy counts
              against your quota. It boots on its own once ready.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <FormField label="New machine name" htmlFor="dupName">
            <Input
              id="dupName"
              value={dupName}
              onChange={(e) => setDupName(e.target.value)}
              placeholder="e.g. web-server-02"
            />
          </FormField>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={onDuplicate} disabled={pending === "duplicate" || !dupName.trim()}>
              {pending === "duplicate" ? <Loader2 className="animate-spin" /> : <Copy />}
              Duplicate
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={dialog === "convert"} onOpenChange={(o: boolean) => setDialog(o ? "convert" : null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Convert to a template</AlertDialogTitle>
            <AlertDialogDescription>
              This stops {vm.name} and converts it into a reusable, shareable template on
              Proxmox. It will no longer appear as a VM. Best on a minimal, configured build.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <FormField label="Template name" htmlFor="tplName">
            <Input
              id="tplName"
              value={tplName}
              onChange={(e) => setTplName(e.target.value)}
              placeholder="e.g. Debian 12 base"
            />
          </FormField>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={onConvert} disabled={pending === "convert"}>
              {pending === "convert" ? <Loader2 className="animate-spin" /> : <Package />}
              Convert
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={dialog === "delete"}
        onOpenChange={(o: boolean) => {
          setDialog(o ? "delete" : null);
          if (!o) setDeleteText("");
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {vm.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This <span className="font-semibold text-foreground">permanently destroys</span> the{" "}
              {isLxc ? "container" : "VM"} and its disk on Proxmox —{" "}
              <span className="font-semibold text-foreground">it can never be brought back</span>. Its
              backups and snapshots are removed with it, so if there&apos;s anything on this machine
              you want to keep, save it first (see the{" "}
              <button
                type="button"
                className="font-medium text-primary underline-offset-4 hover:underline"
                onClick={() => {
                  setDialog(null);
                  setDeleteText("");
                  setTab("backups");
                }}
              >
                Backups &amp; Snapshots
              </button>{" "}
              tab).
            </AlertDialogDescription>
          </AlertDialogHeader>
          <FormField label={`Type "${vm.name}" to confirm`} htmlFor="deleteConfirm">
            <Input
              id="deleteConfirm"
              autoFocus
              value={deleteText}
              onChange={(e) => setDeleteText(e.target.value)}
              placeholder={vm.name}
              autoComplete="off"
              spellCheck={false}
            />
          </FormField>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={onDelete}
              disabled={pending === "delete" || deleteText.trim() !== vm.name}
            >
              {pending === "delete" ? <Loader2 className="animate-spin" /> : <Trash2 />}
              Delete {isLxc ? "container" : "VM"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
