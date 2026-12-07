#!/usr/bin/env node
// Eazen Agent — independent distribution of an AI coding agent powered by DeepSeek, built on OpenCode.
const [major, minor] = process.versions.node.split(".").map(Number)
if (major < 22 || (major === 22 && minor < 13)) {
  process.stderr.write(`eazen-agent: Node.js 22.13 or newer is required (found ${process.version}).\n`)
  process.exit(1)
}
const { main } = await import("../lib/cli.js")
process.exitCode = await main(process.argv.slice(2))
