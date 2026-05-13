import { useEffect, useMemo, useState } from "react";
import { Bug, Search, RefreshCw, ExternalLink, CheckCircle2, MinusCircle } from "lucide-react";
import { DashboardLayout } from "@/components/DashboardLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

const API_BASE = (import.meta.env.VITE_API_BASE || "/api").replace(/\/$/, "");

type Severity = "critical" | "high" | "medium" | "low";
type BugStatus = "open" | "resolved" | "ignored";

type BugRow = {
  id: number;
  site_id: number;
  signature: string;
  kind: string;
  title: string;
  url: string | null;
  severity: Severity;
  severity_weight: number;
  impact_weight: number;
  occurrences: number;
  priority_score: number;
  status: BugStatus;
  first_seen_run_id: number | null;
  last_seen_run_id: number | null;
  detail: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  sites?: { base_url: string; name: string | null };
};

const SEVERITY_STYLE: Record<Severity, string> = {
  critical: "bg-destructive text-destructive-foreground",
  high: "bg-destructive/15 text-destructive border-destructive/30",
  medium: "bg-warning/15 text-warning border-warning/30",
  low: "bg-muted text-muted-foreground",
};

const KIND_LABEL: Record<string, string> = {
  form: "Form",
  workflow: "Workflow",
  button: "Button",
  link: "Link",
  perf: "Performance",
  responsive: "Responsive",
};

export default function BugPrioritization() {
  const [bugs, setBugs] = useState<BugRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<string>("open");
  const [severityFilter, setSeverityFilter] = useState<string>("all");
  const [kindFilter, setKindFilter] = useState<string>("all");
  const [search, setSearch] = useState("");

  const fetchBugs = async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (statusFilter) params.set("status", statusFilter);
      if (severityFilter !== "all") params.set("severity", severityFilter);
      if (kindFilter !== "all") params.set("kind", kindFilter);
      const resp = await fetch(`${API_BASE}/bugs?${params.toString()}`);
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || "Failed to load bugs");
      setBugs(data.bugs || []);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchBugs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter, severityFilter, kindFilter]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return bugs;
    return bugs.filter(
      (b) =>
        b.title.toLowerCase().includes(q) ||
        b.url?.toLowerCase().includes(q) ||
        b.sites?.base_url.toLowerCase().includes(q)
    );
  }, [bugs, search]);

  const stats = useMemo(() => {
    const c = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const b of filtered) c[b.severity]++;
    return c;
  }, [filtered]);

  const actOn = async (id: number, action: "resolve" | "ignore") => {
    try {
      const resp = await fetch(`${API_BASE}/bugs/${id}/${action}`, { method: "POST" });
      if (!resp.ok) throw new Error("Action failed");
      await fetchBugs();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <DashboardLayout>
      <div className="p-8 space-y-6 animate-fade-in">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold mb-2 flex items-center gap-3">
              <Bug className="h-8 w-8 text-primary" />
              Bug Prioritization
            </h1>
            <p className="text-muted-foreground">
              Failures from your tracked runs, ranked by severity × business impact × frequency.
            </p>
          </div>
          <Button variant="outline" onClick={fetchBugs}>
            <RefreshCw className="h-4 w-4" /> Refresh
          </Button>
        </div>

        {/* Severity counters */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {(["critical", "high", "medium", "low"] as Severity[]).map((s) => (
            <Card key={s} className="shadow-elegant border-border">
              <CardContent className="pt-6">
                <div
                  className={`text-3xl font-bold ${
                    s === "critical"
                      ? "text-destructive"
                      : s === "high"
                      ? "text-destructive/80"
                      : s === "medium"
                      ? "text-warning"
                      : "text-muted-foreground"
                  }`}
                >
                  {stats[s]}
                </div>
                <div className="text-sm text-muted-foreground capitalize">{s}</div>
              </CardContent>
            </Card>
          ))}
        </div>

        {/* Filters */}
        <Card className="shadow-elegant border-border">
          <CardContent className="pt-6 flex flex-wrap items-center gap-3">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder="Search title, URL, site..."
                className="pl-9"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger className="w-[140px]"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="open">Open</SelectItem>
                <SelectItem value="resolved">Resolved</SelectItem>
                <SelectItem value="ignored">Ignored</SelectItem>
                <SelectItem value="all">All statuses</SelectItem>
              </SelectContent>
            </Select>
            <Select value={severityFilter} onValueChange={setSeverityFilter}>
              <SelectTrigger className="w-[160px]"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All severities</SelectItem>
                <SelectItem value="critical">Critical</SelectItem>
                <SelectItem value="high">High</SelectItem>
                <SelectItem value="medium">Medium</SelectItem>
                <SelectItem value="low">Low</SelectItem>
              </SelectContent>
            </Select>
            <Select value={kindFilter} onValueChange={setKindFilter}>
              <SelectTrigger className="w-[150px]"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All kinds</SelectItem>
                <SelectItem value="form">Forms</SelectItem>
                <SelectItem value="workflow">Workflows</SelectItem>
                <SelectItem value="button">Buttons</SelectItem>
                <SelectItem value="link">Links</SelectItem>
                <SelectItem value="perf">Performance</SelectItem>
                <SelectItem value="responsive">Responsive</SelectItem>
              </SelectContent>
            </Select>
          </CardContent>
        </Card>

        {error && (
          <div className="text-sm text-destructive bg-destructive/10 p-3 rounded-lg">{error}</div>
        )}

        {/* Table */}
        <Card className="shadow-elegant border-border">
          <CardHeader>
            <CardTitle className="text-base">
              {loading ? "Loading…" : `${filtered.length} bug${filtered.length === 1 ? "" : "s"}`}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[110px]">Severity</TableHead>
                  <TableHead className="w-[100px]">Kind</TableHead>
                  <TableHead>Title</TableHead>
                  <TableHead className="w-[80px] text-right">Score</TableHead>
                  <TableHead className="w-[80px] text-right">Seen</TableHead>
                  <TableHead className="w-[180px] text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.length === 0 && !loading && (
                  <TableRow>
                    <TableCell colSpan={6} className="text-center text-muted-foreground py-8">
                      No bugs match your filters. Run a tracked test to populate this.
                    </TableCell>
                  </TableRow>
                )}
                {filtered.map((b) => (
                  <TableRow key={b.id}>
                    <TableCell>
                      <Badge className={`capitalize ${SEVERITY_STYLE[b.severity]}`}>
                        {b.severity}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline">{KIND_LABEL[b.kind] || b.kind}</Badge>
                    </TableCell>
                    <TableCell>
                      <div className="space-y-1 min-w-0">
                        <div className="font-medium truncate">{b.title}</div>
                        {b.url && (
                          <a
                            href={b.url}
                            target="_blank"
                            rel="noreferrer"
                            className="text-xs text-muted-foreground hover:underline inline-flex items-center gap-1 truncate max-w-[420px]"
                          >
                            {b.url} <ExternalLink className="h-3 w-3 shrink-0" />
                          </a>
                        )}
                        {typeof b.detail?.reason === "string" && (
                          <div className="text-xs text-muted-foreground italic truncate max-w-[420px]">
                            {String(b.detail.reason)}
                          </div>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="text-right font-mono">{b.priority_score}</TableCell>
                    <TableCell className="text-right">{b.occurrences}×</TableCell>
                    <TableCell className="text-right space-x-1">
                      {b.status === "open" && (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => actOn(b.id, "resolve")}
                          >
                            <CheckCircle2 className="h-4 w-4" />
                            Resolve
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => actOn(b.id, "ignore")}
                          >
                            <MinusCircle className="h-4 w-4" />
                            Ignore
                          </Button>
                        </>
                      )}
                      {b.status !== "open" && (
                        <Badge variant="outline" className="capitalize">{b.status}</Badge>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </DashboardLayout>
  );
}
