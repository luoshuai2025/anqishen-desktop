import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const appDir = __dirname
const projectRoot = path.resolve(appDir, '../..')
const staging = path.join(appDir, 'staging')

const assertInside = (child, parent) => {
  const c = path.resolve(child)
  const p = path.resolve(parent)
  if (c !== p && !c.startsWith(p + path.sep)) throw new Error(`refusing to touch outside ${p}: ${c}`)
}

assertInside(staging, appDir)
if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true })
fs.mkdirSync(path.join(staging, 'agent'), { recursive: true })

// Agent 解压目录按当前构建平台选择（Windows / macOS）
const agentDist = path.join(projectRoot, 'agent-go', 'dist')
const compareVersionNames = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
const latestMatching = (directory, pattern) => {
  if (!fs.existsSync(directory)) return ''
  return fs.readdirSync(directory).filter((name) => pattern.test(name)).sort(compareVersionNames).at(-1) || ''
}

const agentTargetDir = path.join(staging, 'agent')
// 目标平台优先由 AQS_TARGET_PLATFORM 指定（交叉构建时需要），否则取当前平台
const targetPlatform = String(process.env.AQS_TARGET_PLATFORM || process.platform).toLowerCase()
// 目标架构：CI 上交叉构建时用 AQS_TARGET_ARCH 覆盖（arm64 / x64）
const targetArchInput = String(process.env.AQS_TARGET_ARCH || '').toLowerCase()
const targetArch = targetArchInput === 'arm64' || targetArchInput === 'x64'
  ? targetArchInput
  : (process.arch === 'arm64' ? 'arm64' : 'x64')

if (targetPlatform === 'win32') {
  const latestAgentDir = latestMatching(agentDist, /^anqishen-agent-windows-amd64-\d+\.\d+\.\d+$/)
  if (!latestAgentDir) throw new Error('没有找到 Windows Agent 解压目录，请先运行 npm run package:agent-go')
  const unpackedAgentDir = path.join(agentDist, latestAgentDir)
  for (const name of ['anqishen-agent.exe', 'install-service.cmd', 'uninstall-service.cmd']) {
    const source = path.join(unpackedAgentDir, name)
    if (!fs.existsSync(source)) throw new Error(`缺少 Agent 文件: ${source}`)
    fs.copyFileSync(source, path.join(agentTargetDir, name))
  }
} else if (targetPlatform === 'darwin') {
  const goArch = targetArch === 'arm64' ? 'arm64' : 'amd64'
  const latestAgentDir = latestMatching(agentDist, new RegExp(`^anqishen-agent-darwin-${goArch}-\\d+\\.\\d+\\.\\d+$`))
  if (!latestAgentDir) throw new Error(`没有找到 macOS ${goArch} Agent 解压目录，请先交叉编译 Agent（GOOS=darwin）`)
  const unpackedAgentDir = path.join(agentDist, latestAgentDir)
  for (const name of ['anqishen-agent', 'install-macos-agent.sh']) {
    const source = path.join(unpackedAgentDir, name)
    if (!fs.existsSync(source)) throw new Error(`缺少 macOS Agent 文件: ${source}`)
    const targetFile = path.join(agentTargetDir, name)
    fs.copyFileSync(source, targetFile)
    fs.chmodSync(targetFile, 0o755)
  }
} else {
  throw new Error(`不支持的构建平台: ${targetPlatform}（可用 AQS_TARGET_PLATFORM=win32|darwin 指定）`)
}

const detectLanIp = () => {
  const virtualPattern = /(loopback|vmware|virtualbox|vbox|hyper-v|vethernet|wsl|wi-fi direct|microsoft wi-fi|本地连接\s*\*|bluetooth|蓝牙|pseudo|teredo|isatap)/i
  for (const [name, items] of Object.entries(os.networkInterfaces())) {
    if (virtualPattern.test(name)) continue
    for (const item of items || []) {
      if (item.family === 'IPv4' && !item.internal && item.address !== '127.0.0.1' && !item.address.startsWith('169.254.')) return item.address
    }
  }
  return ''
}

// 打包时不允许把开发机的内网 IP 固化进产物，必须显式提供或留空由登录页填写
const lanIp = detectLanIp()
const configuredServerUrl = (process.env.AQS_SERVER_URL || process.env.AQS_DESKTOP_SERVER_URL || (lanIp ? `http://${lanIp}:8787` : '')).replace(/\/+$/, '')
fs.writeFileSync(path.join(staging, 'desktop-config.json'), JSON.stringify({ serverUrl: configuredServerUrl }, null, 2))
console.log(`employee staging ready: ${staging}`)
console.log(`default server: ${configuredServerUrl || '(留空，由员工登录时填写)'}`)
