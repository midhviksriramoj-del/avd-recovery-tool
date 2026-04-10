# =============================================================================
# AVD-Launcher.ps1
# Published as RemoteApp on the multi-session host pool.
#
# Only ONE thing is hardcoded: the Logic App URL.
# Everything else auto-discovered via REST API using Managed Identity.
# No Az PowerShell modules required.
#
# Publish in AVD Application Group:
#   Path : C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe
#   Args : -WindowStyle Hidden -ExecutionPolicy Bypass -File "C:\Program Files\AVDRecoveryTool\AVD-Launcher.ps1"
#   Icon : C:\Program Files\AVDRecoveryTool\avdrecoverytool.exe
# =============================================================================

$ErrorActionPreference = "SilentlyContinue"

# =============================================================================
# [CONFIG] -- Only this needs to be set manually
# =============================================================================
$LogicAppUrl = "https://prod-xx.westeurope.logic.azure.com/workflows/YOUR-ID/triggers/manual/paths/invoke?api-version=2016-10-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=YOUR-SIG"
$LogicAppStatusUrl = ""
$AppExePath  = "C:\Program Files\AVDRecoveryTool\avdrecoverytool.exe"
# =============================================================================

$LogFile = "$env:TEMP\AVDLauncher.log"
function Write-Log {
    param($Msg, $Level = "INFO")
    $line = "$(Get-Date -Format 'HH:mm:ss') [$Level] $Msg"
    Add-Content -Path $LogFile -Value $line -Force
    Write-Output $line
}

function Start-App {
    if (Test-Path $AppExePath) {
        Write-Log "Launching app..."
        Start-Process -FilePath $AppExePath -NoNewWindow
    } else {
        Write-Log "Exe not found: $AppExePath" "ERROR"
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.MessageBox]::Show(
            "AVD Recovery Tool not found at:`n$AppExePath`n`nLog: $LogFile",
            "Launch Error",
            [System.Windows.Forms.MessageBoxButtons]::OK,
            [System.Windows.Forms.MessageBoxIcon]::Error
        )
    }
}

Write-Log "=== AVD Launcher Started ==="

# ── Step 1: Resolve UPN ───────────────────────────────────────────────────────
Write-Log "Resolving UPN..."
$UserUPN = $env:USERPRINCIPALNAME
if (-not $UserUPN) {
    try { $UserUPN = (whoami /upn 2>$null).Trim() } catch {}
}
if (-not $UserUPN -and $env:USERNAME -and $env:USERDNSDOMAIN) {
    $UserUPN = "$($env:USERNAME)@$($env:USERDNSDOMAIN)".ToLower()
}
if (-not $UserUPN) {
    Write-Log "Could not resolve UPN -- launching without context" "ERROR"
    $env:AVD_USER_UPN  = ""
    $env:LOGIC_APP_URL = $LogicAppUrl
    $env:LOGIC_APP_STATUS_URL = $LogicAppStatusUrl
    Start-App; exit 0
}
Write-Log "UPN: $UserUPN"

# ── Step 2: Get bearer token from IMDS ────────────────────────────────────────
Write-Log "Fetching Managed Identity token from IMDS..."
$Token = $null
try {
    $IMDSResponse = Invoke-RestMethod `
        -Uri     "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https://management.azure.com/" `
        -Headers @{ Metadata = "true" } `
        -Method  Get `
        -ErrorAction Stop
    $Token = $IMDSResponse.access_token
    Write-Log "Token acquired OK"
} catch {
    Write-Log "IMDS token fetch failed: $_" "ERROR"
    $env:AVD_USER_UPN  = $UserUPN
    $env:LOGIC_APP_URL = $LogicAppUrl
    $env:LOGIC_APP_STATUS_URL = $LogicAppStatusUrl
    Start-App; exit 0
}

$AuthHeader = @{ Authorization = "Bearer $Token" }

# ── Step 3: Resource Graph query for assigned desktop ─────────────────────────
Write-Log "Querying Resource Graph for assigned desktop..."

$FoundSub           = ""
$FoundRG            = ""
$FoundHostPool      = ""
$FoundMachine       = ""
$FoundHealth        = "Unknown"
$FoundDrainMode     = $false
$FoundLocation      = "Unknown"
$FoundOS            = "Unknown"
$FoundLastHeartbeat = "Unknown"

try {
    $GraphBody = @{
        query = @"
desktopvirtualizationresources
| where type == "microsoft.desktopvirtualization/hostpools/sessionhosts"
| where properties.assignedUser =~ '$UserUPN'
| project
    machineName    = tostring(split(properties.resourceId, '/')[8]),
    hostPoolName   = tostring(split(id, '/')[8]),
    resourceGroup  = tostring(split(id, '/')[4]),
    subscriptionId = tostring(split(id, '/')[2]),
    healthState    = tostring(properties.healthState),
    allowSessions  = tobool(properties.allowNewSession),
    lastHeartbeat  = tostring(properties.lastHeartBeat)
"@
    } | ConvertTo-Json

    $GraphResponse = Invoke-RestMethod `
        -Uri         "https://management.azure.com/providers/Microsoft.ResourceGraph/resources?api-version=2021-03-01" `
        -Method      Post `
        -Headers     $AuthHeader `
        -Body        $GraphBody `
        -ContentType "application/json" `
        -ErrorAction Stop

    if ($GraphResponse.data -and $GraphResponse.data.rows.Count -gt 0) {
        $Cols = $GraphResponse.data.columns | ForEach-Object { $_.name }
        $Row  = $GraphResponse.data.rows[0]
        $R    = @{}
        for ($i = 0; $i -lt $Cols.Count; $i++) { $R[$Cols[$i]] = $Row[$i] }

        $FoundSub      = $R["subscriptionId"]
        $FoundRG       = $R["resourceGroup"]
        $FoundHostPool = $R["hostPoolName"]
        $FoundMachine  = $R["machineName"]
        $FoundHealth   = $R["healthState"]
        $FoundDrainMode= -not [bool]$R["allowSessions"]

        $HBRaw = $R["lastHeartbeat"]
        if ($HBRaw) {
            try {
                $Age = (Get-Date).ToUniversalTime() - ([datetime]$HBRaw).ToUniversalTime()
                if     ($Age.TotalSeconds -lt 120) { $FoundLastHeartbeat = "Just now" }
                elseif ($Age.TotalMinutes -lt 60)  { $FoundLastHeartbeat = "$([int]$Age.TotalMinutes) min ago" }
                else                               { $FoundLastHeartbeat = "$([int]$Age.TotalHours) hr ago" }
            } catch { $FoundLastHeartbeat = $HBRaw }
        }

        Write-Log "Found: Machine=$FoundMachine, Pool=$FoundHostPool, RG=$FoundRG, Health=$FoundHealth"
    } else {
        Write-Log "No assigned desktop found for $UserUPN" "WARN"
    }

} catch {
    Write-Log "Resource Graph query failed: $_" "ERROR"
}

# ── Step 4: Get VM location + OS from ARM ─────────────────────────────────────
if ($FoundMachine -and $FoundRG -and $FoundSub) {
    Write-Log "Fetching VM details from ARM..."
    try {
        $VMResponse = Invoke-RestMethod `
            -Uri     "https://management.azure.com/subscriptions/$FoundSub/resourceGroups/$FoundRG/providers/Microsoft.Compute/virtualMachines/$($FoundMachine)?api-version=2023-03-01" `
            -Method  Get `
            -Headers $AuthHeader `
            -ErrorAction Stop

        $FoundLocation = $VMResponse.location
        $Offer = $VMResponse.properties.storageProfile.imageReference.offer
        $SKU   = $VMResponse.properties.storageProfile.imageReference.sku
        if ($Offer) { $FoundOS = "$Offer $SKU".Trim() }

        Write-Log "VM: Location=$FoundLocation, OS=$FoundOS"
    } catch {
        Write-Log "ARM VM detail call failed: $_" "WARN"
    }
}

# ── Step 5: Set env vars for preload.js ───────────────────────────────────────
$env:AVD_USER_UPN       = $UserUPN
$env:AVD_MACHINE_NAME   = if ($FoundMachine)  { $FoundMachine }  else { "" }
$env:AVD_HEALTH_STATE   = if ($FoundHealth)   { $FoundHealth }   else { "Unknown" }
$env:AVD_DRAIN_MODE     = $FoundDrainMode.ToString()
$env:AVD_SUBSCRIPTION   = if ($FoundSub)      { $FoundSub }      else { "" }
$env:AVD_RESOURCE_GROUP = if ($FoundRG)       { $FoundRG }       else { "" }
$env:AVD_HOSTPOOL_NAME  = if ($FoundHostPool) { $FoundHostPool } else { "" }
$env:AVD_LOCATION       = if ($FoundLocation) { $FoundLocation } else { "Unknown" }
$env:AVD_OS             = if ($FoundOS)       { $FoundOS }       else { "Unknown" }
$env:AVD_LAST_HEARTBEAT = $FoundLastHeartbeat
$env:AVD_ASSIGNED       = if ($FoundMachine)  { "Yes" }          else { "Not Found" }
$env:LOGIC_APP_URL      = $LogicAppUrl
$env:LOGIC_APP_STATUS_URL = $LogicAppStatusUrl

Write-Log "Env vars set -- launching app"

# ── Step 6: Launch ────────────────────────────────────────────────────────────
Start-App
Write-Log "=== AVD Launcher Complete ==="
