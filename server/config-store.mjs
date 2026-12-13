/**
 * 后端配置管理与 .env / data/ai-config.json 持久化
 * 严格遵循敏感信息零泄露原则：所有对外接口只暴露脱敏状态，永不返回明文 API Key。
 */

import fs from 'node:fs';
import path from 'node:path';

export const ALLOWED_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh']);
export const ALLOWED_API_MODES = new Set(['chat_completions', 'responses', 'auto']);
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 272_000;
export const DEFAULT_COMPACT_THRESHOLD_RATIO = 0.85;

/**
 * 解析 .env 文件（不覆盖已存在的环境变量）
 */
export function loadDotEnv(rootDir) {
  const envPath = path.join(rootDir, '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    const content = fs.readFileSync(envPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) {
        process.env[key] = val;
      }
    }
  } catch {
    // 忽略无法读取的 .env
  }
}

/**
 * 规范化 OpenAI 兼容 Base URL
 */
export function normalizeBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return 'https://api.openai.com/v1';

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的 API Base URL: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`API Base URL 仅支持 http/https 协议: ${trimmed}`);
  }

  let pathname = parsed.pathname.replace(/\/+$/, '');
  // 若用户误填了完整 endpoint 路径，自动剥离后缀保留基础路径
  pathname = pathname.replace(/\/(chat\/completions|responses|models)$/i, '');
  if (!pathname) {
    pathname = '/v1';
  }
  return `${parsed.origin}${pathname}`;
}

/**
 * 拼接具体 OpenAI 兼容接口路径（避免重复 /v1）
 */
export function resolveEndpointUrl(baseUrl, endpointPath) {
  const normalized = normalizeBaseUrl(baseUrl);
  const cleanPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
  return `${normalized}${cleanPath}`;
}

export function isLocalBaseUrl(baseUrl) {
  try {
    const { hostname } = new URL(baseUrl);
    return (
      hostname === '127.0.0.1' ||
      hostname === 'localhost' ||
      hostname === '::1' ||
      hostname.endsWith('.local')
    );
  } catch {
    return false;
  }
}

function parseBoolean(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const low = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(low)) return true;
    if (['0', 'false', 'no', 'off'].includes(low)) return false;
  }
  return fallback;
}

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

export class ConfigStore {
  constructor(rootDir) {
    this.rootDir = rootDir;
    this.dataDir = path.join(rootDir, 'data');
    this.configFile = path.join(this.dataDir, 'ai-config.json');
    loadDotEnv(rootDir);
    this._saved = this._readSavedFile();
  }

  _readSavedFile() {
    if (!fs.existsSync(this.configFile)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  _writeSavedFile(data) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.configFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, this.configFile);
  }

  /**
   * 获取完整运行配置（仅供服务端内部调用，不可直接序列化返回给客户端）
   */
  getRuntimeConfig(overrides = {}) {
    const saved = this._saved || {};
    const envBaseUrl = process.env.OPENAI_BASE_URL || process.env.AI_API_BASE_URL || '';
    const envApiKey = process.env.OPENAI_API_KEY || process.env.AI_API_KEY || '';
    const envModel = process.env.OPENAI_MODEL || process.env.AI_API_MODEL || '';
    const envEffort = process.env.OPENAI_REASONING_EFFORT || process.env.AI_REASONING_EFFORT || '';
    const envMode = process.env.OPENAI_API_MODE || process.env.AI_API_MODE || '';
    const envOrg = process.env.OPENAI_ORG_ID || '';

    const rawBaseUrl = overrides.baseUrl || saved.baseUrl || envBaseUrl || 'https://api.openai.com/v1';
    const baseUrl = normalizeBaseUrl(rawBaseUrl);

    let apiKey = '';
    let apiKeySource = 'none';
    if (typeof overrides.apiKey === 'string' && overrides.apiKey.trim()) {
      apiKey = overrides.apiKey.trim();
      apiKeySource = 'request';
    } else if (typeof saved.apiKey === 'string' && saved.apiKey.trim()) {
      apiKey = saved.apiKey.trim();
      apiKeySource = 'config';
    } else if (envApiKey.trim()) {
      apiKey = envApiKey.trim();
      apiKeySource = 'env';
    }

    const model = String(overrides.model || saved.model || envModel || 'gpt-6.3-astra').trim();

    const rawEffort = String(
      overrides.reasoningEffort || saved.reasoningEffort || envEffort || 'medium'
    )
      .trim()
      .toLowerCase();
    const reasoningEffort = ALLOWED_EFFORTS.has(rawEffort) ? rawEffort : 'medium';

    const rawMode = String(
      overrides.apiMode || saved.apiMode || envMode || 'chat_completions'
    )
      .trim()
      .toLowerCase();
    const apiMode = ALLOWED_API_MODES.has(rawMode) ? rawMode : 'chat_completions';

    const timeoutMs = clampInt(
      overrides.timeoutMs ?? saved.timeoutMs ?? process.env.OPENAI_TIMEOUT_MS,
      10_000,
      900_000,
      300_000
    );

    const maxTokens = clampInt(
      overrides.maxTokens ?? saved.maxTokens ?? process.env.OPENAI_MAX_TOKENS,
      1024,
      65_536,
      16_384
    );

    const contextWindowTokens = clampInt(
      overrides.contextWindowTokens ??
        saved.contextWindowTokens ??
        process.env.OPENAI_CONTEXT_WINDOW_TOKENS,
      8_192,
      2_000_000,
      DEFAULT_CONTEXT_WINDOW_TOKENS
    );

    const autoCompact = parseBoolean(
      overrides.autoCompact ?? saved.autoCompact ?? process.env.OPENAI_AUTO_COMPACT,
      true
    );

    const rawCompactRatio = Number(
      overrides.compactThresholdRatio ??
        saved.compactThresholdRatio ??
        process.env.OPENAI_COMPACT_THRESHOLD
    );
    const compactThresholdRatio = Number.isFinite(rawCompactRatio)
      ? Math.max(0.5, Math.min(0.98, rawCompactRatio))
      : DEFAULT_COMPACT_THRESHOLD_RATIO;

    const rawTemp = overrides.temperature ?? saved.temperature ?? null;
    const temperature =
      rawTemp === null || rawTemp === '' || rawTemp === undefined
        ? null
        : Math.max(0, Math.min(2, Number(rawTemp)));

    const sendAudioInput = parseBoolean(
      overrides.sendAudioInput ?? saved.sendAudioInput ?? process.env.OPENAI_SEND_AUDIO_INPUT,
      false
    );

    const organization = String(overrides.organization ?? saved.organization ?? envOrg ?? '').trim();

    return {
      baseUrl,
      apiKey,
      apiKeySource,
      model,
      reasoningEffort,
      apiMode,
      timeoutMs,
      maxTokens,
      contextWindowTokens,
      autoCompact,
      compactThresholdRatio,
      temperature: Number.isFinite(temperature) ? temperature : null,
      sendAudioInput,
      organization
    };
  }

  /**
   * 获取安全脱敏配置（可返回给前端）
   */
  getPublicConfig(overrides = {}) {
    const cfg = this.getRuntimeConfig(overrides);
    const local = isLocalBaseUrl(cfg.baseUrl);
    return {
      provider: 'openai-compatible',
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      reasoningEffort: cfg.reasoningEffort,
      apiMode: cfg.apiMode,
      timeoutMs: cfg.timeoutMs,
      maxTokens: cfg.maxTokens,
      contextWindowTokens: cfg.contextWindowTokens,
      autoCompact: cfg.autoCompact,
      compactThresholdRatio: cfg.compactThresholdRatio,
      temperature: cfg.temperature,
      sendAudioInput: cfg.sendAudioInput,
      hasApiKey: Boolean(cfg.apiKey),
      apiKeySource: cfg.apiKeySource,
      isLocalEndpoint: local,
      configured: Boolean(cfg.apiKey) || local
    };
  }

  /**
   * 更新并持久化配置
   */
  updateConfig(patch = {}) {
    const next = { ...(this._saved || {}) };

    if (patch.baseUrl !== undefined) {
      next.baseUrl = normalizeBaseUrl(patch.baseUrl);
    }
    if (patch.apiKey !== undefined) {
      if (patch.apiKey === null || patch.apiKey === '') {
        delete next.apiKey;
      } else if (typeof patch.apiKey === 'string') {
        next.apiKey = patch.apiKey.trim();
      }
    }
    if (patch.model !== undefined) {
      const m = String(patch.model).trim();
      if (!m) throw new Error('model 不能为空');
      next.model = m;
    }
    if (patch.reasoningEffort !== undefined) {
      const eff = String(patch.reasoningEffort).trim().toLowerCase();
      if (!ALLOWED_EFFORTS.has(eff)) {
        throw new Error(`不支持的 reasoningEffort: ${eff}（可选: ${[...ALLOWED_EFFORTS].join(', ')}）`);
      }
      next.reasoningEffort = eff;
    }
    if (patch.apiMode !== undefined) {
      const mode = String(patch.apiMode).trim().toLowerCase();
      if (!ALLOWED_API_MODES.has(mode)) {
        throw new Error(`不支持的 apiMode: ${mode}（可选: ${[...ALLOWED_API_MODES].join(', ')}）`);
      }
      next.apiMode = mode;
    }
    if (patch.timeoutMs !== undefined) {
      next.timeoutMs = clampInt(patch.timeoutMs, 10_000, 900_000, 300_000);
    }
    if (patch.maxTokens !== undefined) {
      next.maxTokens = clampInt(patch.maxTokens, 1024, 65_536, 16_384);
    }
    if (patch.contextWindowTokens !== undefined) {
      next.contextWindowTokens = clampInt(
        patch.contextWindowTokens,
        8_192,
        2_000_000,
        DEFAULT_CONTEXT_WINDOW_TOKENS
      );
    }
    if (patch.autoCompact !== undefined) {
      next.autoCompact = parseBoolean(patch.autoCompact, true);
    }
    if (patch.compactThresholdRatio !== undefined) {
      const r = Number(patch.compactThresholdRatio);
      if (!Number.isFinite(r) || r < 0.5 || r > 0.98) {
        throw new Error('compactThresholdRatio 必须位于 0.5 ~ 0.98 之间');
      }
      next.compactThresholdRatio = Number(r.toFixed(3));
    }
    if (patch.temperature !== undefined) {
      if (patch.temperature === null || patch.temperature === '') {
        next.temperature = null;
      } else {
        const t = Number(patch.temperature);
        if (!Number.isFinite(t) || t < 0 || t > 2) {
          throw new Error('temperature 必须位于 0 ~ 2 之间或为 null');
        }
        next.temperature = t;
      }
    }
    if (patch.sendAudioInput !== undefined) {
      next.sendAudioInput = parseBoolean(patch.sendAudioInput, false);
    }
    if (patch.organization !== undefined) {
      const org = String(patch.organization || '').trim();
      if (org) next.organization = org;
      else delete next.organization;
    }

    this._saved = next;
    this._writeSavedFile(next);
    return this.getPublicConfig();
  }
}
