# Shared by NSIS and the Windows desktop process. Keep ASCII for Windows PowerShell 5.
# Only the child-process launcher consumes the private configuration. Never log URLs.
function ConvertTo-AIPhotoProxyUri([string]$Value) {
    $value = $Value.Trim()
    if (!$value) { return }
    if ($value -notmatch '://') { $value = 'http://' + $value }
    $uri = $null
    if (![Uri]::TryCreate($value, [UriKind]::Absolute, [ref]$uri)) { return }
    if ($uri.Scheme -notin @('http','https','socks5','socks5h') -or
        !$uri.Host -or $uri.Port -lt 1 -or $uri.Query -or $uri.Fragment -or
        $uri.AbsolutePath -notin @('', '/')) { return }
    return $uri
}

function Get-AIPhotoProxyConfig {
    param(
        [string]$HttpsProxy = $env:HTTPS_PROXY,
        [string]$HttpProxy = $env:HTTP_PROXY,
        [string]$AllProxy = $env:ALL_PROXY,
        [string]$NoProxy = $env:NO_PROXY,
        $Settings = (Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction SilentlyContinue)
    )
    $server = @{}
    if ($Settings.ProxyEnable -eq 1) {
        foreach ($entry in ([string]$Settings.ProxyServer).Split(';')) {
            $pair = $entry.Trim() -split '=',2
            if ($pair.Count -eq 1) { $server['default'] = $pair[0] }
            elseif ($pair[0].Trim() -in @('https','http')) { $server[$pair[0].Trim()] = $pair[1].Trim() }
        }
    }
    $system = $server['https'], $server['default'], $server['http'] | Where-Object { $_ } | Select-Object -First 1
    $source = 'system'
    if ($HttpsProxy -or $HttpProxy -or $AllProxy) { $source = 'environment' }
    $https = $HttpsProxy, $AllProxy, $HttpProxy, $system | Where-Object { $_ } | Select-Object -First 1
    $http = $HttpProxy, $AllProxy, $HttpsProxy, $server['http'], $system | Where-Object { $_ } | Select-Object -First 1
    if (!$https) {
        $status = if ($Settings.AutoConfigURL) { 'pac' } elseif ($Settings.ProxyEnable -eq 1) { 'unsupported' } else { 'direct' }
        return @{status=$status; source='none'}
    }
    $uri = ConvertTo-AIPhotoProxyUri $https
    if (!$uri) { return @{status='invalid';source=$source} }
    $bypass = $false
    foreach ($part in ($NoProxy -split '[,\s]+')) {
        $domain = ($part -replace ':443$','').TrimStart('*','.')
        if ($part -eq '*' -or ($domain -and (('chatgpt.com' -eq $domain) -or
            ('api.openai.com' -eq $domain) -or ('.chatgpt.com'.EndsWith(".$domain",[StringComparison]::OrdinalIgnoreCase)) -or
            ('.api.openai.com'.EndsWith(".$domain",[StringComparison]::OrdinalIgnoreCase))))) { $bypass = $true }
    }
    $config = @{status='configured';source=$source;https=$uri.AbsoluteUri;bypass=$bypass}
    $plain = ConvertTo-AIPhotoProxyUri $http
    if ($plain) { $config.http = $plain.AbsoluteUri }
    return $config
}

function Test-AIPhotoProxy($Config) {
    # This allowlist is also the public report schema. Do not send credentials to the UI.
    $report = @{status=$Config.status;source=$Config.source}
    if (!$Config.https) { return $report }
    $uri = [Uri]$Config.https
    $report.endpoint = $uri.Host + ':' + $uri.Port
    if ($Config.bypass) { $report.status='bypass'; return $report }
    $client = New-Object System.Net.Sockets.TcpClient
    $report.status = 'unreachable'
    try {
        $pending = $client.ConnectAsync($uri.DnsSafeHost,$uri.Port)
        if (!$pending.Wait(1600) -or !$client.Connected) { return $report }
        $report.status = 'tcp'
        if ($uri.Scheme -ne 'http') { return $report }
        # No tokens, credentials, TLS payload, or API calls. Only test the proxy tunnel.
        $request = [Text.Encoding]::ASCII.GetBytes("CONNECT chatgpt.com:443 HTTP/1.1`r`nHost: chatgpt.com:443`r`n`r`n")
        $stream = $client.GetStream()
        $stream.WriteTimeout = 1000
        $stream.Write($request,0,$request.Length)
        $reader = New-Object IO.StreamReader($stream,[Text.Encoding]::ASCII)
        $line = $reader.ReadLineAsync()
        $report.status = 'noResponse'
        if ($line.Wait(2500)) {
            $report.status = 'rejected'
            if ($line.Result -match '^HTTP/1\.[01] 2\d\d\b') { $report.status = 'tunnel' }
            elseif ($line.Result -match '^HTTP/1\.[01] 407\b') { $report.status = 'auth' }
        }
    } catch {
        # Raw exception messages may contain credentials or local paths.
    } finally { $client.Dispose() }
    return $report
}
