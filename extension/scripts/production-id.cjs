// 固定解压版的 ID，用户移动文件夹时仍匹配桌面端白名单。开发版不改 ID。
const fs = require("node:fs")
const file = "build/chrome-mv3-prod/manifest.json"
const manifest = JSON.parse(fs.readFileSync(file, "utf8"))
manifest.key = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA21C+NQAS8Bxa1MkDwdSfrjTdXaA77/eeeepIPMqHzH/m6n470cfOuo4RY27py0zfYkwEN//4/fEshHd4YlInWfx3ueVLMoU278HZFch+BMb72XjvwWk6FwZSks8JQhurjbSh9iyWJJ59hQCRDN4Z382AXWSFDaPFarlcUpxsy+Z8gV3k3oB+mQpuKXwBtQydRu9SbcACmtFvxatgvEvFwA6YOFe3vASDOyXXeC0NiThUIFj2oDVXQQzO9xUunzwhyhqscd81iouG2aH8Hny5+Qzt+/nyDDvDC+BXCkHs7kBY0jxqWxxiVa4VKJAqF9BvL81UIgHlLOJDnYZQ8aBh/QIDAQAB"
fs.writeFileSync(file, JSON.stringify(manifest))
