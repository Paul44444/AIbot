# AIbot-Begleiter: runs beside Cyberpunk 2077 while the AIbot mod is on. A mod can't go online, so this does it:
#  - lines the mod writes to requests.tsv are translated by the AIbot (German) into translations.tsv;
#  - the words in words.tsv go to the AIbot library ("cp-cyberpunk2077"), the words there come back in cloud.tsv.
# The AIbot password is asked once and kept in passwort.dat, encrypted for this Windows user (DPAPI).

$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$api = 'https://aibot1-red.vercel.app'
$target = 'German'
$video = 'cp-cyberpunk2077'
$utf8 = New-Object System.Text.UTF8Encoding $false
$file = { param($name) Join-Path $dir $name }
$stamp = { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }

function Read-Text($name) {
    $path = & $file $name
    if (-not (Test-Path $path)) { return '' }
    for ($i = 0; $i -lt 5; $i++) {
        try { return [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) } catch { Start-Sleep -Milliseconds 100 }
    }
    return ''
}

function Write-Text($name, $text) {
    $path = & $file $name
    $temp = "$path.tmp"
    for ($i = 0; $i -lt 5; $i++) {
        # The mod may be reading it just then.
        try { [IO.File]::WriteAllText($temp, $text, $utf8); Move-Item -Force $temp $path; return } catch { Start-Sleep -Milliseconds 100 }
    }
}

function Clean($value) { return ([string]$value -replace '[\t\r\n]+', ' ') }

function Post($path, $body) {
    $bytes = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Depth 6 -Compress))
    return Invoke-RestMethod -Method Post -Uri "$api/api/$path" -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec 30
}

Write-Host ''
Write-Host '  AIbot-Begleiter für Cyberpunk 2077' -ForegroundColor Red
Write-Host '  Lass dieses Fenster beim Spielen offen. Beenden: Fenster schließen.'
Write-Host ''

# The password (empty: no cloud, only the translations).
$passwordFile = & $file 'passwort.dat'
$password = ''
if (Test-Path $passwordFile) {
    try {
        $secure = Get-Content $passwordFile | ConvertTo-SecureString
        $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
    } catch { Remove-Item $passwordFile }
}
if (-not (Test-Path $passwordFile)) {
    $secure = Read-Host '  AIbot-Passwort (für die Vokabeln in der Cloud; leer lassen = nur auf diesem PC)' -AsSecureString
    $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
    if ($password) { $secure | ConvertFrom-SecureString | Set-Content $passwordFile }
}

$state = if ($password) { 'Cloud: verbinde ...' } else { 'Cloud aus (kein Passwort): Wörter nur auf diesem PC' }
$done = @{}
$failed = @{}
foreach ($line in ((Read-Text 'translations.tsv') -split "`n")) {
    $tab = $line.IndexOf("`t")
    if ($tab -gt 0) { $done[$line.Substring(0, $tab)] = $true }
}
$remote = @{}
$wordsStamp = ''
$lastSync = [DateTime]::MinValue
$videoSent = $false

function Sync {
    $entries = New-Object System.Collections.ArrayList
    $now = & $stamp
    if (-not $script:videoSent) {
        [void]$entries.Add(@{ id = "video:$video"; updatedAt = $now; kind = 'video'; data = @{
            id = $video; title = 'Cyberpunk 2077'; channelTitle = 'Spiel (AIbot-Mod)'; thumbnail = ''; duration = 0; watchedAt = $now } })
    }
    foreach ($row in ((Read-Text 'words.tsv') -split "`n")) {
        $f = $row.TrimEnd("`r") -split "`t"
        if ($f.Count -lt 7 -or -not $f[0]) { continue }
        $id = "word:${video}:$($f[0])"
        $updatedAt = [long]$f[5]
        if ($script:remote.ContainsKey($id) -and $script:remote[$id] -ge $updatedAt) { continue }
        if ($f[6] -eq '1') { [void]$entries.Add(@{ id = $id; updatedAt = $updatedAt; deleted = $true }); continue }
        [void]$entries.Add(@{ id = $id; updatedAt = $updatedAt; kind = 'word'; video = $video; data = @{
            word = $f[0]; pronunciation = $f[1]; translation = $f[2]; at = 0; line = $f[3]; addedAt = [long]$f[4] } })
    }
    try {
        $reply = Post 'brain' @{ task = 'sync'; op = 'library'; password = $password; entries = @($entries) }
    } catch {
        $code = $null
        try { $code = [int]$_.Exception.Response.StatusCode } catch { }
        if ($code -eq 401) {
            $script:state = 'Cloud: falsches Passwort (passwort.dat löschen, Begleiter neu starten)'
            $script:password = ''
        } else { $script:state = "Cloud: nicht erreichbar ($($_.Exception.Message))" }
        return
    }
    $script:videoSent = $true
    $rows = New-Object System.Collections.ArrayList
    $prefix = "word:${video}:"
    foreach ($entry in @($reply.library)) {
        if (-not $entry -or -not $entry.id -or -not $entry.id.StartsWith($prefix)) { continue }
        $script:remote[$entry.id] = [long]$entry.updatedAt
        $word = $entry.id.Substring($prefix.Length)
        if ($entry.deleted) { [void]$rows.Add("$word`t`t`t`t0`t$($entry.updatedAt)`t1"); continue }
        $d = $entry.data
        [void]$rows.Add(((Clean $word), (Clean $d.pronunciation), (Clean $d.translation), (Clean $d.line), [long]$d.addedAt, [long]$entry.updatedAt, '0') -join "`t")
    }
    Write-Text 'cloud.tsv' (($rows -join "`n") + "`n")
    $kept = @($rows | Where-Object { $_ -notmatch "`t1$" }).Count
    $script:state = "Cloud: $kept Wörter, abgeglichen $(Get-Date -Format 'HH:mm')"
}

while ($true) {
    # Translations of the new lines.
    foreach ($line in ((Read-Text 'requests.tsv') -split "`n")) {
        $text = $line.TrimEnd("`r").Trim()
        if (-not $text -or $done.ContainsKey($text) -or ($failed[$text] -ge 2)) { continue }
        try {
            $reply = Post 'word-info' @{ translate = $text; target = $target }
            $translation = Clean $reply.translation
            [IO.File]::AppendAllText((& $file 'translations.tsv'), "$(Clean $text)`t$translation`n", $utf8)
            $done[$text] = $true
            Write-Host "  $text" -ForegroundColor Gray
            Write-Host "  $translation"
        } catch {
            $failed[$text] = 1 + [int]$failed[$text]
            Write-Host "  Übersetzung fehlgeschlagen: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }
    # The words: at once when words.tsv changed, else every minute (for words picked on other computers).
    if ($password) {
        $path = & $file 'words.tsv'
        $now = if (Test-Path $path) { (Get-Item $path).LastWriteTimeUtc.Ticks.ToString() } else { '' }
        if ($now -ne $wordsStamp -or ((Get-Date) - $lastSync).TotalSeconds -gt 60) {
            $wordsStamp = $now
            $lastSync = Get-Date
            try { Sync } catch { $state = "Cloud: Fehler ($($_.Exception.Message))" }
            Write-Host "  $state" -ForegroundColor DarkCyan
        }
    }
    try { Write-Text 'companion.txt' "$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())`n$state`n" } catch { }
    Start-Sleep -Milliseconds 700
}
