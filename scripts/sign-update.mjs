import { generateKeyPairSync, createHash, sign, verify, createPublicKey } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

process.chdir(fileURLToPath(new URL("../", import.meta.url)))
const secret = process.env.TABKEEP_SIGNING_KEY_FILE || path.join(os.homedir(), ".tabkeep-update.pem")
const pub = "desktop/src-tauri/update.pub"
if (process.argv[2] === "init") {
  if (fs.existsSync(pub)) throw Error("Public key exists. Restore your original signing key.")
  const pair = generateKeyPairSync("ed25519")
  fs.writeFileSync(secret, pair.privateKey.export({format:"pem", type:"pkcs8"}), {flag:"wx", mode:0o600})
  fs.writeFileSync(pub, pair.publicKey.export({format:"der", type:"spki"}).subarray(-32), {flag:"wx"})
} else {
  const key = fs.readFileSync(secret)
  const publicKey = createPublicKey(key)
  if (!publicKey.export({format:"der",type:"spki"}).subarray(-32).equals(fs.readFileSync(pub))) throw Error("Signing key mismatch")
  if (process.argv[2] === "check") process.exit(0)
  const version = fs.readFileSync("VERSION","utf8").trim()
  const dir = "desktop/src-tauri/target/release/bundle/nsis"
  const file = path.join(dir, "TabKeep_" + version + "_x64-setup.exe")
  const notes = process.argv[2] ? fs.readFileSync(process.argv[2],"utf8").trim() : ""
  const hash = createHash("sha256")
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  const payload = JSON.stringify({version, notes, sha256:hash.digest("hex"), size:fs.statSync(file).size})
  const signature = sign(null, Buffer.from(payload), key)
  if (!verify(null, Buffer.from(payload), publicKey, signature)) throw Error("Invalid signature")
  const result = JSON.stringify({payload, signature:signature.toString("base64")})
  if (Buffer.byteLength(result)>65536) throw Error("Release notes too long")
  fs.writeFileSync(path.join(dir,"tabkeep.json"), result)
}
