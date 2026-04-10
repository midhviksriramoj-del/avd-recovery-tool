# AVD Desktop Recovery Tool

Self-service desktop recovery published as a RemoteApp in AVD.
When a user's personal desktop is unavailable, they open this tool
to automatically restart or start their VM. If automated recovery
fails, a ServiceNow incident is raised automatically.

---

## Flow

```
User opens Recovery Tool (RemoteApp on multi-session pool)
    |
    AVD-Launcher.ps1 runs:
      - Gets UPN from session
      - Fetches Managed Identity token (IMDS)
      - Queries Resource Graph REST API to find assigned desktop
      - Sets env vars: machine name, RG, subscription, health state etc.
    |
    Electron app opens showing: machine name + current status + Fix button
    |
    User clicks "Fix My Desktop"
    |
    App POSTs to Logic App with machine context
    |
    Logic App triggers Azure Automation Runbook
    |
    Runbook:
      VM running     → Restart-AzVM → return "restarted"
      VM stopped     → Start-AzVM   → return "started"
      Other state    → return "escalated"
    |
    ┌── Success: "Desktop recovered — relaunch your session"
    └── Escalated: App calls ServiceNow API → incident auto-created
```

---

## Repo Structure

```
avd-recovery-tool/
├── src/
│   ├── AVDRecoveryTool.jsx     # React UI
│   └── main.jsx
├── electron/
│   ├── main.js                 # Electron window
│   └── preload.js              # env vars → window.avdContext
├── scripts/
│   ├── AVD-Launcher.ps1        # RemoteApp launcher (REST API, no Az modules)
│   ├── setup/
│   │   └── Setup-MultiSessionHost.ps1
│   └── runbooks/
│       └── AVD-RestartDesktop.ps1   # Azure Automation Runbook
├── index.html
├── vite.config.js
└── package.json
```

---

## Configuration

### 1. AVD-Launcher.ps1
```powershell
$LogicAppUrl = "https://prod-xx.westeurope.logic.azure.com/..."   # only required setting
```

### 2. AVDRecoveryTool.jsx — ServiceNow
```javascript
const SNOW_CONFIG = {
  instance:        "https://yourinstance.service-now.com",
  authHeader:      "Basic " + btoa("user:password"),  // use OAuth in production
  assignmentGroup: "AVD Support",
  category:        "Software",
  subCategory:     "Virtual Desktop",
  urgency:         "2",
  impact:          "2",
};
```

---

## Build

```bash
npm install
npm run build      # Vite build
npm run package    # NSIS installer → release/AVD Recovery Tool Setup.exe
```

## Release

```bash
git tag v1.0.0
git push origin v1.0.0
# GitHub Actions builds and attaches .exe to GitHub Release
```

---

## Required RBAC (Managed Identity on multi-session host)

| Role | Scope |
|------|-------|
| Reader | Subscription |
| Desktop Virtualization Reader | Subscription or RG |
| Virtual Machine Contributor | RG containing personal desktops |
| Desktop Virtualization Session Host Operator | AVD Host Pool |
