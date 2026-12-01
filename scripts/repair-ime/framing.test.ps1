param([Parameter(Mandatory=$true)][string]$HostExe)
$process = New-Object Diagnostics.Process
$process.StartInfo.FileName = $HostExe
$process.StartInfo.UseShellExecute = $false
$process.StartInfo.RedirectStandardInput = $true
$process.StartInfo.RedirectStandardOutput = $true
$process.StartInfo.CreateNoWindow = $true
if (-not $process.Start()) { throw 'Host did not start' }
try {
    # Invalid enum guarantees this test never calls an IME API.
    $payload = [Text.Encoding]::UTF8.GetBytes('{"mode":"invalid","deadlineMs":0}')
    $inputStream = $process.StandardInput.BaseStream
    $length = [BitConverter]::GetBytes([uint32]$payload.Length)
    $inputStream.Write($length, 0, 4)
    $inputStream.Write($payload, 0, $payload.Length)
    $inputStream.Flush()
    $process.StandardInput.Close()
    $outputStream = $process.StandardOutput.BaseStream
    $header = New-Object byte[] 4
    if ($outputStream.Read($header, 0, 4) -ne 4) { throw 'Missing frame header' }
    $size = [BitConverter]::ToUInt32($header, 0)
    if ($size -gt 128) { throw 'Oversized response' }
    $body = New-Object byte[] $size
    $offset = 0
    while ($offset -lt $size) {
        $read = $outputStream.Read($body, $offset, $size - $offset)
        if ($read -eq 0) { throw 'Truncated response' }
        $offset += $read
    }
    $result = [Text.Encoding]::UTF8.GetString($body) | ConvertFrom-Json
    if ($result.status -ne 'invalid_request') { throw "Unexpected status: $($result.status)" }
    if (-not $process.WaitForExit(2000)) { throw 'Host did not exit' }
    Write-Output 'Native framing: PASS (invalid enum, no IME call)'
}
finally {
    if (-not $process.HasExited) { $process.Kill() }
    $process.Dispose()
}
