/**
 * 后端本地资产准备脚本：
 * 1. 下载并校验默认开源多乐器音库 FluidR3Mono_GM.sf3 (MIT, 13.89 MB) 到 soundfonts/
 * 2. 将 spessasynth_lib@4.4.13 与 @tonejs/midi@2.0.28 本地化到 public/vendor/（完全离线可用，不修改现有 package.json 或 OSMD）
 * 3. 生成 UTF-8 with BOM 编码的 Windows 一键启动脚本 start.ps1（优先全屏/最大化拉起 Microsoft Edge Beta）
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SoundFontManager } from '../server/soundfont-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

async function ensureDefaultSoundFont() {
  const sfMgr = new SoundFontManager(ROOT_DIR);
  console.log('[1/3] 正在检查/下载默认开源音库 FluidR3Mono_GM.sf3 ...');
  const res = await sfMgr.downloadFromCatalog('fluidr3-mono-gm', { timeoutMs: 80_000 });
  console.log(
    `      完成：${res.item.fileName} (${res.item.sizeLabel}, alreadyInstalled=${res.alreadyInstalled})`
  );
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

async function vendorFrontendAudioPackages() {
  const vendorDir = path.join(ROOT_DIR, 'public', 'vendor');
  fs.mkdirSync(vendorDir, { recursive: true });

  const spessaDst = path.join(vendorDir, 'spessasynth_lib');
  const spessaBundleFlag = path.join(spessaDst, '.bundled-esm');
  const midiDst = path.join(vendorDir, 'tonejs-midi.js');

  if (fs.existsSync(spessaBundleFlag) && fs.existsSync(midiDst)) {
    console.log('[2/3] spessasynth_lib (自包含 ESM bundle) 与 tonejs-midi.js 已就绪，跳过下载。');
    return;
  }

  console.log('[2/3] 正在隔离拉取并打包 spessasynth_lib@4.4.13 (自包含浏览器 ESM) 与 @tonejs/midi@2.0.28 至 public/vendor/ ...');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-vendor-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'astra-vendor-fetch', private: true }, null, 2),
      'utf8'
    );
    execFileSync(
      'cmd.exe',
      ['/d', '/s', '/c', 'npm install --no-audit --no-fund --omit=dev spessasynth_lib@4.4.13 @tonejs/midi@2.0.28 esbuild'],
      { cwd: tmpDir, stdio: 'pipe', timeout: 85_000, windowsHide: true }
    );

    const nm = path.join(tmpDir, 'node_modules');
    fs.rmSync(spessaDst, { recursive: true, force: true });
    fs.mkdirSync(spessaDst, { recursive: true });

    // 打包 spessasynth_lib (+ spessasynth_core + stb-vorbis + fflate) 为单文件零依赖浏览器 ESM
    const esbuildMod = await import(pathToFileURL(path.join(nm, 'esbuild', 'lib', 'main.js')).href);
    const esbuild = esbuildMod.default || esbuildMod;
    const spessaEntry = path.join(nm, 'spessasynth_lib', 'dist', 'index.js');
    const bundleOut = path.join(spessaDst, 'index.js');
    await esbuild.build({
      entryPoints: [spessaEntry],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      minify: true,
      outfile: bundleOut
    });
    if (typeof esbuild.stop === 'function') {
      await esbuild.stop();
    }

    // 复制 AudioWorklet 处理器单文件（本身已自包含）
    const workletSrc = path.join(nm, 'spessasynth_lib', 'dist', 'spessasynth_processor.min.js');
    if (fs.existsSync(workletSrc)) {
      fs.copyFileSync(workletSrc, path.join(spessaDst, 'spessasynth_processor.min.js'));
    }
    fs.writeFileSync(spessaBundleFlag, 'spessasynth_lib@4.4.13\n', 'utf8');

    // 复制 @tonejs/midi 浏览器单文件包
    const midiCandidates = [
      path.join(nm, '@tonejs', 'midi', 'build', 'Midi.js'),
      path.join(nm, '@tonejs', 'midi', 'dist', 'Midi.js')
    ];
    const midiSrc = midiCandidates.find((p) => fs.existsSync(p));
    if (midiSrc) {
      fs.copyFileSync(midiSrc, midiDst);
    }

    console.log(
      `      完成：spessasynth_lib/index.js (${fs.statSync(bundleOut).size} bytes), spessasynth_processor.min.js (${fs.statSync(path.join(spessaDst, 'spessasynth_processor.min.js')).size} bytes), tonejs-midi.js (${fs.statSync(midiDst).size} bytes)`
    );
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
    } catch {
      // Windows 临时目录锁延迟释放时忽略
    }
  }
}

function writeStartPs1WithBom() {
  console.log('[3/3] 正在写入 UTF-8 with BOM 启动脚本 start.ps1 ...');
  const scriptContent = `# Astra Score Studio — Windows 一键启动脚本
# 自动在 http://127.0.0.1:4173 启动全栈服务并优先使用 Microsoft Edge Beta 全屏/最大化打开

$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ProjectRoot

$HostAddr = if ($env:HOST) { $env:HOST } else { '127.0.0.1' }
$Port = if ($env:PORT) { $env:PORT } else { '4173' }
$Url = "http://\${HostAddr}:\${Port}"

Write-Host "正在启动 Astra Score Studio ($Url) ..." -ForegroundColor Cyan

# 检查端口是否已被占用
$existing = Get-NetTCPConnection -LocalPort ([int]$Port) -State Listen -ErrorAction SilentlyContinue
$serverProc = $null
if ($existing) {
    Write-Host "检测到端口 $Port 已在监听，直接打开浏览器窗口。" -ForegroundColor Yellow
} else {
    $serverProc = Start-Process -FilePath 'node' -ArgumentList 'server/index.mjs' -WorkingDirectory $ProjectRoot -PassThru -NoNewWindow
    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 300
        try {
            $resp = Invoke-RestMethod -Uri "$Url/api/health?probe=0" -TimeoutSec 2
            if ($resp.ok) {
                $ready = $true
                break
            }
        } catch {
            # 继续等待服务就绪
        }
    }
    if (-not $ready) {
        Write-Warning "后端服务未能及时就绪，请检查控制台日志。"
    } else {
        Write-Host "后端服务已就绪：$Url" -ForegroundColor Green
    }
}

# 优先使用 Microsoft Edge Beta 打开（支持最大化启动）
$edgeBetaCandidates = @(
    "$env:ProgramFiles(x86)\\Microsoft\\Edge Beta\\Application\\msedge.exe",
    "$env:ProgramFiles\\Microsoft\\Edge Beta\\Application\\msedge.exe",
    "$env:LocalAppData\\Microsoft\\Edge Beta\\Application\\msedge.exe"
)
$edgeBeta = $edgeBetaCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($edgeBeta) {
    Write-Host "使用 Microsoft Edge Beta 打开：$Url" -ForegroundColor Green
    Start-Process -FilePath $edgeBeta -ArgumentList '--start-maximized', $Url
} else {
    Write-Host "未检测到 Edge Beta，使用系统默认浏览器打开：$Url" -ForegroundColor Yellow
    Start-Process $Url
}

if ($serverProc) {
    Write-Host "服务正在当前终端运行（按 Ctrl+C 停止）..." -ForegroundColor DarkGray
    Wait-Process -Id $serverProc.Id
}
`;

  // 严格写入 UTF-8 with BOM (EF BB BF) + CRLF，确保 Windows PowerShell 5.1 零中文乱码
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const body = Buffer.from(scriptContent.replace(/\r?\n/g, '\r\n'), 'utf8');
  fs.writeFileSync(path.join(ROOT_DIR, 'start.ps1'), Buffer.concat([bom, body]));
  console.log('      完成：start.ps1 (UTF-8 with BOM)');
}

await ensureDefaultSoundFont();
await vendorFrontendAudioPackages();
writeStartPs1WithBom();
