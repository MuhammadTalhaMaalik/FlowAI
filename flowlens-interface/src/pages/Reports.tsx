import { useEffect, useState } from "react";
import { BarChart3, FileDown, FileText, FileSpreadsheet, ExternalLink, RefreshCw, Loader2 } from "lucide-react";
import { DashboardLayout } from "@/components/DashboardLayout";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

const API_BASE = (import.meta.env.VITE_API_BASE || "/api").replace(/\/$/, "");

type RunListEntry = {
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
    changes?: { total: number; regressed: number; fixed: number; structural: number; new: number; gone: number };
    bugs?: { open: number; resolved: number };
  };
  sites?: { base_url: string; name: string | null };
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

function fmtDuration(start: string, end: string | null): string {
  if (!end) return "—";
  const ms = new Date(end).getTime() - new Date(start).getTime();
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function downloadUrl(runId: number, fmt: "pdf" | "csv") {
  return `${API_BASE}/runs/${runId}/report.${fmt}`;
}

export default function Reports() {
  const [runs, setRuns] = useState<RunListEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pdfLoadingId, setPdfLoadingId] = useState<number | null>(null);

  const fetchRuns = async () => {
    setLoading(true);
    setError(null);
    try {
      const resp = await fetch(`${API_BASE}/runs`);
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || "Failed to load runs");
      setRuns(data.runs || []);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchRuns();
  }, []);

  const exportPdf = async (runId: number) => {
    setPdfLoadingId(runId);
    try {
      const resp = await fetch(downloadUrl(runId, "pdf"));
      if (!resp.ok) throw new Error(`PDF generation failed (${resp.status})`);
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `flowai-run-${runId}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPdfLoadingId(null);
    }
  };

  return (
    <DashboardLayout>
      <div className="p-8 space-y-6 animate-fade-in">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold mb-2 flex items-center gap-3">
              <BarChart3 className="h-8 w-8 text-primary" />
              Reports
            </h1>
            <p className="text-muted-foreground">
              Export tracked-run results as HTML, PDF, or CSV.
            </p>
          </div>
          <Button variant="outline" onClick={fetchRuns} disabled={loading}>
            <RefreshCw className="h-4 w-4" /> Refresh
          </Button>
        </div>

        {error && (
          <div className="text-sm text-destructive bg-destructive/10 p-3 rounded-lg">{error}</div>
        )}

        <Card className="shadow-elegant border-border">
          <CardHeader>
            <CardTitle className="text-base">
              {loading ? "Loading…" : `${runs.length} run${runs.length === 1 ? "" : "s"}`}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[60px]">Run</TableHead>
                  <TableHead>Site</TableHead>
                  <TableHead className="w-[120px]">Started</TableHead>
                  <TableHead className="w-[90px]">Duration</TableHead>
                  <TableHead>Summary</TableHead>
                  <TableHead className="w-[340px] text-right">Export</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runs.length === 0 && !loading && (
                  <TableRow>
                    <TableCell colSpan={6} className="text-center text-muted-foreground py-8">
                      No runs yet. Trigger a tracked test from the Crawl & Detect page.
                    </TableCell>
                  </TableRow>
                )}
                {runs.map((r) => {
                  const s = r.summary || {};
                  return (
                    <TableRow key={r.id}>
                      <TableCell className="font-mono">#{r.id}</TableCell>
                      <TableCell>
                        <div className="truncate max-w-[280px]">{r.sites?.base_url || "—"}</div>
                        <Badge variant="outline" className="mt-1 capitalize">{r.status}</Badge>
                      </TableCell>
                      <TableCell className="text-sm text-muted-foreground">
                        {timeAgo(r.started_at)}
                      </TableCell>
                      <TableCell className="text-sm font-mono">
                        {fmtDuration(r.started_at, r.finished_at)}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {s.forms && (
                            <Badge variant="outline" className="text-xs">
                              F: {s.forms.passed}✓/{s.forms.failed}✗
                            </Badge>
                          )}
                          {s.buttons && s.buttons.tested > 0 && (
                            <Badge variant="outline" className="text-xs">
                              B: {s.buttons.passed}✓/{s.buttons.failed}✗
                            </Badge>
                          )}
                          {s.workflows && s.workflows.executed > 0 && (
                            <Badge variant="outline" className="text-xs">
                              W: {s.workflows.passed}✓/{s.workflows.failed}✗
                            </Badge>
                          )}
                          {s.links && (
                            <Badge variant="outline" className="text-xs">
                              L: {s.links.working}✓/{s.links.broken}✗
                            </Badge>
                          )}
                          {s.changes && s.changes.total > 0 && (
                            <Badge variant="outline" className="text-xs bg-warning/10">
                              Δ {s.changes.total}
                            </Badge>
                          )}
                          {s.bugs && s.bugs.open > 0 && (
                            <Badge variant="outline" className="text-xs bg-destructive/10 text-destructive">
                              🐞 {s.bugs.open}
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="text-right space-x-1">
                        <a
                          href={`${API_BASE}/runs/${r.id}/report.html`}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-block"
                        >
                          <Button size="sm" variant="outline">
                            <ExternalLink className="h-4 w-4" />
                            HTML
                          </Button>
                        </a>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => exportPdf(r.id)}
                          disabled={pdfLoadingId === r.id}
                        >
                          {pdfLoadingId === r.id ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <FileText className="h-4 w-4" />
                          )}
                          PDF
                        </Button>
                        <a href={downloadUrl(r.id, "csv")} className="inline-block">
                          <Button size="sm" variant="outline">
                            <FileSpreadsheet className="h-4 w-4" />
                            CSV
                          </Button>
                        </a>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </DashboardLayout>
  );
}
