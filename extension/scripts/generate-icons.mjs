// 生成扩展图标。手写 PNG 编码而不是引图形库，是为了不给这个项目加一条只用一次的依赖。
// 图形是一个圆角方块加两条反向箭头，表示 agent 与浏览器之间的双向桥接。
import { deflateSync } from 'node:zlib'
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const OUT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../public/icons')

const BG = [16, 163, 127] // ChatGPT 绿
const FG = [255, 255, 255]

/** 每个像素做 3×3 超采样，否则小尺寸下圆角和箭头会有明显锯齿。 */
const SAMPLES = 3

function coverage(x, y, size, test) {
  let hits = 0
  for (let sy = 0; sy < SAMPLES; sy += 1) {
    for (let sx = 0; sx < SAMPLES; sx += 1) {
      const px = (x + (sx + 0.5) / SAMPLES) / size
      const py = (y + (sy + 0.5) / SAMPLES) / size
      if (test(px, py)) hits += 1
    }
  }
  return hits / (SAMPLES * SAMPLES)
}

function inRoundedRect(x, y, r) {
  const cx = Math.min(Math.max(x, r), 1 - r)
  const cy = Math.min(Math.max(y, r), 1 - r)
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r
}

/** 一条带箭头的横线，dir=1 箭头朝右，dir=-1 朝左。 */
function inArrow(x, y, cy, dir, thickness) {
  const x0 = 0.24
  const x1 = 0.76
  const half = thickness / 2
  const onShaft = x >= x0 && x <= x1 && Math.abs(y - cy) <= half
  if (onShaft) return true

  const tipX = dir > 0 ? x1 : x0
  const baseX = dir > 0 ? x1 - 0.14 : x0 + 0.14
  const withinX = dir > 0 ? x >= baseX && x <= tipX + 0.06 : x <= baseX && x >= tipX - 0.06
  if (!withinX) return false
  // 三角形高度随离尖端的距离线性收敛。
  const progress = Math.abs(x - baseX) / Math.abs(tipX + dir * 0.06 - baseX)
  return Math.abs(y - cy) <= 0.11 * (1 - progress)
}

function render(size) {
  const pixels = Buffer.alloc(size * size * 4)
  const radius = 0.22
  const thickness = size >= 48 ? 0.055 : 0.075

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const bgA = coverage(x, y, size, (px, py) => inRoundedRect(px, py, radius))
      const fgA = coverage(x, y, size, (px, py) =>
        inArrow(px, py, 0.37, 1, thickness) || inArrow(px, py, 0.63, -1, thickness),
      )

      const offset = (y * size + x) * 4
      // 前景合成到背景上，再整体乘背景覆盖率得到最终 alpha。
      for (let c = 0; c < 3; c += 1) {
        pixels[offset + c] = Math.round(BG[c] * (1 - fgA) + FG[c] * fgA)
      }
      pixels[offset + 3] = Math.round(255 * bgA)
    }
  }
  return pixels
}

/* ------------------------------- PNG 编码 -------------------------------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(typed))
  return Buffer.concat([length, typed, crc])
}

function encodePng(pixels, size) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  // 10..12 保持 0：默认压缩、默认滤波、非隔行

  // 每行前面要加一个滤波类型字节，这里统一用 0（None）。
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

mkdirSync(OUT_DIR, { recursive: true })
for (const size of [16, 48, 128]) {
  const file = resolve(OUT_DIR, `icon${size}.png`)
  writeFileSync(file, encodePng(render(size), size))
  console.log(`生成 ${file}`)
}
