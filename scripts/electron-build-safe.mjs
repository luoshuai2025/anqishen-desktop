import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '..')

const parseArgs = (argv) => {
  const args = {}
  for (const item of argv) {
    const match = item.match(/^--([^=]+)(?:=(.*))?$/)
    if (!match) continue
    args[match[1]] = match[2] ?? 'true'
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
const appDir = path.resolve(process.cwd(), args.app || '.')
const target = String(args.target || 'win').toLowerCase()
const unsigned = args.unsigned === 'true' || args.unsigned === '1'
const archOption = String(args.arch || '').toLowerCase()

const assertInside = (child, parent, label) => {
  const resolvedChild = path.resolve(child)
  const resolvedParent = path.resolve(parent)
  if (resolvedChild !== resolvedParent && !resolvedChild.startsWith(resolvedParent + path.sep)) {
    throw new Error(`Refusing to touch ${label} outside app directory: ${resolvedChild}`)
  }
  return resolvedChild
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const renameWithRetry = async (from, to, label) => {
  let lastError = null
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    try {
      await fs.promises.rename(from, to)
      return
    } catch (error) {
      lastError = error
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt === 10) break
      console.warn(`[safe-build] ${label} rename busy, retry ${attempt}/10: ${error.code}`)
      await sleep(attempt * 500)
    }
  }
  throw lastError
}
const removeDir = (dir, appRoot) => {
  const safeDir = assertInside(dir, appRoot, 'directory')
  if (!fs.existsSync(safeDir)) return
  fs.rmSync(safeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

const cleanupStaleDirs = (appRoot) => {
  for (const entry of fs.readdirSync(appRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (!/^\.release-(next|previous)-/.test(entry.name)) continue
    removeDir(path.join(appRoot, entry.name), appRoot)
  }
}

const isPublishArtifact = (name) => /\.(exe|blockmap|yml|dmg|zip|pkg)$/i.test(name)
const syncReleaseDirectory = async (nextDir, releaseDir, appDir) => {
  const backupDir = path.join(appDir, '.release-previous-fallback-' + Date.now() + '-' + process.pid)
  fs.mkdirSync(backupDir, { recursive: true })
  const movedOld = []
  const movedNew = []
  try {
    for (const name of fs.readdirSync(releaseDir).filter(isPublishArtifact)) {
      await renameWithRetry(path.join(releaseDir, name), path.join(backupDir, name), 'old artifact ' + name)
      movedOld.push(name)
    }
    for (const name of fs.readdirSync(nextDir).filter(isPublishArtifact)) {
      await renameWithRetry(path.join(nextDir, name), path.join(releaseDir, name), 'new artifact ' + name)
      movedNew.push(name)
    }
    removeDir(backupDir, appDir)
  } catch (error) {
    for (const name of [...movedNew].reverse()) removeDir(path.join(releaseDir, name), appDir)
    for (const name of [...movedOld].reverse()) {
      const from = path.join(backupDir, name)
      if (fs.existsSync(from)) await renameWithRetry(from, path.join(releaseDir, name), 'restore old artifact ' + name)
    }
    removeDir(backupDir, appDir)
    throw error
  }
}
const pruneIntermediateOutput = (releaseDir, appDir) => {
  if (!fs.existsSync(releaseDir)) return
  for (const entry of fs.readdirSync(releaseDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const name = entry.name
    const isIntermediate = name.startsWith('.') || name === 'win-unpacked' || name.startsWith('mac-') || name === 'linux-unpacked'
    if (!isIntermediate) continue
    try {
      removeDir(path.join(releaseDir, name), appDir)
    } catch (error) {
      console.warn(`[safe-build] intermediate output is in use and was left for the next build: ${name}`)
    }
  }
}
const collectFiles = (dir) => {
  const result = []
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else result.push(full)
    }
  }
  walk(dir)
  return result
}

const verifyOutput = (dir) => {
  if (!fs.existsSync(dir)) throw new Error(`Build output directory was not created: ${dir}`)
  const files = collectFiles(dir)
  const artifacts = files.filter((file) => /\.(exe|dmg|zip|yml|blockmap)$/i.test(file))
  if (!artifacts.length) throw new Error(`No package artifacts found in build output: ${dir}`)
  console.log(`[safe-build] verified ${artifacts.length} artifact(s) in ${dir}`)
}

const builderCli = path.join(appDir, 'node_modules', 'electron-builder', 'cli.js')
if (!fs.existsSync(builderCli)) throw new Error(`electron-builder not found: ${builderCli}`)

const releaseDir = path.join(appDir, 'release')
const nextDir = path.join(appDir, `.release-next-${Date.now()}-${process.pid}`)
const previousDir = path.join(appDir, `.release-previous-${Date.now()}-${process.pid}`)
assertInside(releaseDir, appDir, 'release directory')
assertInside(nextDir, appDir, 'next directory')
assertInside(previousDir, appDir, 'previous directory')
cleanupStaleDirs(appDir)

const builderArgs = [
  '--config.directories.output=' + nextDir,
  '--publish',
  'never',
]
const electronDist = process.env.AQS_ELECTRON_DIST || process.env.ELECTRON_DIST_PATH
if (electronDist) {
  const resolvedElectronDist = path.resolve(electronDist)
  if (!fs.existsSync(resolvedElectronDist)) throw new Error(`Electron dist path does not exist: ${resolvedElectronDist}`)
  builderArgs.push('--config.electronDist=' + resolvedElectronDist)
}

if (target === 'win') {
  builderArgs.push('--win', 'nsis')
} else if (target === 'mac') {
  builderArgs.push('--mac')
  if (archOption === 'current') builderArgs.push(process.arch === 'arm64' ? '--arm64' : '--x64')
  else if (archOption === 'x64') builderArgs.push('--x64')
  else if (archOption === 'arm64') builderArgs.push('--arm64')
  // 在非 macOS 平台（如 Linux CI）上构建 mac 包时，dmg 需要 hdiutil 无法生成，
  // 通过 AQS_MAC_TARGET_OVERRIDE 把 target 收窄到 zip。
  const macTargetOverride = String(process.env.AQS_MAC_TARGET_OVERRIDE || '').trim()
  if (macTargetOverride) {
    console.log(`[safe-build] mac target override: ${macTargetOverride}`)
    builderArgs.push('--config.mac.target=' + macTargetOverride)
    builderArgs.push('--config.mac.notarize=false')
  }
} else {
  throw new Error(`Unsupported target: ${target}`)
}

const env = { ...process.env }
env.GITHUB_REPOSITORY = env.GITHUB_REPOSITORY || 'luowei_12138/anqishen-admin-console'
if (target === 'mac') {
  const publicKeyFile = path.join(appDir, 'build', 'sparkle-public-key.txt')
  if (!env.SPARKLE_PUBLIC_ED_KEY && fs.existsSync(publicKeyFile)) env.SPARKLE_PUBLIC_ED_KEY = fs.readFileSync(publicKeyFile, 'utf8').trim()
  if (env.SPARKLE_PUBLIC_ED_KEY) {
    const updateBase = String(env.AQS_MAC_UPDATE_BASE || 'http://192.168.2.163:8787/desktop-updates').replace(/\/+$/, '')
    env.SPARKLE_FEED_URL = env.SPARKLE_FEED_URL || (updateBase + '/appcast-<arch>.xml')
    env.SPARKLE_DOWNLOAD_URL = env.SPARKLE_DOWNLOAD_URL || updateBase
    console.log('[safe-build] Sparkle auto-update enabled')
  } else if (env.AQS_REQUIRE_SPARKLE === '1') {
    // 需要自动更新的正式发布场景：明确要求公钥，缺失则失败
    throw new Error('macOS Sparkle 构建缺少 SPARKLE_PUBLIC_ED_KEY 或 build/sparkle-public-key.txt')
  } else {
    // 未配置公钥时降级为「不含自动更新」的包，避免内部测试/交叉构建被打断
    console.warn('[safe-build] SPARKLE_PUBLIC_ED_KEY 未配置，本次构建不包含自动更新（如需请设置 AQS_REQUIRE_SPARKLE=1）')
  }
}
if (unsigned) env.CSC_IDENTITY_AUTO_DISCOVERY = 'false'

console.log(`[safe-build] app=${appDir}`)
console.log(`[safe-build] target=${target} output=${nextDir}`)
const result = spawnSync(process.execPath, [builderCli, ...builderArgs], {
  cwd: appDir,
  stdio: 'inherit',
  env,
})

if (result.error) {
  removeDir(nextDir, appDir)
  throw result.error
}
if (result.status !== 0) {
  removeDir(nextDir, appDir)
  process.exit(result.status ?? 1)
}

if (target === 'mac' && env.AQS_SKIP_SPARKLE_APPCAST !== '1') {
  const appcastScript = path.join(projectRoot, 'scripts', 'generate-sparkle-appcast.mjs')
  const appcastResult = spawnSync(process.execPath, [appcastScript, '--release-dir=' + nextDir, '--app=' + appDir], {
    cwd: appDir,
    stdio: 'inherit',
    env,
  })
  if (appcastResult.error) { removeDir(nextDir, appDir); throw appcastResult.error }
  if (appcastResult.status !== 0) { removeDir(nextDir, appDir); process.exit(appcastResult.status ?? 1) }
}
try {
  verifyOutput(nextDir)
  const hadPrevious = fs.existsSync(releaseDir)
  if (hadPrevious) {
    try {
      await renameWithRetry(releaseDir, previousDir, 'release')
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error
      console.warn('[safe-build] release directory is in use; switching to per-artifact cleanup')
      await syncReleaseDirectory(nextDir, releaseDir, appDir)
      removeDir(nextDir, appDir)
      pruneIntermediateOutput(releaseDir, appDir)
      console.log(`[safe-build] release directory now contains only the latest build: ${releaseDir}`)
      process.exit(0)
    }
  }
  try {
    await renameWithRetry(nextDir, releaseDir, 'next release')
  } catch (error) {
    if (hadPrevious && fs.existsSync(previousDir)) await renameWithRetry(previousDir, releaseDir, 'restore release')
    throw error
  }
  if (hadPrevious) removeDir(previousDir, appDir)
  pruneIntermediateOutput(releaseDir, appDir)
  console.log(`[safe-build] release directory now contains only the latest build: ${releaseDir}`)
} catch (error) {
  removeDir(nextDir, appDir)
  console.error(`[safe-build] failed to publish build output: ${error.stack || error.message}`)
  process.exit(1)
}
