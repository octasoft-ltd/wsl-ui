# A transient wsl.exe is only a client. The service and generic vmmem can
# outlive this VM. CreationDate is available via CIM even when Get-Process
# cannot read StartTime on the protected vmmemWSL process.
$ErrorActionPreference = 'Stop'
$session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
$filter = "Name='vmmemWSL' OR (Name='wslhost.exe' AND SessionId=$session)"
$processes = Get-CimInstance -ClassName Win32_Process -Filter $filter -Property Name,CreationDate -OperationTimeoutSec 5
foreach ($process in $processes) {
    $utc = $process.CreationDate.ToUniversalTime().ToString('o')
    "$($process.Name) $utc"
}
