# Publish dsh-subs to npm, then add `npm` + `version` to the pending marketplace PR.
#
#   pwsh -File scripts\publish-npm.ps1              # after `npm login --auth-type=web`
#   pwsh -File scripts\publish-npm.ps1 -Otp 123456  # when the account has 2FA on publish
#
# The npm CLI lives at H:\ds\tools\npm (downloaded from the registry, run by the
# node that ships inside DSH), because this machine has no npm on PATH.

param(
  [string]$Otp = '',
  [string]$Version = '',
  [switch]$SkipRegistry
)

$ErrorActionPreference = 'Stop'
$node = 'G:\DEEPSEEK\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
$npm = 'H:\ds\tools\npm\bin\npm-cli.js'
$repo = 'H:\ds\dsh-subs'
$owner = 'sdwy4414'
$upstream = 'zhu1090093659'
$branch = 'add-dsh-subs'

Set-Location $repo
if (-not $Version) { $Version = (Get-Content package.json -Raw | ConvertFrom-Json).version }
"publishing dsh-subs@$Version"

if (-not $SkipRegistry) {
  $publishArgs = @($npm, 'publish', '--access', 'public', '--registry', 'https://registry.npmjs.org')
  if ($Otp) { $publishArgs += "--otp=$Otp" }
  & $node @publishArgs
  if ($LASTEXITCODE -ne 0) { throw "npm publish failed with exit code $LASTEXITCODE" }
  "published"
}

# --- put the exact version into the pending registration PR -------------------
$cred = "protocol=https`nhost=github.com`n`n" | git credential fill
$token = ($cred | Select-String '^password=').Line -replace '^password=', ''
$headers = @{ Authorization = "token $token"; 'User-Agent' = 'dsh-subs-publish'; 'Accept' = 'application/vnd.github+json' }

$path = "https://api.github.com/repos/$owner/dsh-community-plugins/contents/community.json?ref=$branch"
$cur = Invoke-RestMethod -Uri $path -Headers $headers -TimeoutSec 60
$text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($cur.content))

$block = [regex]::Match($text, '(?s)  \{\r?\n    "id": "dsh-subs",.*?\n  \}')
if (-not $block.Success) { throw 'dsh-subs entry not found in community.json' }
$old = $block.Value
if ($old -match '"npm"') { "entry already carries npm; nothing to patch"; return }

$new = $old -replace '("repo": "https://github.com/sdwy4414/dsh-subs",)', ('$1' + "`n    `"npm`": `"dsh-subs`",`n    `"version`": `"$Version`",")
$text = $text.Replace($old, $new)
# 一次注册只该动一条：顺手把"两个对象挤在同一行"这类格式事故修平，
# 否则审核看到的是 +13/-0 里夹着一行被改写的邻居。
$text = $text.Replace("  },  {", "  },`n  {")

$json = $text | ConvertFrom-Json
$entry = $json | Where-Object { $_.id -eq 'dsh-subs' }
if ($entry.npm -ne 'dsh-subs' -or $entry.version -ne $Version) { throw 'patched entry did not round-trip' }

$payload = @{
  message = "register dsh-subs $Version from npm"
  content = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($text))
  sha     = $cur.sha
  branch  = $branch
} | ConvertTo-Json -Compress
$put = Invoke-RestMethod -Uri "https://api.github.com/repos/$owner/dsh-community-plugins/contents/community.json" -Method Put -Headers $headers -Body ([Text.Encoding]::UTF8.GetBytes($payload)) -ContentType 'application/json; charset=utf-8' -TimeoutSec 120
"patched community.json: $($put.commit.sha)"

$pr = Invoke-RestMethod -Uri "https://api.github.com/repos/$upstream/dsh-community-plugins/pulls?head=${owner}:$branch" -Headers $headers -TimeoutSec 60
if ($pr.Count) { "PR: $($pr[0].html_url)" }
