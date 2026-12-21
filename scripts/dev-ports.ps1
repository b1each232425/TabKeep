function Test-TabKeepDevPort {
  param([int] $Port, [bool] $Desktop)

  # Windows 上部分监听器允许重复绑定，保留端口则没有监听进程，需同时检查。
  if ($Port -in [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port) {
    return $false
  }
  $Addresses = @([Net.IPAddress]::Loopback)
  if ($Desktop -and [Net.Sockets.Socket]::OSSupportsIPv6) {
    $Addresses += [Net.IPAddress]::IPv6Loopback
  }
  foreach ($Address in $Addresses) {
    $Listener = [Net.Sockets.TcpListener]::new($Address, $Port)
    try {
      $Listener.ExclusiveAddressUse = $true
      $Listener.Start()
    } catch [Net.Sockets.SocketException] {
      return $false
    } finally {
      $Listener.Stop()
    }
  }
  return $true
}

function Get-TabKeepDevPorts {
  param([bool] $Backend, [bool] $Service, [bool] $Desktop, [bool] $Eval)

  $Ports = [ordered]@{ Backend = 38471; Service = 38472; Desktop = 38474; Eval = 38475 }
  $Enabled = @{ Backend = $Backend; Service = $Service; Desktop = $Desktop; Eval = $Eval }
  $Next = 38477
  foreach ($Name in @($Ports.Keys)) {
    if (!$Enabled[$Name]) { continue }
    $Default = $Ports[$Name]
    if (Test-TabKeepDevPort $Default ($Name -eq "Desktop")) { continue }
    while ($Next -le 38576 -and !(Test-TabKeepDevPort $Next ($Name -eq "Desktop"))) {
      $Next++
    }
    if ($Next -gt 38576) { throw "No free TabKeep dev port for $Name (38477-38576)." }
    Write-Warning "TabKeep $Name : $Default -> $Next"
    $Ports[$Name] = $Next
    $Next++
  }
  return $Ports
}
