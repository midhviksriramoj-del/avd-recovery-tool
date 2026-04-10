import { useState } from "react";

// ── Context from electron/preload.js (env vars set by AVD-Launcher.ps1) ───────
const ctx = (typeof window !== "undefined" && window.avdContext) || {};
const logger = (typeof window !== "undefined" && window.appLogger) || {
  info:  (...args) => console.log(...args),
  warn:  (...args) => console.warn(...args),
  error: (...args) => console.error(...args),
  debug: (...args) => console.debug(...args),
  getLogFilePath: async () => "",
};

const SESSION = {
  userUPN:        ctx.userUPN        ,
  machineName:    ctx.machineName    ,
  hostPool:       ctx.hostPoolName   ,
  resourceGroup:  ctx.resourceGroup  ,
  subscriptionId: ctx.subscriptionId ,
  location:       ctx.location       ,
  os:             ctx.os             ,
  lastHeartbeat:  ctx.lastHeartbeat  ,
  healthState:    ctx.healthState   ,
  drainMode:      ctx.drainMode     ,
  assigned:       ctx.assigned      ,
  logicAppUrl:    ctx.logicAppUrl   ,
  logicAppStartUrl:  ctx.logicAppStartUrl  ,
  logicAppStatusUrl: ctx.logicAppStatusUrl ,
  assignmentGroup:   ctx.assignmentGroup  || "VirtualWorkstationmanagementoperations",

};

if (!SESSION.logicAppStartUrl) {
  logger.error("Missing logicAppStartUrl");
}

if (!SESSION.logicAppStatusUrl) {
  logger.error("Missing logicAppStatusUrl");
}

logger.info("Start URL detected", { logicAppStartUrl: SESSION.logicAppStartUrl });
logger.info("Status URL detected", { logicAppStatusUrl: SESSION.logicAppStatusUrl });

if (typeof window !== "undefined" && !window.__avdRecoveryUnhandledErrorRegistered) {
  window.__avdRecoveryUnhandledErrorRegistered = true;

  window.addEventListener("error", (event) => {
    logger.error("Unhandled renderer error", {
      message: event?.message,
      filename: event?.filename,
      line: event?.lineno,
      column: event?.colno,
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    logger.error("Unhandled renderer promise rejection", {
      reason: String(event?.reason),
    });
  });

  logger.getLogFilePath().then((path) => {
    if (path) {
      logger.info("Renderer connected to file logger", { logFilePath: path });
    }
  }).catch(() => {});
}

// Derive initial VM status from healthState + drainMode reported by launcher
// "Stopped" if health is not Healthy and no heartbeat -- best guess before Logic App confirms
function deriveInitialStatus() {
  if (SESSION.healthState === "Available") return "Running";
  if (SESSION.lastHeartbeat === "Unknown") return "Stopped";
  return "Unavailable";
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


async function pollJobUntilDone(jobId, setStatusMsg, statusUrlFromResponse) {
  const statusBaseUrl = statusUrlFromResponse || SESSION.logicAppStatusUrl;
  if (!statusBaseUrl) {
    throw new Error("Missing Logic App status URL.");
  }

  for (let attempt = 0; attempt < 75; attempt++) {
    setStatusMsg(`Recovery running… (job ${jobId.slice(0, 8)})`);
    logger.info("Polling Logic App status", {
      attempt: attempt + 1,
      jobId,
      statusUrl: statusBaseUrl,
    });

    const hasJobIdParam = /[?&]jobId=/.test(statusBaseUrl);
    const separator = statusBaseUrl.includes("?") ? "&" : "?";
    const pollUrl = hasJobIdParam
      ? statusBaseUrl
      : `${statusBaseUrl}${separator}jobId=${encodeURIComponent(jobId)}`;

    const resp = await fetch(pollUrl);

    if (resp.ok) {
      const data = await resp.json();
      logger.info("Received job status", { state: data.state, jobId });
      if (["Completed", "Failed", "Stopped"].includes(data.state)) {
        return data;
      }
    } else {
      logger.warn("Status poll returned non-OK response", {
        httpStatus: resp.status,
        jobId,
      });
    }

    await sleep(6000);
  }

  throw new Error("Timed out waiting for job completion after 6 minutes.");
}

// ── ServiceNow config ─────────────────────────────────────────────────────────
// [CONFIG] Replace with your ServiceNow instance details
// const SNOW_CONFIG = {
//   instance:        "https://yourinstance.service-now.com",
//   apiPath:         "/api/now/table/incident",
//   // Basic auth: base64("username:password") -- use OAuth bearer token in production
//   authHeader:      "Basic " + btoa("avd-integration-user:YOUR-PASSWORD"),
//   assignmentGroup: "AVD Support",
// };

// ── Tiny shared components ─────────────────────────────────────────────────────
const Dot = ({ color, pulse }) => (
  <span style={{
    display: "inline-block", width: 9, height: 9, borderRadius: "50%",
    background: color, boxShadow: `0 0 7px ${color}`, flexShrink: 0,
    animation: pulse ? "pulse 1.4s infinite" : "none",
  }} />
);

const Spinner = ({ size = 16, color = "#60a5fa" }) => (
  <span style={{
    display: "inline-block", width: size, height: size,
    border: `2px solid ${color}`, borderTopColor: "transparent",
    borderRadius: "50%", animation: "spin .75s linear infinite", flexShrink: 0,
  }} />
);

const InfoRow = ({ label, value, valueColor }) => (
  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 0", borderBottom: "1px solid #0a1020" }}>
    <span style={{ fontSize: 11, color: "#4b5563" }}>{label}</span>
    <span style={{ fontSize: 11, fontWeight: 600, color: valueColor || "#64748b", textAlign: "right", maxWidth: "58%", wordBreak: "break-all" }}>{value}</span>
  </div>
);

// ── Main app ──────────────────────────────────────────────────────────────────
export default function App() {

  // phase: "idle" | "fixing" | "done"
  const [phase,       setPhase]       = useState("idle");
  const [vmStatus,    setVmStatus]    = useState(deriveInitialStatus);
  const [outcome,     setOutcome]     = useState(null);   // "restarted" | "started" | "escalated" | "snow_error"
  const [snowRef,     setSnowRef]     = useState("");
  const [statusMsg,   setStatusMsg]   = useState("");
  const [errorDetail, setErrorDetail] = useState("");

  // ── Call Logic App → Runbook ────────────────────────────────────────────────
  async function fixDesktop() {
  setPhase("fixing");
  setStatusMsg("Contacting Azure Automation…");
  setOutcome(null);
  setErrorDetail("");
  setSnowRef("");

  try {
    if (!SESSION.logicAppStartUrl) {
      throw new Error("Missing Logic App start URL.");
    }

    const payload = {
      userUPN:        SESSION.userUPN,
      machineName:    SESSION.machineName,
      resourceGroup:  SESSION.resourceGroup,
      subscriptionId: SESSION.subscriptionId,
      hostPoolName:   SESSION.hostPool,
      action:         "fix",
    };

    logger.info("Sending recovery request", {
      machineName: SESSION.machineName,
      userUPN: SESSION.userUPN,
      startUrl: SESSION.logicAppStartUrl,
    });

    const response = await fetch(SESSION.logicAppStartUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    // ✅ ASYNC PATH (correct, no timeout)
    if (response.status === 202) {
      const { jobId } = await response.json();
      if (!jobId) throw new Error("No jobId returned from Logic App");

      const statusUrlFromResponse =
        response.headers.get("location") ||
        response.headers.get("Location") ||
        response.headers.get("azure-asyncoperation") ||
        response.headers.get("Azure-AsyncOperation");

      logger.info("Recovery accepted by Logic App", { jobId });
      logger.info("Async polling endpoint resolved", {
        statusUrlFromResponse,
        fallbackStatusUrl: SESSION.logicAppStatusUrl,
      });

      const final = await pollJobUntilDone(jobId, setStatusMsg, statusUrlFromResponse);
      const result = final.result || {};

      if (result.status === "started" || result.status === "restarted") {
        setVmStatus("Running");
        setOutcome(result.status);
        setStatusMsg(result.message || "Desktop recovered successfully.");
        logger.info("Recovery completed", { status: result.status, jobId });
      } else {
        setOutcome("escalated");
        setSnowRef(final.snowRef || "INC-UNKNOWN");
        setStatusMsg(
          result.message || "Automated recovery failed — incident raised."
        );
        logger.warn("Recovery escalated", {
          jobId,
          resultStatus: result.status,
          snowRef: final.snowRef || "INC-UNKNOWN",
        });
      }

      setPhase("done");
      return;
    }

    // ✅ LEGACY SYNC PATH (kept for safety)
    if (!response.ok) {
      logger.error("Recovery request returned non-OK response", {
        httpStatus: response.status,
      });
      throw new Error(`Logic App returned HTTP ${response.status}`);
    }

    const result = await response.json();

    if (result.status === "started" || result.status === "restarted") {
      setVmStatus("Running");
      setOutcome(result.status);
      setStatusMsg(result.message || "Desktop recovered successfully.");
      logger.info("Recovery completed (legacy sync path)", {
        status: result.status,
      });
    } else {
      setOutcome("escalated");
      setSnowRef(result.snowRef || "INC-UNKNOWN");
      setStatusMsg(
        result.message || "Automated recovery failed — incident raised."
      );
      logger.warn("Recovery escalated (legacy sync path)", {
        resultStatus: result.status,
        snowRef: result.snowRef || "INC-UNKNOWN",
      });
    }

  } catch (err) {
    setOutcome("snow_error");
    setErrorDetail(err.message);
    setStatusMsg("Recovery failed — please contact IT support.");
    logger.error("Recovery flow failed", {
      message: err?.message,
      stack: err?.stack,
    });
  }

  setPhase("done");
}

  // ── Create ServiceNow incident via REST API ─────────────────────────────────
  // async function raiseSnowIncident(reason) {
  //   try {
  //     const body = {
  //       short_description: `AVD Personal Desktop Unavailable — ${SESSION.machineName} (${SESSION.userUPN})`,
  //       description:       `User: ${SESSION.userUPN}\nMachine: ${SESSION.machineName}\nReason: ${reason}\nRaised by AVD Recovery Tool at ${new Date().toISOString()}`,
  //       assignment_group:  SNOW_CONFIG.assignmentGroup,
  //       caller_id:         SESSION.userUPN,
  //     };

  //     const resp = await fetch(`${SNOW_CONFIG.instance}${SNOW_CONFIG.apiPath}`, {
  //       method:  "POST",
  //       headers: {
  //         "Content-Type":  "application/json",
  //         "Accept":        "application/json",
  //         "Authorization": SNOW_CONFIG.authHeader,
  //       },
  //       body: JSON.stringify(body),
  //     });

  //     if (!resp.ok) throw new Error(`ServiceNow returned HTTP ${resp.status}`);

  //     const snow = await resp.json();
  //     const ref  = snow.result?.number || "INC-UNKNOWN";
  //     setSnowRef(ref);
  //     setOutcome("escalated");
  //     setStatusMsg(`Incident ${ref} raised — AVD Support team notified.`);

  //   } catch (err) {
  //     setOutcome("snow_error");
  //     setErrorDetail(err.message);
  //     setStatusMsg("Could not reach ServiceNow — please contact IT support directly.");
  //   }
  // }

  // ── Derived display values ─────────────────────────────────────────────────
  const navDotColor =
    phase === "fixing"               ? "#fbbf24" :
    outcome === "restarted" || outcome === "started" ? "#34d399" :
    outcome === "escalated"          ? "#60a5fa" : "#f87171";

  const vmStatusColor =
    vmStatus === "Running"  ? "#34d399" :
    vmStatus === "Stopped"  ? "#f87171" : "#fbbf24";

  const userDisplayName = SESSION.userUPN.split("@")[0];
  const userInitials    = userDisplayName.slice(0, 2).toUpperCase();

  return (
    <div style={{ height: "100vh", background: "#111829", display: "flex", flexDirection: "column", fontFamily: "'DM Mono','Fira Code',monospace", color: "#e2e8f0", overflow: "hidden" }}>

      {/* ── NAV ─────────────────────────────────────────────────────────────── */}
      <nav style={{ background: "#141d31", borderBottom: "1px solid #1e3a5f", height: 52, display: "flex", alignItems: "center", padding: "0 28px", gap: 14, flexShrink: 0 }}>
        <Dot color={navDotColor} pulse={phase === "fixing"} />
        <span style={{ fontSize: 13, fontWeight: 700, letterSpacing: "0.06em", color: "#f1f5f9" }}>Virtual Computer Self Service console</span>
        <div style={{ width: 1, height: 18, background: "#1e3a5f" }} />
        <span style={{ fontSize: 10, color: "#374151", letterSpacing: "0.04em" }}>Virtual Computer Remediation</span>
        <div style={{ flex: 1 }} />
        {phase === "fixing" && (
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Spinner size={12} />
            <span style={{ fontSize: 10, color: "#fbbf24", letterSpacing: "0.06em" }}>WORKING…</span>
          </div>
        )}
        {phase === "done" && outcome === "restarted" && (
          <span style={{ fontSize: 10, color: "#34d399", letterSpacing: "0.1em" }}>&#10003; RESOLVED</span>
        )}
        {phase === "done" && outcome === "started" && (
          <span style={{ fontSize: 10, color: "#34d399", letterSpacing: "0.1em" }}>&#10003; STARTED</span>
        )}
        {phase === "done" && outcome === "escalated" && snowRef && (
          <span style={{ fontSize: 10, color: "#60a5fa", letterSpacing: "0.1em" }}>&#8593; {snowRef}</span>
        )}
        <div style={{ display: "flex", alignItems: "center", gap: 8, background: "#0f172a", borderRadius: 7, padding: "5px 12px" }}>
          <div style={{ width: 22, height: 22, borderRadius: "50%", background: "#1e3a5f", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 9, color: "#60a5fa", fontWeight: 700 }}>
            {userInitials}
          </div>
          <span style={{ fontSize: 10, color: "#4b5563" }}>{userDisplayName}</span>
        </div>
      </nav>

      {/* ── BODY ────────────────────────────────────────────────────────────── */}
      <div style={{ flex: 1, display: "flex", overflow: "hidden" }}>

        {/* ── SIDEBAR ───────────────────────────────────────────────────────── */}
        <aside style={{ width: 272, background: "#0d1424", borderRight: "1px solid #0f172a", padding: "24px 18px", display: "flex", flexDirection: "column", gap: 18, flexShrink: 0, overflowY: "auto" }}>

          {/* Machine card */}
          <div style={{ background: "#070c18", border: "1px solid #1e3a5f", borderRadius: 10, padding: "16px 14px" }}>
            <div style={{ fontSize: 9, letterSpacing: "0.2em", color: "#3b82f6", textTransform: "uppercase", marginBottom: 10 }}>Personal Virtual Computer</div>
            <div style={{ fontSize: 16, fontWeight: 700, color: "#f1f5f9", marginBottom: 6, wordBreak: "break-all" }}>{SESSION.machineName}</div>

            {/* VM Status pill */}
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "#0d1424", borderRadius: 20, padding: "4px 12px", marginBottom: 6 }}>
              <Dot color={vmStatusColor} pulse={phase === "fixing"} />
              <span style={{ fontSize: 10, fontWeight: 700, color: vmStatusColor, transition: "color .4s", letterSpacing: "0.04em" }}>{vmStatus}</span>
            </div>

            <div style={{ fontSize: 10, color: "#374151", marginTop: 2 }}>{SESSION.hostPool}</div>
          </div>

          {/* Session details */}
          <div>
            <div style={{ fontSize: 9, letterSpacing: "0.16em", textTransform: "uppercase", color: "#1e3a5f", marginBottom: 8 }}>Session Details</div>
            <InfoRow label="User"           value={SESSION.userUPN} />
            <InfoRow label="Host Pool"      value={SESSION.hostPool} />
            <InfoRow label="Resource Group" value={SESSION.resourceGroup} />
            <InfoRow label="Location"       value={SESSION.location} />
            <InfoRow label="OS"             value={SESSION.os} />
            <InfoRow label="Last Heartbeat" value={SESSION.lastHeartbeat}
              valueColor={SESSION.lastHeartbeat === "Unknown" ? "#4b5563" : "#f87171"} />
            <InfoRow label="Health State"   value={SESSION.healthState}
              valueColor={SESSION.healthState === "Available" ? "#34d399" : "#f87171"} />
            <InfoRow label="Drain Mode"     value={SESSION.drainMode ? "Enabled" : "Disabled"}
              valueColor={SESSION.drainMode ? "#f87171" : "#34d399"} />
            <InfoRow label="Assigned"       value={SESSION.assigned}
              valueColor={SESSION.assigned === "Yes" ? "#34d399" : "#f6ad55"} />
          </div>

          <div style={{ flex: 1 }} />

          {/* Footer badge */}
          <div style={{ borderTop: "1px solid #0f172a", paddingTop: 14, fontSize: 9, color: "#1e293b", letterSpacing: "0.05em", lineHeight: 1.9 }}>
            <div>Engine: Virtual Computer Self Service tool</div>
            <div>Runbook: SelfService</div>
            <div>Fallback: ServiceNow ITSM</div>
          </div>
        </aside>

        {/* ── MAIN PANEL ────────────────────────────────────────────────────── */}
        <main style={{ flex: 1, padding: "32px 36px", display: "flex", flexDirection: "column", gap: 24, minWidth: 0 }}>

          {/* Heading */}
          <div>
            <div style={{ fontSize: 17, fontWeight: 700, color: "#f1f5f9", marginBottom: 6 }}>Desktop Recovery</div>
            <div style={{ fontSize: 11, color: "#374151" }}>
              {phase === "idle"   && "Your personal desktop is currently unavailable. Click below to attempt automatic recovery."}
              {phase === "fixing" && statusMsg}
              {phase === "done"   && statusMsg}
            </div>
          </div>

          {/* ── Status card ───────────────────────────────────────────────── */}
          <div style={{ background: "#0d1424", border: "1px solid #0f172a", borderRadius: 12, padding: "28px 28px", display: "flex", alignItems: "center", gap: 24 }}>

            {/* Big status indicator */}
            <div style={{
              width: 64, height: 64, borderRadius: "50%", flexShrink: 0,
              display: "flex", alignItems: "center", justifyContent: "center",
              background: phase === "fixing" ? "rgba(251,191,36,.08)"
                : outcome === "restarted" || outcome === "started" ? "rgba(52,211,153,.08)"
                : outcome === "escalated" ? "rgba(96,165,250,.08)"
                : "rgba(248,113,113,.08)",
              border: `1.5px solid ${
                phase === "fixing" ? "rgba(251,191,36,.3)"
                : outcome === "restarted" || outcome === "started" ? "rgba(52,211,153,.3)"
                : outcome === "escalated" ? "rgba(96,165,250,.3)"
                : "rgba(248,113,113,.2)"}`,
            }}>
              {phase === "fixing"
                ? <Spinner size={26} color="#fbbf24" />
                : <span style={{ fontSize: 26 }}>
                    {outcome === "restarted" || outcome === "started" ? "✓"
                    : outcome === "escalated" ? "↑"
                    : outcome === "snow_error" ? "!" : "✕"}
                  </span>
              }
            </div>

            {/* Status text */}
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: "#f1f5f9", marginBottom: 6 }}>
                {phase === "idle"    && `${SESSION.machineName} is ${vmStatus}`}
                {phase === "fixing"  && "Recovery in progress…"}
                {phase === "done" && (outcome === "restarted" || outcome === "started") && "Desktop recovered successfully"}
                {phase === "done" && outcome === "escalated"  && `Incident raised — ${snowRef}`}
                {phase === "done" && outcome === "snow_error" && "Recovery failed — contact IT support"}
              </div>
              <div style={{ fontSize: 11, color: "#4b5563", lineHeight: 1.6 }}>
                {phase === "idle" && vmStatus === "Stopped"  && "The VM is powered off. Clicking Fix will start it."}
                {phase === "idle" && vmStatus === "Running"  && "The VM is running but your session is broken. Clicking Fix will restart it."}
                {phase === "idle" && vmStatus === "Available" && "The VM is running but your session is broken. Clicking Fix will restart it."}
                {phase === "idle" && vmStatus === "Unavailable" && "Desktop status is unclear — Fix will check and remediate automatically."}
                {phase === "fixing" && "Please wait. This typically takes 30–60 seconds."}
                {phase === "done" && (outcome === "restarted" || outcome === "started") && "Your desktop is online. You can now relaunch your session from the Windows App."}
                {phase === "done" && outcome === "escalated"  && `The AVD Support team has been notified with full diagnostics. Assignment group: ${SESSION.assignmentGroup}.`}
                {phase === "done" && outcome === "snow_error" && `ServiceNow error: ${errorDetail}`}
              </div>
            </div>
          </div>

          {/* ── Action buttons ─────────────────────────────────────────────── */}
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>

            {/* Idle state */}
            {phase === "idle" && (
              <button onClick={fixDesktop} style={{
                flex: "1 1 200px", padding: "14px 28px", borderRadius: 9, border: "none",
                cursor: "pointer", fontFamily: "inherit", fontSize: 13, fontWeight: 700,
                letterSpacing: "0.06em", color: "#fff",
                background: "linear-gradient(135deg, #1d4ed8, #0369a1)",
                boxShadow: "0 0 28px rgba(59,130,246,.28)",
              }}>
                Fix My Virtual Computer
              </button>
            )}

            {/* Fixing state -- disabled, shows spinner */}
            {phase === "fixing" && (
              <div style={{
                flex: "1 1 200px", padding: "14px 28px", borderRadius: 9,
                background: "#0d1424", border: "1px solid #1e3a5f",
                display: "flex", alignItems: "center", justifyContent: "center", gap: 12,
              }}>
                <Spinner size={14} color="#fbbf24" />
                <span style={{ fontSize: 12, color: "#fbbf24" }}>Recovering…</span>
              </div>
            )}

            {/* Done -- resolved */}
            {phase === "done" && (outcome === "restarted" || outcome === "started") && (
              <button style={{
                flex: "1 1 200px", padding: "14px 28px", borderRadius: 9, border: "none",
                cursor: "pointer", fontFamily: "inherit", fontSize: 13, fontWeight: 700,
                letterSpacing: "0.06em", color: "#fff",
                background: "linear-gradient(135deg, #065f46, #1e3a8a)",
              }}>
                Relaunch Desktop
              </button>
            )}

            {/* Done -- escalated */}
            {phase === "done" && outcome === "escalated" && (
              <div style={{
                flex: "1 1 200px", padding: "14px 24px", borderRadius: 9,
                background: "rgba(96,165,250,.06)", border: "1px solid rgba(96,165,250,.2)",
                display: "flex", alignItems: "center", gap: 12,
              }}>
                <span style={{ fontSize: 18, color: "#60a5fa" }}>&#8593;</span>
                <div>
                  <div style={{ fontSize: 12, fontWeight: 700, color: "#60a5fa" }}>{snowRef}</div>
                  <div style={{ fontSize: 10, color: "#374151" }}>Assigned to {SESSION.assignmentGroup}</div>
                </div>
              </div>
            )}

            {/* Try again button -- always show after done */}
            {phase === "done" && (
              <button onClick={() => { setPhase("idle"); setOutcome(null); setSnowRef(""); setStatusMsg(""); setErrorDetail(""); }} style={{
                padding: "14px 22px", borderRadius: 9, border: "1px solid #1e3a5f",
                cursor: "pointer", fontFamily: "inherit", fontSize: 12,
                background: "transparent", color: "#4b5563",
              }}>
                Try Again
              </button>
            )}
          </div>

        </main>
      </div>

      {/* ── FOOTER ──────────────────────────────────────────────────────────── */}
      <footer style={{ background: "#0d1424", borderTop: "1px solid #0f172a", padding: "9px 28px", display: "flex", justifyContent: "space-between", flexShrink: 0 }}>
        <span style={{ fontSize: 9, color: "#1e293b", letterSpacing: "0.07em" }}>Virtual Computer Self Service tool beta · VCC IT Operations</span>
        <span style={{ fontSize: 9, color: "#1e293b", letterSpacing: "0.07em" }}>All actions logged to Log Analytics Workspace</span>
      </footer>

      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=DM+Mono:wght@400;500&display=swap');
        @keyframes spin  { to { transform: rotate(360deg); } }
        @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.35} }
        * { box-sizing: border-box; margin: 0; padding: 0; }
        button { transition: opacity .15s; }
        button:hover { opacity: .82; }
      `}</style>
    </div>
  );
}
