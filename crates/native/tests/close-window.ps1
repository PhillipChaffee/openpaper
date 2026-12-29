param([Parameter(Mandatory=$true)][string]$Executable)
$ErrorActionPreference = 'Stop'
$reader = Start-Process -FilePath $Executable -PassThru
try {
    if (-not $reader.WaitForInputIdle(10000)) { throw 'Reader window did not become idle' }
    $reader.Refresh()
    if (-not $reader.CloseMainWindow()) { throw 'Reader did not accept normal close' }
    if (-not $reader.WaitForExit(10000)) { throw 'Reader did not exit' }
    exit $reader.ExitCode
} finally {
    if (-not $reader.HasExited) { $reader.Kill() }
}
