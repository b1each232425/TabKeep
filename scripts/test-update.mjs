import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import assert from "node:assert/strict"
import { createHash, createPublicKey, verify } from "node:crypto"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const source = fileURLToPath(new URL("../", import.meta.url))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tabkeep-update-"))
const target = file => path.join(tmp, file)
const run = (...args) => execFileSync(process.execPath, args, {
  cwd: tmp, stdio: "pipe", env: { ...process.env, TABKEEP_SIGNING_KEY_FILE: target("test.pem") }
})
try {
  for (const file of ["VERSION", "desktop/package.json", "extension/package.json", "desktop/src-tauri/tauri.conf.json",
    "desktop/src-tauri/Cargo.toml", "desktop/src-tauri/Cargo.lock", "backend/main.py", "scripts/version.mjs", "scripts/sign-update.mjs"]) {
    fs.mkdirSync(path.dirname(target(file)), { recursive: true })
    fs.copyFileSync(path.join(source, file), target(file))
  }
  run("scripts/version.mjs")
  run("scripts/version.mjs", "2.10.3")
  run("scripts/version.mjs")
  assert.throws(() => run("scripts/version.mjs", "1.2.3/evil"))
  assert.equal(JSON.parse(fs.readFileSync(target("extension/package.json"))).version, "2.10.3")
  const dir = target("desktop/src-tauri/target/release/bundle/nsis")
  fs.mkdirSync(dir, {recursive:true})
  fs.writeFileSync(path.join(dir,"TabKeep_2.10.3_x64-setup.exe"), "fixture")
  fs.writeFileSync(target("notes.md"), "测试更新")
  run("scripts/sign-update.mjs", "init")
  assert.throws(() => run("scripts/sign-update.mjs", "init"))
  run("scripts/sign-update.mjs", "notes.md")
  const {payload,signature} = JSON.parse(fs.readFileSync(path.join(dir,"tabkeep.json")))
  assert.deepEqual(JSON.parse(payload), {
    version:"2.10.3", notes:"测试更新", size:7, sha256:createHash("sha256").update("fixture").digest("hex")
  })
  const key = createPublicKey(fs.readFileSync(target("test.pem")))
  assert.deepEqual(key.export({format:"der",type:"spki"}).subarray(-32),fs.readFileSync(target("desktop/src-tauri/update.pub")))
  assert(verify(null,Buffer.from(payload),key,Buffer.from(signature,"base64")))
  console.log("Update fixture passed")
} finally {
  if (path.dirname(tmp) === path.resolve(os.tmpdir()) && path.basename(tmp).startsWith("tabkeep-update-")) {
    fs.rmSync(tmp, {recursive:true, force:true})
  }
}
