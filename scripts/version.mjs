import fs from "node:fs"
import { fileURLToPath } from "node:url"

process.chdir(fileURLToPath(new URL("../", import.meta.url)))
const read = file => fs.readFileSync(file, "utf8")
const version = process.argv[2] ?? read("VERSION").trim()
if (!/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version) ||
    version.split(".").some(n => Number(n) > 65535)) throw Error("Expected X.Y.Z (0–65535)")
const files = [
  ["VERSION", /^()\d+\.\d+\.\d+/],
  ...["desktop/package.json", "extension/package.json", "desktop/src-tauri/tauri.conf.json"]
    .map(file => [file, /^(\s*"version": ")\d+\.\d+\.\d+/m]),
  ["desktop/src-tauri/Cargo.toml", /^(version = ")\d+\.\d+\.\d+/m],
  ["desktop/src-tauri/Cargo.lock", /(name = "tabkeep-desktop"\r?\nversion = ")\d+\.\d+\.\d+/],
  ["backend/main.py", /^(APP_VERSION = ")\d+\.\d+\.\d+/m],
]
const changes = files.map(([file, pattern]) => {
  const input = read(file)
  if (!pattern.test(input)) throw Error("Missing version in " + file)
  return [file, input, input.replace(pattern, (_, prefix) => prefix + version)]
})
for (const [file, input, output] of changes) {
  if (input === output) continue
  if (!process.argv[2]) throw Error("Version mismatch in " + file)
  fs.writeFileSync(file, output)
}
console.log("TabKeep " + version)
