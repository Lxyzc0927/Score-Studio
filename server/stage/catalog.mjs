import { readFile } from "node:fs/promises";
import { join } from "node:path";

const groups = [
  ["kontakt8", "Kontakt 8", /^ScoreStudio-(?:Kontakt8|K8-\d{2,3})\.sf3$/],
  ["agml", "Ample Guitar M Lite", /^ScoreStudio-Ample-Guitar\.sf3$/],
  ["abpl", "Ample Bass P Lite", /^ScoreStudio-Ample-Bass\.sf3$/],
];

// 网页仅获得音色标识和显示名。文件名、网盘路径、插件状态和采样映射不出服务器。
export async function readCatalog(root) {
  const load = async name => JSON.parse(await readFile(join(root, name), "utf8"));
  const base = await load("catalog.json");
  const extra = await load("catalog-k8.json").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  const lookup = new Map();
  const sources = new Set();
  const banks = groups.map(([id, name, allow]) => {
    const catalog = id === "kontakt8" && extra ? extra : base;
    const items = catalog.presets.filter(p => p.source.startsWith("vst:" + id + ":"));
    if (!items.length || (catalog === extra && items.length !== extra.presets.length)) throw Error("音色目录不完整");
    const piano = p => Number(/^(K8 )?Piano Uno$/i.test(p.originalName));
    if (id === "kontakt8") items.sort((a,b) => piano(b) - piano(a));
    const url = "cloud:" + id;
    const presets = items.map((p,i) => {
      const file = catalog.files[p.file];
      if (!allow.test(p.file) || !file || !/^[a-f0-9]{64}$/.test(file.sha256) ||
          !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > 180_000_000 ||
          ![p.bank,p.program].every(n => Number.isInteger(n) && n >= 0 && n <= 127) ||
          !p.preset || !p.originalName || sources.has(p.source)) throw Error("音色目录无效");
      sources.add(p.source);
      const value = url + ":" + i;
      lookup.set(value, { path:join(root,p.file), bytes:file.bytes, sha256:file.sha256,
        bank:p.bank, program:p.program, preset:p.preset });
      return { value, cloud:true, name:p.originalName, shortLabel:p.cnName || p.originalName,
        cnName:p.cnName || "", group:name, isPercussion:Boolean(p.isPercussion) };
    });
    return { name, url, sizeLabel:presets.length + " 种音色", presets };
  });
  return { banks, lookup };
}
