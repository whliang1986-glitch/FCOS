export interface HealthStatus {
  status: string;
  mode: "live" | "offline_preview";
  daily_spent_usd: number;
  daily_limit_usd: number;
  s1_reserve_ratio: number;
  active_config_version: number;
}

export interface BetaEstimateItem {
  method: "static" | "rolling_ols" | "vasicek_shrunk" | "kalman_prior";
  quality_status: "ok" | "insufficient_history" | "degenerate_benchmark";
  n_observations: number;
  prior_alpha: number | null;
  prior_beta: number | null;
  posterior_alpha: number | null;
  posterior_beta: number | null;
  beta_std_error: number | null;
  innovation: number | null;
  innovation_std: number | null;
  z_score: number | null;
  missing_reason: string | null;
}

export interface BetaComparisonSnapshot {
  ticker: string;
  benchmark_ticker: string;
  as_of_time: string;
  aligned_observations: number;
  min_observations: number;
  rolling_window: number;
  estimates: Record<"static" | "rolling_ols" | "vasicek_shrunk" | "kalman_prior", BetaEstimateItem>;
  parameter_version: string;
}

export interface RegimeShadowSnapshot {
  ticker: string;
  as_of_time: string;
  n_observations: number;
  vol_quantile_regime: "low_vol" | "normal" | "high_vol_stress";
  vol_quantile_rank: number | null;
  ewma_volatility: number;
  hmm_n_states: number;
  hmm_dominant_regime: "low_vol" | "normal" | "high_vol_stress" | "not_estimable";
  hmm_state_probs: Record<string, number>;
  regime_uncertainty: number | null;
  transition_self_persistence: number | null;
  quality_status: "ok" | "insufficient_history" | "unstable_fit";
  missing_reason: string | null;
  model_version: string;
}

export interface CalibrationReadinessReport {
  is_ready: boolean;
  total_samples: number;
  effective_sample_size: number;
  min_total_samples: number;
  min_ess: number;
  positive_hits: number;
  negative_misses: number;
  distinct_regimes: string[];
  blockers: string[];
}

export interface QuantShadowDiagnosticsResponse {
  generated_at: string;
  active_quant_config: {
    shadow_mode_enabled: boolean;
    beta_estimator: string;
    beta_min_observations: number;
    beta_rolling_window: number;
    hmm_enabled_in_shadow: boolean;
    hmm_n_states: number;
    calibration_min_ess: number;
    calibration_min_total_samples: number;
    [key: string]: unknown;
  };
  shadow_config_version: number | null;
  calibration_readiness: CalibrationReadinessReport;
  latest_regimes: RegimeShadowSnapshot[];
  latest_beta_comparisons: BetaComparisonSnapshot[];
}

export interface SpreadDynamicsCheckResponse {
  ticker_a: string;
  ticker_b: string;
  as_of_time: string;
  n_observations: number;
  status: "estimable" | "not_estimable";
  not_estimable_reason: string | null;
  hedge_ratio: number | null;
  adf_t_stat: number | null;
  adf_critical_5pct: number | null;
  is_stationary_5pct: boolean;
  ar1_phi: number | null;
  half_life_days: number | null;
  current_spread_zscore: number | null;
  stability_passed: boolean;
  interpretation_note: string;
}

/**
 * FCOS 桌面端为纯本地架构（Rust 原生引擎 + QTS :8730 桥接），不在冷启动时主动探测 :8000 服务，
 * 避免产生无效超时请求。
 */
export async function fetchHealth(): Promise<HealthStatus> {
  return {
    status: "ONLINE",
    mode: "offline_preview",
    daily_spent_usd: 0,
    daily_limit_usd: 10.0,
    s1_reserve_ratio: 0.15,
    active_config_version: 1,
  };
}

/**
 * 仅在用户显式点击“刷新本地 API 诊断”时调用 FastAPI v2.1 Shadow 只读诊断接口。
 */
export async function fetchQuantShadowDiagnostics(
  baseUrl = "http://127.0.0.1:8000",
  timeoutMs = 2500
): Promise<QuantShadowDiagnosticsResponse> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/quant/shadow-diagnostics`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return (await resp.json()) as QuantShadowDiagnosticsResponse;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function fetchQuantSpreadCheck(
  tickerA: string,
  tickerB: string,
  baseUrl = "http://127.0.0.1:8000",
  timeoutMs = 2500
): Promise<SpreadDynamicsCheckResponse> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const params = new URLSearchParams({ ticker_a: tickerA, ticker_b: tickerB });
    const resp = await fetch(
      `${baseUrl.replace(/\/+$/, "")}/api/quant/spread-check?${params.toString()}`,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      }
    );
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return (await resp.json()) as SpreadDynamicsCheckResponse;
  } finally {
    window.clearTimeout(timer);
  }
}

export interface BackendHealthOverview {
  status: "ok" | "degraded";
  env: string;
  timezone: string;
  timestamp: string;
  sources: { total: number; healthy: number; degraded: number; down: number };
  budget: {
    daily_limit_usd: number;
    spent_today_usd: number;
    remaining_usd: number;
    is_s1_only_mode: boolean;
  };
}

export interface BackendUniverseSummary {
  total: number;
  items: Array<{ ticker: string; tier: string; canonical_name: string; sector_group: string | null }>;
}

export interface BackendTagTreeSummary {
  total: number;
  tree: Array<{ id: number; slug: string; name: string; entity_count: number }>;
}

export interface BackendEvaluationsSummary {
  total_predictions: number;
  settled_count: number;
  mean_brier_score: number | null;
  mean_log_loss: number | null;
  hit_rate: number | null;
}

export interface BackendConfigItem {
  id: number;
  config_key: string;
  version: number;
  status: string;
  is_active: boolean;
}

export interface BackendFullOverview {
  health: BackendHealthOverview | null;
  universeTotal: number;
  tagTotal: number;
  relationTotal: number;
  predictionTotal: number;
  latestBriefingTitle: string | null;
  evaluations: BackendEvaluationsSummary | null;
  configs: BackendConfigItem[];
}

async function fetchJsonWithTimeout<T>(
  url: string,
  init: RequestInit = {},
  timeoutMs = 2500
): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...init,
      headers: { Accept: "application/json", ...(init.headers ?? {}) },
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return (await resp.json()) as T;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function fetchBackendHealth(baseUrl = "http://127.0.0.1:8000"): Promise<BackendHealthOverview> {
  return fetchJsonWithTimeout<BackendHealthOverview>(`${baseUrl.replace(/\/+$/, "")}/api/health`);
}

export async function fetchBackendUniverse(
  baseUrl = "http://127.0.0.1:8000",
  tier?: string
): Promise<BackendUniverseSummary> {
  const qs = tier ? `?tier=${encodeURIComponent(tier)}` : "";
  return fetchJsonWithTimeout<BackendUniverseSummary>(`${baseUrl.replace(/\/+$/, "")}/api/universe${qs}`);
}

export async function fetchBackendTags(baseUrl = "http://127.0.0.1:8000"): Promise<BackendTagTreeSummary> {
  return fetchJsonWithTimeout<BackendTagTreeSummary>(`${baseUrl.replace(/\/+$/, "")}/api/tags`);
}

export async function fetchBackendTagEntities(
  slug: string,
  baseUrl = "http://127.0.0.1:8000"
): Promise<{ total: number; items: Array<{ entity_id: number; canonical_name: string; tickers: string[] }> }> {
  return fetchJsonWithTimeout(
    `${baseUrl.replace(/\/+$/, "")}/api/tags/${encodeURIComponent(slug)}/entities`
  );
}

export async function fetchBackendLatestBriefing(
  baseUrl = "http://127.0.0.1:8000"
): Promise<{ id: number; title: string; trading_date: string } | null> {
  try {
    return await fetchJsonWithTimeout(`${baseUrl.replace(/\/+$/, "")}/api/briefings/latest`);
  } catch {
    return null;
  }
}

export async function fetchBackendGraphRelations(
  baseUrl = "http://127.0.0.1:8000"
): Promise<{ total: number; items: Array<{ id: number; relation_type: string; evidence_tier: string }> }> {
  return fetchJsonWithTimeout(`${baseUrl.replace(/\/+$/, "")}/api/graph/relations`);
}

export async function reviewBackendGraphRelation(
  relationId: number,
  body: { action: "approve" | "reject"; actor: string; reason: string },
  adminToken?: string,
  baseUrl = "http://127.0.0.1:8000"
): Promise<unknown> {
  return fetchJsonWithTimeout(
    `${baseUrl.replace(/\/+$/, "")}/api/graph/relations/${relationId}/review`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken ? { "X-FCOS-Admin-Token": adminToken } : {}),
      },
      body: JSON.stringify(body),
    }
  );
}

export async function fetchBackendPredictions(
  baseUrl = "http://127.0.0.1:8000"
): Promise<{ total: number; items: Array<{ id: number; prediction_key: string; ticker: string }> }> {
  return fetchJsonWithTimeout(`${baseUrl.replace(/\/+$/, "")}/api/predictions`);
}

export async function fetchBackendEvaluationsSummary(
  baseUrl = "http://127.0.0.1:8000"
): Promise<BackendEvaluationsSummary> {
  return fetchJsonWithTimeout(`${baseUrl.replace(/\/+$/, "")}/api/evaluations/summary`);
}

export async function fetchBackendConfigs(
  baseUrl = "http://127.0.0.1:8000"
): Promise<{ total: number; items: BackendConfigItem[] }> {
  return fetchJsonWithTimeout(`${baseUrl.replace(/\/+$/, "")}/api/configs`);
}

export async function promoteBackendConfigToShadow(
  configKey: string,
  body: { version: number; actor: string; reason?: string },
  adminToken?: string,
  baseUrl = "http://127.0.0.1:8000"
): Promise<unknown> {
  return fetchJsonWithTimeout(
    `${baseUrl.replace(/\/+$/, "")}/api/configs/${encodeURIComponent(configKey)}/shadow`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken ? { "X-FCOS-Admin-Token": adminToken } : {}),
      },
      body: JSON.stringify(body),
    }
  );
}

export async function activateBackendConfig(
  configKey: string,
  body: { version: number; actor: string; reason?: string },
  adminToken?: string,
  baseUrl = "http://127.0.0.1:8000"
): Promise<unknown> {
  return fetchJsonWithTimeout(
    `${baseUrl.replace(/\/+$/, "")}/api/configs/${encodeURIComponent(configKey)}/activate`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken ? { "X-FCOS-Admin-Token": adminToken } : {}),
      },
      body: JSON.stringify(body),
    }
  );
}

export async function rollbackBackendConfig(
  configKey: string,
  body: { target_version: number; actor: string; reason?: string },
  adminToken?: string,
  baseUrl = "http://127.0.0.1:8000"
): Promise<unknown> {
  return fetchJsonWithTimeout(
    `${baseUrl.replace(/\/+$/, "")}/api/configs/${encodeURIComponent(configKey)}/rollback`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken ? { "X-FCOS-Admin-Token": adminToken } : {}),
      },
      body: JSON.stringify(body),
    }
  );
}

export async function fetchReadonlySignals(
  bearerToken: string,
  baseUrl = "http://127.0.0.1:8000"
): Promise<unknown> {
  return fetchJsonWithTimeout(`${baseUrl.replace(/\/+$/, "")}/api/readonly/v1/signals`, {
    headers: { Authorization: `Bearer ${bearerToken}` },
  });
}

/**
 * 仅在用户显式点击“同步本地 API”时并行拉取 FastAPI 全量只读概览（零冷启动开销）。
 */
export async function fetchBackendFullOverview(
  baseUrl = "http://127.0.0.1:8000"
): Promise<BackendFullOverview> {
  const [health, uni, tags, rels, preds, briefing, evals, cfgs] = await Promise.all([
    fetchBackendHealth(baseUrl).catch(() => null),
    fetchBackendUniverse(baseUrl).catch(() => ({ total: 0, items: [] })),
    fetchBackendTags(baseUrl).catch(() => ({ total: 0, tree: [] })),
    fetchBackendGraphRelations(baseUrl).catch(() => ({ total: 0, items: [] })),
    fetchBackendPredictions(baseUrl).catch(() => ({ total: 0, items: [] })),
    fetchBackendLatestBriefing(baseUrl),
    fetchBackendEvaluationsSummary(baseUrl).catch(() => null),
    fetchBackendConfigs(baseUrl).catch(() => ({ total: 0, items: [] })),
  ]);
  return {
    health,
    universeTotal: uni.total,
    tagTotal: tags.total,
    relationTotal: rels.total,
    predictionTotal: preds.total,
    latestBriefingTitle: briefing?.title ?? null,
    evaluations: evals,
    configs: cfgs.items,
  };
}
