// 线协议的唯一真值源在 ../../../shared/protocol.ts（扩展与 mcp-server 共享）。
// 这个 re-export 只是为了让扩展内部的既有导入路径不用逐个改写。
// 显式 .ts 扩展名：测试脚本用 Node 原生 TS 直接加载，而 Node ESM 不做扩展名补全。
export * from '../../../shared/protocol.ts'
