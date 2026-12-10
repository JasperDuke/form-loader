"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { fetchJob, fetchJobs } from "@/lib/api";
import { getAuthToken } from "@/lib/auth";
import { wsUrl, type JobRecord } from "@/lib/types";
import { PanelSettings } from "./ConfigProvider";
import { useAccount } from "./AuthGate";
import { PasswordForm } from "./Account";
import { Team } from "./Team";
import { PanelDirectory, PanelEditor } from "./PanelDirectory";
import { request, type Panel } from "@/lib/workspace";
import { Header, type Tab } from "./Header";
import { HistoryList } from "./HistoryList";
import { JobDetail } from "./JobDetail";
import { UploadPanel } from "./UploadPanel";

export function AppShell() {
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [selected, setSelected] = useState<JobRecord | null>(null);
  const [activeTab, setActiveTab] = useState<Tab>("panels");
  const [loadError, setLoadError] = useState<string | null>(null);

  const user = useAccount();
  const admin = user.role === "admin";
  const [panels, setPanels] = useState<Panel[]>([]);
  const [panelsReady, setPanelsReady] = useState(false);
  const [panelError, setPanelError] = useState("");
  const [panelId, setPanelId] = useState("");
  const [editor, setEditor] = useState<Panel | "new" | null>(null);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [totals, setTotals] = useState({ all: 0, active: 0, matched: 0 });
  const revision = useRef(0);
  const [historyPanel, setHistoryPanel] = useState("");
  const [sessionRevision, setSessionRevision] = useState(0);
  const panel = panels.find((p) => p.id === panelId);
  const refreshPanels = useCallback(async () => {
    const data = await request<{ panels: Panel[] }>("/panels");
    setPanels(data.panels);
    setPanelsReady(true);
    setPanelError("");
  }, []);
  useEffect(() => {
    refreshPanels().catch((e) => setPanelError(e.message));
  }, [refreshPanels]);
  useEffect(() => {
    const renew = () => setSessionRevision((v) => v + 1);
    window.addEventListener("session-renewed", renew);
    return () => window.removeEventListener("session-renewed", renew);
  }, []);
  const refresh = useCallback(async () => {
    const id = ++revision.current;
    try {
      const data = await fetchJobs(query, historyPanel, page);
      if (id !== revision.current) return;
      setJobs(data.jobs);
      setPage(data.page);
      setPages(data.pages);
      setTotals({ all: data.all, active: data.active, matched: data.total });
      setLoadError(null);
    } catch (error) {
      if (id === revision.current) setLoadError((error as Error).message);
    }
  }, [query, historyPanel, page]);
  const latestRefresh = useRef(refresh);
  useEffect(() => {
    latestRefresh.current = refresh;
    revision.current++;
    const timer = window.setTimeout(refresh, 140);
    return () => {
      window.clearTimeout(timer);
      revision.current++;
    };
  }, [refresh]);

  useEffect(() => {
    let closed = false;
    let socket: WebSocket | null = null;
    let retry: number | undefined;
    let scheduled: number | undefined;
    function connect() {
      const token = getAuthToken();
      if (closed || !token) return;
      try {
        socket = new WebSocket(wsUrl(), ["atenxion-portal-live", token]);
      } catch {
        retry = window.setTimeout(connect, 2500);
        return;
      }
      socket.onmessage = (event) => {
        if (closed) return;
        const message = JSON.parse(event.data) as { type: string; job?: JobRecord; id?: string };
        if (message.type === "job" && message.job) {
          const job = message.job;
          setSelected((current) => (current?._id === job._id ? job : current));
        } else if (message.type === "job-deleted") {
          setSelected((current) => (current?._id === message.id ? null : current));
        } else return;
        if (!scheduled)
          scheduled = window.setTimeout(() => {
            scheduled = undefined;
            latestRefresh.current();
          }, 250);
      };
      socket.onclose = () => {
        if (!closed) retry = window.setTimeout(connect, 2500);
      };
    }
    connect();
    const fallback = window.setInterval(() => latestRefresh.current(), 20000);
    return () => {
      closed = true;
      clearInterval(fallback);
      clearTimeout(scheduled);
      clearTimeout(retry);
      socket?.close();
    };
  }, [sessionRevision]);

  // Refresh the open submission as well when a proxy or network drops WebSocket updates.
  const selectedId = selected?._id;
  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    const timer = window.setInterval(
      () =>
        fetchJob(selectedId)
          .then((job) => {
            if (active) setSelected((current) => (current?._id === selectedId ? job : current));
          })
          .catch((error) => {
            if (active) setLoadError(error.message);
          }),
      20000
    );
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [selectedId]);

  const titles: Record<Tab, string> = {
    panels: "Panels",
    history: admin ? "All history" : "My history",
    team: "Team members",
    account: "My account",
  };
  function navigate(tab: Tab) {
    setActiveTab(tab);
    setSelected(null);
    setPanelId("");
    setEditor(null);
    if (tab === "panels") refreshPanels().catch((e) => setPanelError(e.message));
  }
  return (
    <div className="workspace">
      <Header activeTab={activeTab} titles={titles} onTabChange={navigate} user={user} />
      <div className="work-main">
        <header className="topline">
          <span>
            Workspace <b>/</b> {titles[activeTab]}
          </span>
          <span className="identity">
            <i>{user.email[0].toUpperCase()}</i>
            {user.email}
          </span>
        </header>
        <main className="work-content">
          {panelError && (
            <div className="notice" role="alert">
              {panelError}{" "}
              <button onClick={() => refreshPanels().catch((e) => setPanelError(e.message))}>
                Retry
              </button>
            </div>
          )}
          {loadError && (
            <p className="notice" role="alert">
              {loadError}
            </p>
          )}
          {activeTab === "panels" &&
            (panel ? (
              <>
                <button className="back" onClick={() => navigate("panels")}>
                  ← All panels
                </button>
                <div className="page-title title-row">
                  <div>
                    <h1>{panel.name}</h1>
                    {panel.description && <p>{panel.description}</p>}
                  </div>
                  {admin && (
                    <button className="secondary" onClick={() => setEditor(panel)}>
                      Edit panel
                    </button>
                  )}
                </div>
                {admin && <PanelSettings key={panel.id} panel={panel} onSaved={refreshPanels} />}
                <UploadPanel
                  key={panel.id}
                  panel={panel}
                  onDispatched={(job) => {
                    setPage(1);
                    setQuery("");
                    setHistoryPanel("");
                    setSelected(job);
                    setActiveTab("history");
                    refresh();
                  }}
                />
              </>
            ) : (
              <PanelDirectory
                panels={panels}
                ready={panelsReady}
                admin={admin}
                activeJobs={totals.active}
                submissions={totals.all}
                onOpen={setPanelId}
                onCreate={() => setEditor("new")}
              />
            ))}
          {activeTab === "history" &&
            (selected ? (
              <JobDetail
                job={selected}
                onBack={() => setSelected(null)}
                onDeleted={() => {
                  setSelected(null);
                  refresh();
                }}
                onUpdated={(next) => {
                  setSelected(next);
                  refresh();
                }}
              />
            ) : (
              <>
                <div className="page-title">
                  <h1>{titles.history}</h1>
                  <p>
                    {admin
                      ? "Track submissions across all members and panels."
                      : "Track your uploads and their destination status."}
                  </p>
                </div>
                <div className="history-tools">
                  <input
                    aria-label="Search submissions"
                    placeholder={
                      admin ? "Search filename, member or job ID" : "Search filename or job ID"
                    }
                    value={query}
                    onChange={(e) => {
                      setPage(1);
                      setQuery(e.target.value);
                    }}
                  />
                  <div className="history-panel-filter">
                    <select
                      aria-label="Filter by panel"
                      value={historyPanel}
                      onChange={(e) => {
                        setPage(1);
                        setHistoryPanel(e.target.value);
                      }}
                    >
                      <option value="">All panels</option>
                      {panels.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                    <svg
                      aria-hidden="true"
                      width="16"
                      height="16"
                      viewBox="0 0 16 16"
                      fill="none"
                    >
                      <path
                        d="m4 6 4 4 4-4"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </div>
                </div>
                <HistoryList
                  jobs={jobs}
                  selectedId={null}
                  onSelect={(id) => setSelected(jobs.find((j) => j._id === id) || null)}
                />
                {pages > 1 && (
                  <nav className="history-pager" aria-label="History pages">
                    <button
                      className="secondary"
                      disabled={page <= 1}
                      onClick={() => setPage(page - 1)}
                    >
                      Previous
                    </button>
                    <span>
                      Page {page} of {pages} · {totals.matched} submissions
                    </span>
                    <button
                      className="secondary"
                      disabled={page >= pages}
                      onClick={() => setPage(page + 1)}
                    >
                      Next
                    </button>
                  </nav>
                )}
              </>
            ))}
          {activeTab === "team" && admin && <Team />}
          {activeTab === "account" && (
            <>
              <div className="page-title">
                <h1>My account</h1>
                <p>
                  {user.email} · {admin ? "Administrator" : "Member"}
                </p>
              </div>
              <section className="surface padded account-card">
                <h2>Change password</h2>
                <PasswordForm />
              </section>
            </>
          )}
          {editor && admin && (
            <PanelEditor
              panel={editor === "new" ? undefined : editor}
              onClose={() => setEditor(null)}
              onSaved={async (p) => {
                await refreshPanels();
                setPanelId(p.id);
                setEditor(null);
              }}
            />
          )}
        </main>
      </div>
    </div>
  );
}
