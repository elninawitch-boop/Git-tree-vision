param(
  [string]$SourceDir = "",
  [string]$TargetDir = "",
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

if (-not $TargetDir) {
  $TargetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\git-graph"
}

function Write-Step([string]$msg) {
  Write-Host "[Git Tree Vision] $msg" -ForegroundColor Cyan
}

function Write-Ok([string]$msg) {
  Write-Host "[OK] $msg" -ForegroundColor Green
}

function Write-WarnMsg([string]$msg) {
  Write-Host "[WARN] $msg" -ForegroundColor Yellow
}

function Write-ErrMsg([string]$msg) {
  Write-Host "[ERROR] $msg" -ForegroundColor Red
}

if ($Uninstall) {
  Write-Step "正在卸载 Git Tree Vision 插件..."
  if (Test-Path -LiteralPath $TargetDir) {
    Remove-Item -LiteralPath $TargetDir -Recurse -Force
    Write-Ok "已删除插件目录：$TargetDir"
  } else {
    Write-WarnMsg "未找到已安装的插件目录：$TargetDir"
  }
  Write-Host "提示：如需同时清理最近仓库记录与配置，可手动删除：$env:USERPROFILE\.gemini\config\plugin-data\git-graph"
  exit 0
}

Write-Host "==================================================" -ForegroundColor Cyan
Write-Host "  Git Tree Vision - Antigravity 插件一键安装程序" -ForegroundColor Cyan
Write-Host "==================================================" -ForegroundColor Cyan

# 1. Check Node.js 22+
Write-Step "检查 Node.js 环境..."
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-ErrMsg "未检测到 Node.js。请先安装 Node.js 22 或更高版本：https://nodejs.org/"
  exit 1
}
$nodeVerRaw = (& node -v).Trim()
if ($nodeVerRaw -match '^v(\d+)') {
  $nodeMajor = [int]$Matches[1]
  if ($nodeMajor -lt 22) {
    Write-ErrMsg "当前 Node.js 版本为 $nodeVerRaw，需要 Node.js 22 或更高版本：https://nodejs.org/"
    exit 1
  }
  Write-Ok "Node.js $nodeVerRaw"
} else {
  Write-WarnMsg "无法解析 Node.js 版本（$nodeVerRaw），将继续尝试安装。"
}

# 2. Check Git
Write-Step "检查 Git 环境..."
$gitCmd = Get-Command git -ErrorAction SilentlyContinue
if (-not $gitCmd) {
  Write-ErrMsg "未检测到 Git。请先安装 Git：https://git-scm.com/"
  exit 1
}
$gitVerRaw = (& git --version).Trim()
Write-Ok $gitVerRaw

# 3. Resolve source directory (local repo or remote download)
function Test-ValidSourceDir([string]$dir) {
  if (-not $dir -or -not (Test-Path -LiteralPath $dir)) { return $false }
  $required = @(
    "plugin.json",
    "mcp_config.json",
    "dist\server.mjs",
    "dist\app.html"
  )
  foreach ($rel in $required) {
    if (-not (Test-Path -LiteralPath (Join-Path $dir $rel))) { return $false }
  }
  return $true
}

$resolvedSrc = ""
$tempRoot = ""

if ($SourceDir) {
  $candidate = $SourceDir.Trim().TrimEnd('\', '/')
  if (Test-ValidSourceDir $candidate) {
    $resolvedSrc = (Resolve-Path -LiteralPath $candidate).Path
  }
}

if (-not $resolvedSrc -and $PSScriptRoot) {
  $parentDir = Split-Path -Parent $PSScriptRoot
  if (Test-ValidSourceDir $parentDir) {
    $resolvedSrc = (Resolve-Path -LiteralPath $parentDir).Path
  }
}

try {
  if (-not $resolvedSrc) {
    Write-Step "当前目录不含完整插件文件，正在从 GitHub 下载最新版 main..."
    $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("gtv-install-" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))
    New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null

    $cloneDir = Join-Path $tempRoot "repo"
    $cloned = $false
    try {
      & git clone --depth 1 --branch main https://github.com/elninawitch-boop/Git-tree-vision.git $cloneDir
      if ($LASTEXITCODE -eq 0 -and (Test-ValidSourceDir $cloneDir)) {
        $resolvedSrc = $cloneDir
        $cloned = $true
      }
    } catch {
      $cloned = $false
    }

    if (-not $cloned) {
      Write-Step "改用 ZIP 方式下载最新版 main..."
      $zipPath = Join-Path $tempRoot "main.zip"
      $extractDir = Join-Path $tempRoot "extracted"
      Invoke-WebRequest -Uri "https://github.com/elninawitch-boop/Git-tree-vision/archive/refs/heads/main.zip" -OutFile $zipPath -UseBasicParsing
      Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
      $nested = Join-Path $extractDir "Git-tree-vision-main"
      if (-not (Test-ValidSourceDir $nested)) {
        Write-ErrMsg "下载的压缩包缺少必要的运行时文件（dist/server.mjs 或 dist/app.html）。"
        exit 1
      }
      $resolvedSrc = $nested
    }
  }

  Write-Step "安装来源：$resolvedSrc"
  Write-Step "目标目录：$TargetDir"

  # 4. Ensure TargetDir is a real directory (not an NTFS junction/symlink)
  if (Test-Path -LiteralPath $TargetDir) {
    $item = Get-Item -LiteralPath $TargetDir -Force
    if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
      Write-WarnMsg "检测到目标路径为符号链接/目录联接（Antigravity 会跳过），正在替换为真实目录..."
      [System.IO.Directory]::Delete($TargetDir, $false)
    }
  }
  New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null

  # 5. Copy runtime files
  Write-Step "正在复制插件运行时文件..."
  $rootFiles = @("plugin.json", "mcp_config.json", "LICENSE", "THIRD-PARTY-NOTICES.md")
  foreach ($f in $rootFiles) {
    $srcFile = Join-Path $resolvedSrc $f
    if (Test-Path -LiteralPath $srcFile) {
      Copy-Item -LiteralPath $srcFile -Destination $TargetDir -Force
    }
  }

  $folders = @("dist", "assets", "skills")
  foreach ($folder in $folders) {
    $srcFolder = Join-Path $resolvedSrc $folder
    if (Test-Path -LiteralPath $srcFolder) {
      $dstFolder = Join-Path $TargetDir $folder
      if (Test-Path -LiteralPath $dstFolder) {
        Remove-Item -LiteralPath $dstFolder -Recurse -Force
      }
      Copy-Item -LiteralPath $srcFolder -Destination $TargetDir -Recurse -Force
    }
  }

  # 6. Verify installation
  Write-Step "校验已安装文件..."
  $verifyFiles = @("plugin.json", "mcp_config.json", "dist\server.mjs", "dist\app.html")
  foreach ($rel in $verifyFiles) {
    $full = Join-Path $TargetDir $rel
    if (-not (Test-Path -LiteralPath $full)) {
      Write-ErrMsg "校验失败，缺少文件：$full"
      exit 1
    }
  }

  $pluginVer = "unknown"
  try {
    $pj = Get-Content -LiteralPath (Join-Path $TargetDir "plugin.json") -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($pj.version) { $pluginVer = $pj.version }
  } catch {
    # ignore version parse error
  }

  Write-Host ""
  Write-Ok "Git Tree Vision v$pluginVer 安装完成！"
  Write-Host "  安装位置：$TargetDir"
  Write-Host "  下一步  ：请重启 Antigravity（或重载插件），然后从右侧辅助面板 '+' 菜单或左侧 Plugins 打开 Git Graph。" -ForegroundColor Green
  Write-Host ""
} finally {
  if ($tempRoot -and (Test-Path -LiteralPath $tempRoot)) {
    Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
