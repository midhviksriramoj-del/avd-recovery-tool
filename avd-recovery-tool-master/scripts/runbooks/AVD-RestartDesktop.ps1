# =============================================================================
# AVD-RestartDesktop.ps1
# Azure Automation Runbook -- PowerShell 7.2
#
# Logic:
#   VM running      --> Restart-AzVM   --> return "restarted"
#   VM stopped      --> Start-AzVM     --> return "started"
#   Anything else   --> return "escalated" (app raises ServiceNow ticket)
#
# Returns JSON consumed by the Logic App and passed back to the Electron app.
# =============================================================================

param(
    [Parameter(Mandatory=$true)]  [string]$UserUPN,
    [Parameter(Mandatory=$true)]  [string]$MachineName,
    [Parameter(Mandatory=$true)]  [string]$ResourceGroup,
    [Parameter(Mandatory=$true)]  [string]$SubscriptionId,
    [Parameter(Mandatory=$true)]  [string]$HostPoolName,
    [Parameter(Mandatory=$false)] [string]$Action = "fix"
)

$Result = [ordered]@{
    status      = "unknown"
    actionTaken = "None"
    message     = ""
    machineName = $MachineName
    userUPN     = $UserUPN
    timestamp   = (Get-Date -Format "yyyy-MM-ddTHH:mm:ssZ")
}

try {
    Write-Output "=== AVD-RestartDesktop Started ==="
    Write-Output "User    : $UserUPN"
    Write-Output "Machine : $MachineName"

    # ── Auth via Managed Identity ─────────────────────────────────────────────
    Connect-AzAccount -Identity -ErrorAction Stop | Out-Null
    Set-AzContext -SubscriptionId $SubscriptionId -ErrorAction Stop | Out-Null
    Write-Output "Auth OK"

    # ── Get VM power state ────────────────────────────────────────────────────
    $VM          = Get-AzVM -ResourceGroupName $ResourceGroup -Name $MachineName -Status -ErrorAction Stop
    $PowerState  = ($VM.Statuses | Where-Object { $_.Code -like "PowerState/*" }).DisplayStatus
    Write-Output "Power state: $PowerState"

    # ── Act based on power state ──────────────────────────────────────────────
    switch ($PowerState) {

        "VM running" {
            Write-Output "Restarting VM..."
            
          
            Stop-AzVM -ResourceGroupName $ResourceGroup -Name $MachineName -ErrorAction Stop | Out-Null    
 
            try {
                $startvm = Start-AzVM -ResourceGroupName $ResourceGroup -Name $MachineName -ErrorAction Stop -Confirm:$false -Force            
                if ($startvm.Status -eq "Succeeded") {
                    Write-Output "VM restarted successfully on $startvm.StartTime"
                    #verify the vm status in hostpool.
                    $sessionstat = Get-AzWvdSessionHost -ResourceGroupName $ResourceGroup -HostPoolName $HostPoolName -Name $MachineName -ErrorAction Stop
                    if ($sessionstat.SessionState -eq "Available") {
                        Write-Output "Session is now available."
                        $Result.status      = "restarted"
                        $Result.actionTaken = "Restarted"
                        $Result.message     = "Your desktop was restarted and is now available. Please try connecting now."
                    }
                    else {
                        Write-Output "Session is in state: $($sessionstat.SessionState). Please check the session status in the Azure portal."
                        $Result.status      = "escalated"
                        $Result.actionTaken = "None"
                        $Result.message     = "Automated recovery failed: $($_.Exception.Message)"
                    }
                }
               
            }
            catch {
                write-Output "ERROR: Failed to start VM. Escalating..."
                $Result.status  = "escalated"
                $Result.message = "Automated recovery failed: $($_.Exception.Message)"
            }


            Start-Sleep -Seconds 60
            $Result.status      = "restarted"
            $Result.actionTaken = "Restarted"
            $Result.message     = "Your desktop was restarted. Please try connecting now."
            Write-Output "Restart complete"
        }

        { $_ -in @("VM deallocated", "VM stopped") } {
            Write-Output "Starting VM..."
            try {
                $vmstat = Start-AzVM -ResourceGroupName $ResourceGroup -Name $MachineName -ErrorAction Stop -Confirm:$false -Force
                if ($vmstat.Status -eq "Succeeded") {
                    Write-Output "VM started successfully on $vmstat.StartTime"
                    $sessionstat = Get-AzWvdSessionHost -ResourceGroupName $ResourceGroup -HostPoolName $HostPoolName -Name $MachineName -ErrorAction Stop
                    if ($sessionstat.SessionState -eq "Available") {
                        Write-Output "Session is now available."
                        $Result.status      = "started"
                        $Result.actionTaken = "Started"
                        $Result.message     = "Your desktop was started and is now available. Please try connecting now."
                    }
                    }
                    else {
                        Write-Output "Session is in state: $($sessionstat.SessionState). Please check the session status in the Azure portal."
                        $Result.status      = "escalated"
                        $Result.actionTaken = "None"
                        $Result.message     = "Automated recovery failed: $($_.Exception.Message)"
                    }
            }
            catch {
                
            }
             
        }

        default {
            # VM in a transitional state -- let the app raise a ServiceNow ticket
            $Result.status  = "escalated"
            $Result.message = "VM is in state '$PowerState' and cannot be actioned automatically."
            Write-Output "Escalating -- VM in transitional state: $PowerState"
        }
    }

} catch {
    $Result.status  = "escalated"
    $Result.message = "Automated recovery failed: $($_.Exception.Message)"
    Write-Output "ERROR: $($_.Exception.Message)"
    Write-Error $_.Exception.Message
}

Write-Output "=== Result: $($Result.status) ==="
$Result | ConvertTo-Json -Depth 3
