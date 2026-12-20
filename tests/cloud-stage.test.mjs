import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCatalog } from "../server/stage/catalog.mjs";
import { createPlayer } from "../server/stage/synth.mjs";
import { CloudStage } from "../public/js/cloud-stage.js";

test("云端目录只发布演奏所需的名称和标识，拒绝未登记的音库文件",async t => {
  const root = await mkdtemp(join(tmpdir(),"stage-"));
  t.after(() => rm(root,{ recursive:true, force:true }));
  const presets = [["kontakt8","Kontakt8"],["agml","Ample-Guitar"],["abpl","Ample-Bass"]]
    .map(([id,label]) => ({ source:"vst:" + id + ":private", file:"ScoreStudio-" + label + ".sf3",
      preset:"Internal", originalName:"Visible", bank:0, program:0, sampledKeys:[60] }));
  const files = Object.fromEntries(presets.map(p => [p.file,{ bytes:100, sha256:"b".repeat(64) }]));
  const save = () => writeFile(join(root,"catalog.json"),JSON.stringify({ presets,files }));
  await save();
  const { banks,lookup } = await readCatalog(root);
  assert.equal(banks.length,3);
  assert.equal(lookup.size,3);
  assert.doesNotMatch(JSON.stringify(banks),/Internal|sf3|private|sampledKeys|vst:|sha256|path/);
  const extension = join(root,"catalog-k8.json");
  await writeFile(extension,JSON.stringify({ presets:[presets[0],
    { ...presets[0], originalName:"Piano Uno", source:"vst:kontakt8:piano", program:1 }], files }));
  const expanded = await readCatalog(root);
  assert.deepEqual(expanded.banks.map(b => b.presets.length),[2,1,1]);
  assert.equal(expanded.banks[0].presets[0].name,"Piano Uno");
  await rm(extension);
  const file = presets[0].file;
  presets[0].file = "../" + file;
  files[presets[0].file] = files[file];
  await save();
  await assert.rejects(() => readCatalog(root),/目录无效/);
});

test("服务端选中钢琴后实际输出立体声，两个会话独立，暂停会清空预排音",async t => {
  const path = new URL("../soundfonts/FluidR3Mono_GM.sf3",import.meta.url);
  const data = await readFile(path).catch(() => null);
  if (!data) return t.skip("本机未安装开放音库");
  const info = { path, bytes:data.length, sha256:createHash("sha256").update(data).digest("hex"),
    bank:0, program:0, preset:"Yamaha Grand Piano" };
  const a = await createPlayer(info), b = await createPlayer(info);
  t.after(() => b.destroy());
  assert.equal(a.accept(["on",0,60,96,0,250]),true);
  const frame = a.frame();
  assert.equal(frame.length,2564);
  assert.ok(frame.subarray(4).some(v => v));
  assert.equal(b.frame(),null);
  a.destroy();
  assert.equal(b.accept(["on",0,60,64,800,200]),true);
  b.accept(["stop"]);
  assert.equal(b.frame(),null);
  assert.equal(b.accept(["on",1,60,100,0,60000]),true);
  assert.equal(b.accept(["off",1,60]),true);
  assert.equal(b.frame().readUInt32LE(),1);
  assert.equal(b.accept(["on",0,-1,999,0,75000]),false);
  for (let i = 0; i < 100; i++) b.frame();
  assert.equal(b.frame(),null);
});

test("浏览器停止旧的音频，并丢弃跳转前发出的数据帧",() => {
  let stopped = 0;
  const stage = Object.create(CloudStage.prototype);
  Object.assign(stage,{ sources:new Set([{ stop() { stopped++; } }]), epoch:0, send() {} });
  stage.stop();
  assert.equal(stopped,1);
  assert.equal(stage.sources.size,0);
  stage.play(new ArrayBuffer(2564));
  assert.equal(stage.next,0);
});
