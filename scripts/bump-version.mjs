// 版本号统一维护：三个 package.json 必须始终一致，扩展 manifest 的 version
// 由 extension/package.json 派生（见 extension/manifest.config.ts）。
//
//   node scripts/bump-version.mjs            # 补丁位 +1，日常小更新用这个
//   node scripts/bump-version.mjs minor      # 次版本 +1，补丁位归零
//   node scripts/bump-version.mjs major      # 主版本 +1，其余归零
//   node scripts/bump-version.mjs 1.2.3      # 指定版本
//   node scripts/bump-version.mjs --check    # 只校验三处是否一致，不修改
//
// 版本号是用户判断「浏览器里跑的是不是我刚构建的那份」的唯一依据——popup 和
// chatgpt_status 都会显示它。改了代码不改版本号，重载后就无从确认是否生效。
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TARGETS = ['package.json', 'extension/package.json', 'mcp-server/package.json']

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/

function nextVersion(current, spec) {
  if (SEMVER.test(spec)) return spec
  const parsed = current.match(SEMVER)
  if (!parsed) throw new Error(`根 package.json 里的版本号不是 x.y.z：${current}`)
  const [major, minor, patch] = parsed.slice(1).map(Number)
  switch (spec) {
    case 'major': return `${major + 1}.0.0`
    case 'minor': return `${major}.${minor + 1}.0`
    case 'patch': return `${major}.${minor}.${patch + 1}`
    default: throw new Error(`无法识别的版本参数：${spec}（用 patch/minor/major 或 x.y.z）`)
  }
}

async function readPackages() {
  return Promise.all(TARGETS.map(async (relative) => {
    const path = join(ROOT, relative)
    const raw = await readFile(path, 'utf8')
    const version = JSON.parse(raw).version
    return { relative, path, raw, version }
  }))
}

const arg = process.argv[2] ?? 'patch'
const packages = await readPackages()
const [root] = packages
const mismatched = packages.filter((pkg) => pkg.version !== root.version)

if (arg === '--check') {
  if (mismatched.length > 0) {
    console.error('版本号不一致：')
    for (const pkg of packages) console.error(`  ${pkg.version}  ${pkg.relative}`)
    process.exit(1)
  }
  console.log(`版本号一致：${root.version}`)
  process.exit(0)
}

if (mismatched.length > 0) {
  console.warn('注意：三处版本号原本就不一致，本次会统一覆盖成同一个值')
  for (const pkg of packages) console.warn(`  ${pkg.version}  ${pkg.relative}`)
}

const next = nextVersion(root.version, arg)
for (const pkg of packages) {
  // 只替换 version 字段这一行，保留原文件的缩进、键顺序和尾随换行。
  const updated = pkg.raw.replace(
    /("version"\s*:\s*")[^"]*(")/,
    (_match, before, after) => `${before}${next}${after}`,
  )
  if (updated === pkg.raw && pkg.version !== next) {
    throw new Error(`没能在 ${pkg.relative} 里找到 version 字段`)
  }
  await writeFile(pkg.path, updated)
}

console.log(`版本号 ${root.version} → ${next}`)
console.log('提醒：扩展产物需要重新构建（npm run build），并在浏览器里重载扩展才会生效。')
