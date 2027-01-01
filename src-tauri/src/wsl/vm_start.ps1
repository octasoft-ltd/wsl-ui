# The protected vmmemWSL process belongs to session 0. Its owner cannot
# identify the WSL user, so only a verified local WSL2 host can corroborate
# its timestamp. Never emit command lines, SIDs or VM identifiers.
$ErrorActionPreference = 'Stop'
$session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
$userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$filter = "Name='vmmemWSL' OR (Name='wslhost.exe' AND SessionId=$session)"
$processes = Get-CimInstance -ClassName Win32_Process -Filter $filter -Property Name,CreationDate,CommandLine,ProcessId -OperationTimeoutSec 5 |
    Sort-Object CreationDate
$localVm = $null
foreach ($process in $processes) {
    if ($process.Name -eq 'wslhost.exe') {
        # A WSL1 host does not establish that this user has a utility VM.
        if (!$process.CommandLine) { throw 'Cannot verify WSL host arguments' }
        if ($process.CommandLine -notmatch '(?:^|\s)--vm-id\s+(\S+)') { continue }
        $vm = [guid]$Matches[1]
        # Owner lookup is expensive. Once the oldest local host is verified,
        # further hosts of that VM cannot change the result.
        if ($vm -eq [guid]::Empty -or $vm -eq $localVm) { continue }
        $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -OperationTimeoutSec 3
        if ($owner.ReturnValue -ne 0 -or !$owner.Sid) { throw 'Cannot verify WSL host owner' }
        if ($owner.Sid -ne $userSid) { continue }
        if ($localVm) { throw 'Conflicting WSL host VM identifiers' }
        $localVm = $vm
    }
    $utc = $process.CreationDate.ToUniversalTime().ToString('o')
    "$($process.Name) $utc"
}
