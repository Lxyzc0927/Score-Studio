import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

function fail(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  throw err;
}

function gain(value) {
  if (!Number.isFinite(value) || value < 0 || value > 1) fail('音量需在 0 与 1 之间');
  return value;
}

// 只允许浏览器引用本机目录已有的音色。插件和状态文件路径由服务端解析。
export function resolveParts(bridge, requested) {
  if (!Array.isArray(requested) || requested.length > 16) fail('合奏支持 0–16 个独立 VST3 声部');
  const ids = new Set();
  const catalogs = new Map();
  const installed = new Set(bridge.detectPlugins().filter((p) => p.installed).map((p) => p.id));
  return requested.map((item) => {
    const { partId, channel, presetId } = item || {};
    if (typeof partId !== 'string' || !partId.trim() || partId.length > 160 || ids.has(partId)) {
      fail('声部编号缺失或重复');
    }
    if (!Number.isInteger(channel) || channel < 0 || channel > 15) fail('MIDI 通道超出范围');
    ids.add(partId);
    const pluginId = typeof presetId === 'string' && /^vst:(kontakt8|abpl|agml):/.exec(presetId)?.[1];
    if (!pluginId || !installed.has(pluginId)) fail('未安装该声部所需的 VST3 插件', 404);
    if (!catalogs.has(pluginId)) catalogs.set(pluginId, bridge.getBankPresets(pluginId).presets);
    const preset = catalogs.get(pluginId).find((p) => p.value === presetId);
    if (!preset?.ready || (pluginId === 'kontakt8' && !preset.statePath) ||
        (preset.statePath && !fs.existsSync(preset.statePath))) fail('指定音色尚未采集或已移除', 404);
    return {
      partId, channel, pluginId, presetId, name: preset.name,
      volume: gain(item.volume ?? 1), statePath: preset.statePath || null,
    };
  });
}

export function validateEvents(routes, events) {
  if (!Array.isArray(events) || !events.length || events.length > 1024) fail('合奏事件数量无效');
  const channels = new Map(routes.map((r) => [r.partId, r.channel]));
  return events.map((item) => {
    const { partId, data, stop, volume, trimDb } = item || {};
    const event = {};
    if (partId !== undefined) {
      if (!channels.has(partId)) fail('未分配音源的声部');
      event.partId = partId;
    }
    if (stop === true) event.stop = true;
    if (volume !== undefined) event.volume = gain(volume);
    if (trimDb !== undefined) {
      if (partId === undefined || !Number.isFinite(trimDb) || trimDb < -48 || trimDb > 18) {
        fail('声部增益需在 −48 与 +18 dB 之间');
      }
      event.trimDb = trimDb;
    }
    if (data !== undefined) {
      if (!Array.isArray(data) || data.length !== 3 || !data.every(Number.isInteger) ||
          data[0] < 128 || data[0] > 239 || ![128,144,176,224].includes(data[0] & 240) ||
          (data[0] & 15) !== channels.get(partId) || data.slice(1).some((d) => d < 0 || d > 127)) {
        fail('合奏事件与声部 MIDI 通道不匹配');
      }
      event.data = data;
    }
    if (!event.stop && !event.data && event.volume === undefined && event.trimDb === undefined) {
      fail('缺少音符或控制指令');
    }
    return event;
  });
}

export class EnsembleMixer {
  constructor(bridge) {
    this.bridge = bridge;
    this.tail = Promise.resolve();
    this.clear();
  }

  clear() {
    this.routes = [];
    this.token = null;
  }

  configure(body) {
    // 插件载入需要独占宿主主线程。顺序切换，旧请求不能覆盖后选的音色。
    const job = this.tail.then(async () => {
      const parts = resolveParts(this.bridge, body?.parts);
      const volume = gain(body?.gain ?? 0.85);
      const token = randomUUID();
      if (!parts.length && !this.bridge.hostRunning) {
        this.clear();
        return { ok: true, parts: [], token: null };
      }
      try {
        const result = await this.bridge.call('ensemble', { token, parts, gain: volume }, 90_000 + parts.length * 70_000);
        this.routes = parts.map(({ statePath, ...route }) => route);
        this.token = parts.length ? token : null;
        return { ok: true, token: this.token, parts: this.routes, supportsTrimDb: true,
          elapsedSec: result.elapsedSec, device: result.device };
      } finally {
        this.bridge.loadingMessage = '';
      }
    });
    this.tail = job.catch(() => {});
    return job;
  }

  send(body) {
    if (!this.bridge.hostRunning || !this.token || body?.token !== this.token) {
      fail('当前合奏连接已切换，请重新加载声部音源', 409);
    }
    const events = validateEvents(this.routes, body.events);
    if (!this.bridge.proc?.stdin?.writable) fail('本地音频宿主已断开', 503);
    this.bridge.proc.stdin.write(JSON.stringify({ cmd: 'ensemble_events', token: this.token, events }) + '\n');
    return { ok: true, accepted: events.length };
  }

  async status() {
    if (!this.bridge.hostRunning || !this.token) return { parts: [], running: false };
    const result = await this.bridge.call('ensemble_status', {}, 5000);
    return { ...result, running: true };
  }
}
