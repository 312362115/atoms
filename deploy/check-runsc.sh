#!/bin/sh
set -eu

if [ "$(uname -s)" != Linux ]; then
  echo 'UNVERIFIED: runsc 检查需要 Linux 主机。' >&2
  exit 1
fi

image="${ATOMS_SANDBOX_IMAGE:-atoms-sandbox:local}"
runsc --version
docker info --format '{{json .Runtimes}}' | node -e '
let data="";
process.stdin.on("data",chunk=>data+=chunk);
process.stdin.on("end",()=>{
  const runtimes=JSON.parse(data);
  if(!Object.hasOwn(runtimes,"runsc")){
    console.error("UNVERIFIED: 当前 Docker 引擎未注册 runsc。");
    process.exitCode=1;
  }
});
'
image_id="$(docker image inspect --format '{{.Id}}' "$image")"
printf 'image=%s\n' "$image_id"
container="$(docker create --pull=never --runtime=runsc --network none --read-only   --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --pids-limit 48   --memory 192m --cpus 1 --tmpfs /tmp:rw,nosuid,nodev,size=96m "$image_id"   node -e '
const assert=require("node:assert/strict");
const fs=require("node:fs");
const os=require("node:os");
assert.equal(process.getuid(),1000);
assert.equal(Object.keys(os.networkInterfaces()).every(name=>name==="lo"),true);
assert.equal(fs.existsSync("/run/atoms-runner/runner.sock"),false);
assert.equal(fs.existsSync("/var/run/docker.sock"),false);
assert.throws(()=>fs.writeFileSync("/opt/atoms/.write-check","x"));
fs.writeFileSync("/tmp/atoms-check","ok");
assert.equal(fs.readFileSync("/tmp/atoms-check","utf8"),"ok");
console.log("PASS UID、无外网接口、只读根文件和可写临时目录");
')"
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
docker inspect --format '{{json .HostConfig}}' "$container" | node -e '
const assert=require("node:assert/strict");
let data="";
process.stdin.on("data",c=>data+=c);
process.stdin.on("end",()=>{
  const config=JSON.parse(data);
  assert.equal(config.Runtime,"runsc");
  assert.equal(config.NetworkMode,"none");
  assert.equal(config.ReadonlyRootfs,true);
  assert.equal(config.Privileged,false);
  assert.equal(config.PidsLimit,48);
  assert.equal(config.Memory,192*1024*1024);
  assert.equal(config.NanoCpus,1e9);
  assert.deepEqual(config.CapDrop,["ALL"]);
  assert.ok(config.SecurityOpt?.some(option=>/^no-new-privileges(?::true|=true)?$/.test(option)));
  assert.equal((config.Binds||[]).length,0);
  console.log("PASS Docker runtime、进程、CPU、内存与挂载策略");
});
'
docker start --attach "$container"
test "$(docker inspect --format '{{.State.ExitCode}}' "$container")" = 0
