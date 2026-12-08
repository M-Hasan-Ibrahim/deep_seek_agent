// Prints failed tests from result JSON files as GitHub Actions error annotations (visible publicly
// on the run page, unlike raw logs). Usage: node annotate-results.mjs <results.json>...
import fs from "node:fs"

const oneLine = (s) => String(s ?? "").replace(/[\r\n]+/g, " ").slice(0, 900)
for (const file of process.argv.slice(2)) {
  if (!fs.existsSync(file)) continue
  const data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""))
  for (const r of [].concat(data)) {
    const result = r.result ?? r.Result
    if (result === "PASS") continue
    const id = r.id ?? r.Group
    const name = r.name ?? r.Name
    console.log(`::error title=[${id}] ${oneLine(name)}::${oneLine(r.detail ?? r.Detail)}`)
  }
}
