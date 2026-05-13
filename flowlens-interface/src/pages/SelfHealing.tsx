import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  AlertTriangle,
  CheckCircle2,
  Wrench,
  Plus,
  Minus,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { DashboardLayout } from "@/components/DashboardLayout";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const API_BASE = (import.meta.env.VITE_API_BASE || "/api").replace(/\/$/, "");

type RunSummary = {
  id: number;
  site_id: number;
  started_at: string;
  finished_at: string | null;
  status: string;
  summary: {
    forms?: { passed: number; failed: number; inconclusive: number; errors: number };
    buttons?: { tested: number; passed: number; failed: number; errors: number };
    workflows?: { discovered: number; executed: number; passed: number; failed: number };
    links?: { working: number; broken: number; redirected: number; errors: number };
    perf?: { tested: number; good: number; needsImprovement: number; poor: number };
    responsive?: { tested: number; passed: number; warnings: number; failed: number };
    changes?: {
      total: number;
      regressed: number;
      fixed: number;
      structural: number;
      new: number;
      gone: number;
    };
  };
  sites?: { base_url: string; name: string | null };
};

type Entity = {
  id: number;
  kind: string;
  key: string;
  url: string | null;
  label: string | null;
};

type Change = {
  id: number;
  run_id: number;
  entity_id: number;
  change_type: string;
  detail: Record<string, unknown>;
  created_at: string;
  entities: Entity;
};

type GroupedChanges = {
  regressed: Change[];
  fixed: Change[];
  structural: Change[];
  new: Change[];
  gone: Change[];
};

const EMPTY_GROUP: GroupedChanges = {
  regressed: [],
  fixed: [],
  structural: [],
  new: [],
  gone: [],
};

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function ChangeRow({ change }: { change: Change }) {
  const e = change.entities;
  const detail = change.detail || {};

  let description: React.ReactNode = null;
  switch (change.change_type) {
    case "regressed":
      description = (
        <span>
          Was passing, now <b>{String(detail.to || "failing")}</b>
          {detail.reason ? ` — ${String(detail.reason)}` : ""}
        </span>
      );
      break;
    case "fixed":
      description = (
        <span>
          Was {String(detail.from || "failing")}, now <b>passing</b>
        </span>
      );
      break;
    case "selector_changed": {
      const changes =
        (detail.changes as { field: string; before: string; after: string }[]) || [];
      description = (
        <div className="space-y-1">
          {changes.slice(0, 3).map((c, i) => (
            <div key={i} className="text-xs font-mono">
              <span className="text-muted-foreground">{c.field}: </span>
              <span className="line-through text-destructive/70">{c.before}</span>
              {" → "}
              <span className="text-success">{c.after}</span>
            </div>
          ))}
        </div>
      );
      break;
    }
    case "fields_added":
      description = <span>Added fields: {(detail.fields as string[])?.join(", ")}</span>;
      break;
    case "fields_removed":
      description = <span>Removed fields: {(detail.fields as string[])?.join(", ")}</span>;
      break;
    case "submit_changed":
      description = (
        <span>
          Submit selector changed:{" "}
          <span className="font-mono text-xs">
            {String(detail.before)} → {String(detail.after)}
          </span>
        </span>
      );
      break;
    case "new":
      description = <span>First time seen — {String(detail.status || "")}</span>;
      break;
    case "gone":
      description = (
        <span>Not found in this run (was {String(detail.lastStatus || "—")})</span>
      );
      break;
    default:
      description = <span>{JSON.stringify(detail)}</span>;
  }

  return (
    <div className="border border-border rounded-lg p-4 space-y-2 bg-background">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="font-medium truncate">{e?.label || e?.url || `Entity #${e?.id}`}</div>
          {e?.url && (
            <a
              href={e.url}
              target="_blank"
              rel="noreferrer"
              className="text-xs text-muted-foreground hover:underline truncate block"
            >
              {e.url}
            </a>
          )}
        </div>
        <Badge variant="outline" className="capitalize shrink-0">
          {e?.kind}
        </Badge>
      </div>
      <div className="text-sm">{description}</div>
    </div>
  );
}

function Section({
  title,
  icon,
  color,
  changes,
  emptyText,
}: {
  title: string;
  icon: React.ReactNode;
  color: string;
  changes: Change[];
  emptyText: string;
}) {
  return (
    <Card className="shadow-elegant border-border">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <span className={color}>{icon}</span>
          {title}
          <Badge variant="outline">{changes.length}</Badge>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {changes.length === 0 ? (
          <p className="text-sm text-muted-foreground">{emptyText}</p>
        ) : (
          changes.map((c) => <ChangeRow key={c.id} change={c} />)
        )}
      </CardContent>
    </Card>
  );
}

export default function SelfHealing() {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialRunId = searchParams.get("runId");
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(initialRunId);
  const [changes, setChanges] = useState<GroupedChanges>(EMPTY_GROUP);
  const [runDetails, setRunDetails] = useState<RunSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchRuns = async () => {
    try {
      const resp = await fetch(`${API_BASE}/runs`);
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || "Failed to load runs");
      setRuns(data.runs || []);
      if (!selectedRunId && data.runs?.[0]?.id) {
        setSelectedRunId(String(data.runs[0].id));
      }
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const fetchChanges = async (runId: string) => {
    setLoading(true);
    setError(null);
    try {
      const [changesResp, runResp] = await Promise.all([
        fetch(`${API_BASE}/runs/${runId}/changes`),
        fetch(`${API_BASE}/runs/${runId}`),
      ]);
      const changesData = await changesResp.json();
      const runData = await runResp.json();
      if (!changesResp.ok) throw new Error(changesData?.error || "Failed to load changes");
      setChanges({ ...EMPTY_GROUP, ...changesData });
      setRunDetails(runData);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchRuns();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (selectedRunId) {
      fetchChanges(selectedRunId);
      setSearchParams({ runId: selectedRunId });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedRunId]);

  const totals = useMemo(
    () => ({
      regressed: changes.regressed.length,
      fixed: changes.fixed.length,
      structural: changes.structural.length,
      new: changes.new.length,
      gone: changes.gone.length,
    }),
    [changes]
  );

  return (
    <DashboardLayout>
      <div className="p-8 space-y-6 animate-fade-in">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold mb-2 flex items-center gap-3">
              <Wrench className="h-8 w-8 text-primary" />
              Changes & Self-Healing
            </h1>
            <p className="text-muted-foreground">
              What changed since the last tracked run — regressions, fixes, and structural drift.
            </p>
          </div>
          <Button
            variant="outline"
            onClick={() => {
              fetchRuns();
              if (selectedRunId) fetchChanges(selectedRunId);
            }}
          >
            <RefreshCw className="h-4 w-4" />
            Refresh
          </Button>
        </div>

        {/* Run picker */}
        <Card className="shadow-elegant border-border">
          <CardContent className="pt-6 flex items-center gap-4 flex-wrap">
            <div className="flex-1 min-w-[300px]">
              <Select
                value={selectedRunId || ""}
                onValueChange={(v) => setSelectedRunId(v)}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Select a run" />
                </SelectTrigger>
                <SelectContent>
                  {runs.map((r) => (
                    <SelectItem key={r.id} value={String(r.id)}>
                      #{r.id} · {r.sites?.base_url || "—"} · {timeAgo(r.started_at)} · {r.status}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {runDetails?.summary && (
              <div className="flex items-center gap-2 text-xs flex-wrap">
                {runDetails.summary.forms && (
                  <Badge variant="outline">
                    Forms: {runDetails.summary.forms.passed}✓ / {runDetails.summary.forms.failed}✗
                  </Badge>
                )}
                {runDetails.summary.buttons && runDetails.summary.buttons.tested > 0 && (
                  <Badge variant="outline">
                    Buttons: {runDetails.summary.buttons.passed}✓ / {runDetails.summary.buttons.failed}✗
                  </Badge>
                )}
                {runDetails.summary.workflows && runDetails.summary.workflows.executed > 0 && (
                  <Badge variant="outline">
                    Workflows: {runDetails.summary.workflows.passed}✓ / {runDetails.summary.workflows.failed}✗
                  </Badge>
                )}
                {runDetails.summary.links && (
                  <Badge variant="outline">
                    Links: {runDetails.summary.links.working}✓ / {runDetails.summary.links.broken}✗
                  </Badge>
                )}
                {runDetails.summary.perf && runDetails.summary.perf.tested > 0 && (
                  <Badge variant="outline">
                    Perf: {runDetails.summary.perf.good} good / {runDetails.summary.perf.poor} poor
                  </Badge>
                )}
                {runDetails.summary.responsive && runDetails.summary.responsive.tested > 0 && (
                  <Badge variant="outline">
                    Responsive: {runDetails.summary.responsive.passed}✓ / {runDetails.summary.responsive.failed}✗
                  </Badge>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        {error && (
          <div className="text-sm text-destructive bg-destructive/10 p-3 rounded-lg">{error}</div>
        )}

        {loading ? (
          <div className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading changes…
          </div>
        ) : (
          <>
            {/* Counters */}
            <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
              {[
                { label: "Regressed", value: totals.regressed, color: "text-destructive" },
                { label: "Fixed", value: totals.fixed, color: "text-success" },
                { label: "Structural", value: totals.structural, color: "text-warning" },
                { label: "New", value: totals.new, color: "text-primary" },
                { label: "Gone", value: totals.gone, color: "text-muted-foreground" },
              ].map((s) => (
                <Card key={s.label} className="shadow-elegant border-border">
                  <CardContent className="pt-6">
                    <div className={`text-3xl font-bold ${s.color}`}>{s.value}</div>
                    <div className="text-sm text-muted-foreground">{s.label}</div>
                  </CardContent>
                </Card>
              ))}
            </div>

            {/* Sections */}
            <div className="grid lg:grid-cols-2 gap-6">
              <Section
                title="Regressed"
                icon={<AlertTriangle className="h-5 w-5" />}
                color="text-destructive"
                changes={changes.regressed}
                emptyText="Nothing broke since the previous run."
              />
              <Section
                title="Fixed"
                icon={<CheckCircle2 className="h-5 w-5" />}
                color="text-success"
                changes={changes.fixed}
                emptyText="Nothing newly passing."
              />
              <Section
                title="Structural changes"
                icon={<Wrench className="h-5 w-5" />}
                color="text-warning"
                changes={changes.structural}
                emptyText="No selector or field drift detected."
              />
              <Section
                title="New entities"
                icon={<Plus className="h-5 w-5" />}
                color="text-primary"
                changes={changes.new}
                emptyText="No new pages or forms discovered."
              />
              {changes.gone.length > 0 && (
                <Section
                  title="Gone"
                  icon={<Minus className="h-5 w-5" />}
                  color="text-muted-foreground"
                  changes={changes.gone}
                  emptyText="Nothing disappeared."
                />
              )}
            </div>
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
