//! 官方账号手动只读额度与 JWT 订阅信息检测引擎（Rust 桌面端）
//!
//! 合规边界：
//! - 严格仅由用户手动点击「刷新额度」触发，绝无任何后台定时器、Cron 或自动保活轮询；
//! - 强制单账号 60 秒冷却节流（读取持久化 `quota_updated_at`）；
//! - 优先离线解析本地快照 JWT Claims（`exp`、套餐类型），仅当快照显式附带 `balanceUrl` 时经 SSRF 防护与出站代理执行只读 `GET`。

use super::accounts::sanitize_account;
use super::db::{
    build_http_client_with_proxy, get_official_account_conn, open_default_db,
    update_official_account_meta_conn, update_official_account_quota_conn, OfficialAccountRecord,
};
use super::presets_net::{
    read_response_text_bounded, send_with_safe_redirects, validate_outbound_url,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde_json::{json, Value};

const COOLDOWN_SECS: i64 = 60;
const MAX_QUOTA_RESP_BYTES: usize = 512 * 1024;

#[derive(Debug, Default)]
struct JwtClaimsInfo {
    plan_tier: String,
    exp_ts: Option<i64>,
    expires_at: String,
    expires_in_hours: Option<f64>,
    expired: bool,
}

fn decode_jwt_payload(token: &str) -> Option<Value> {
    let mut parts = token.trim().split('.');
    let _header = parts.next()?;
    let payload_b64 = parts.next()?;
    let _sig = parts.next()?;
    if parts.next().is_some() || payload_b64.is_empty() {
        return None;
    }
    let trimmed = payload_b64.trim_end_matches('=');
    let raw = URL_SAFE_NO_PAD.decode(trimmed).ok()?;
    serde_json::from_slice::<Value>(&raw).ok()
}

fn first_non_empty_str(val: Option<&Value>) -> String {
    val.and_then(Value::as_str).unwrap_or("").trim().to_string()
}

fn inspect_snapshot_jwt(snapshot: &Value) -> Option<JwtClaimsInfo> {
    let candidates = [
        snapshot.pointer("/tokens/id_token"),
        snapshot.pointer("/id_token"),
        snapshot.pointer("/tokens/access_token"),
        snapshot.pointer("/claudeAiOauth/accessToken"),
        snapshot.pointer("/access_token"),
        snapshot.pointer("/oauth_token"),
        snapshot.pointer("/token"),
        snapshot.pointer("/OPENAI_API_KEY"),
    ];
    let now_ts = chrono::Utc::now().timestamp();
    let mut best: Option<JwtClaimsInfo> = None;

    for cand in candidates.into_iter().flatten() {
        let Some(tok) = cand.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(claims) = decode_jwt_payload(tok) else {
            continue;
        };
        let plan = [
            first_non_empty_str(
                claims.pointer("/https:~1~1api.openai.com~1auth/chatgpt_plan_type"),
            ),
            first_non_empty_str(claims.get("plan_tier")),
            first_non_empty_str(claims.get("subscription_tier")),
            first_non_empty_str(claims.get("plan")),
            first_non_empty_str(claims.get("tier")),
        ]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or_default();

        let exp_ts = claims.get("exp").and_then(Value::as_i64);
        let (expires_at, expires_in_hours, expired) = if let Some(exp) = exp_ts {
            let dt = chrono::DateTime::from_timestamp(exp, 0)
                .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
                .unwrap_or_default();
            let hrs = ((exp - now_ts) as f64) / 3600.0;
            let rounded = (hrs * 10.0).round() / 10.0;
            (dt, Some(rounded), exp <= now_ts)
        } else {
            (String::new(), None, false)
        };

        let info = JwtClaimsInfo {
            plan_tier: plan,
            exp_ts,
            expires_at,
            expires_in_hours,
            expired,
        };
        if !info.plan_tier.is_empty() || info.exp_ts.is_some() {
            let better = best.as_ref().is_none_or(|b| {
                info.plan_tier.len() > b.plan_tier.len()
                    || (b.exp_ts.is_none() && info.exp_ts.is_some())
            });
            if better {
                best = Some(info);
            }
        }
    }
    best
}

fn first_bearer_token(snapshot: &Value) -> String {
    [
        snapshot.pointer("/tokens/access_token"),
        snapshot.pointer("/claudeAiOauth/accessToken"),
        snapshot.pointer("/access_token"),
        snapshot.pointer("/oauth_token"),
        snapshot.pointer("/token"),
        snapshot.pointer("/OPENAI_API_KEY"),
    ]
    .into_iter()
    .flatten()
    .find_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
    .unwrap_or("")
    .to_string()
}

fn format_quota_summary(
    plan: &str,
    expires_in_hours: Option<f64>,
    expired: bool,
    balance: Option<f64>,
    currency: &str,
) -> String {
    let mut parts = Vec::new();
    if !plan.is_empty() {
        parts.push(plan.to_string());
    }
    if let Some(bal) = balance {
        let cur = if currency.is_empty() { "USD" } else { currency };
        parts.push(format!("余额 {bal:.2} {cur}"));
    }
    if expired {
        parts.push("凭证已过期".into());
    } else if let Some(hrs) = expires_in_hours {
        if hrs >= 24.0 {
            parts.push(format!("有效期 {:.1} 天", hrs / 24.0));
        } else {
            parts.push(format!("剩余 {hrs:.1} 小时"));
        }
    }
    if parts.is_empty() {
        "本地凭证已就绪".into()
    } else {
        parts.join(" · ")
    }
}

pub fn check_cooldown_remaining(quota_updated_at: &str) -> i64 {
    let trimmed = quota_updated_at.trim();
    if trimmed.is_empty() {
        return 0;
    }
    let Ok(dt) = chrono::DateTime::parse_from_rfc3339(trimmed) else {
        return 0;
    };
    let elapsed = (chrono::Utc::now() - dt.with_timezone(&chrono::Utc)).num_seconds();
    if (0..COOLDOWN_SECS).contains(&elapsed) {
        COOLDOWN_SECS - elapsed
    } else {
        0
    }
}

fn build_final_quota(
    rec: &OfficialAccountRecord,
    jwt: Option<&JwtClaimsInfo>,
    remote_balance: Option<f64>,
    remote_currency: &str,
    remote_error: &str,
    checked_at: &str,
) -> Value {
    let plan = jwt
        .map(|j| j.plan_tier.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&rec.plan_tier);
    let expires_in_hours = jwt.and_then(|j| j.expires_in_hours);
    let expired = jwt.is_some_and(|j| j.expired);
    let expires_at = jwt.map(|j| j.expires_at.clone()).unwrap_or_default();
    let summary = format_quota_summary(
        plan,
        expires_in_hours,
        expired,
        remote_balance,
        remote_currency,
    );
    let source = if remote_balance.is_some() {
        "endpoint+jwt"
    } else if jwt.is_some() {
        "jwt-offline"
    } else {
        "local-snapshot"
    };
    json!({
        "source": source,
        "planTierDetected": plan,
        "expiresAt": expires_at,
        "expiresInHours": expires_in_hours,
        "expired": expired,
        "remainingBalance": remote_balance,
        "currency": remote_currency,
        "summary": summary,
        "note": remote_error,
        "checkedAt": checked_at,
    })
}

pub async fn refresh_account_quota(id: &str) -> Result<Value, String> {
    let key = id.trim();
    if key.is_empty() {
        return Err("账号槽位 ID 不能为空".into());
    }
    let rec = {
        let conn = open_default_db()?;
        get_official_account_conn(&conn, key)?
            .ok_or_else(|| format!("未找到官方账号槽位: {key}"))?
    };

    let cooldown_rem = check_cooldown_remaining(&rec.quota_updated_at);
    if cooldown_rem > 0 {
        return Ok(json!({
            "ok": true,
            "cached": true,
            "cooldownRemainingSec": cooldown_rem,
            "quota": rec.quota,
            "quotaUpdatedAt": rec.quota_updated_at,
            "account": sanitize_account(&rec),
        }));
    }

    let jwt = inspect_snapshot_jwt(&rec.snapshot_json);
    let mut remote_balance: Option<f64> = None;
    let mut remote_currency = String::new();
    let mut remote_error = String::new();

    let balance_url = rec
        .snapshot_json
        .get("balanceUrl")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    if !balance_url.is_empty() {
        match validate_outbound_url(&balance_url) {
            Err(e) => remote_error = e,
            Ok(()) => {
                let tok = first_bearer_token(&rec.snapshot_json);
                let mut hdrs = vec![("accept".to_string(), "application/json".to_string())];
                if !tok.is_empty() {
                    hdrs.push(("authorization".to_string(), format!("Bearer {tok}")));
                }
                let client_res = {
                    let conn = open_default_db()?;
                    build_http_client_with_proxy(&conn, 10)
                };
                match client_res {
                    Err(e) => remote_error = e,
                    Ok(client) => {
                        match send_with_safe_redirects(
                            &client,
                            reqwest::Method::GET,
                            &balance_url,
                            &hdrs,
                            None,
                            None,
                            None,
                        )
                        .await
                        {
                            Err(e) => remote_error = format!("只读余额查询失败: {e}"),
                            Ok(resp) => {
                                let status = resp.status().as_u16();
                                let text = read_response_text_bounded(resp, MAX_QUOTA_RESP_BYTES)
                                    .await
                                    .unwrap_or_default();
                                if status >= 400 {
                                    remote_error = format!("余额接口返回 HTTP {status}");
                                } else if let Ok(doc) = serde_json::from_str::<Value>(&text) {
                                    remote_balance = doc
                                        .pointer("/data/balance")
                                        .or_else(|| doc.get("balance"))
                                        .or_else(|| doc.get("remaining"))
                                        .and_then(|v| {
                                            v.as_f64()
                                                .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
                                        });
                                    remote_currency = doc
                                        .pointer("/data/currency")
                                        .or_else(|| doc.get("currency"))
                                        .and_then(Value::as_str)
                                        .unwrap_or("USD")
                                        .to_string();
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let checked_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let quota_val = build_final_quota(
        &rec,
        jwt.as_ref(),
        remote_balance,
        &remote_currency,
        &remote_error,
        &checked_at,
    );

    let updated = {
        let conn = open_default_db()?;
        update_official_account_quota_conn(&conn, &rec.id, &quota_val, &checked_at)?;
        let detected_plan = jwt.as_ref().map(|j| j.plan_tier.trim()).unwrap_or("");
        if rec.plan_tier.trim().is_empty() && !detected_plan.is_empty() {
            let _ = update_official_account_meta_conn(
                &conn,
                &rec.id,
                None,
                Some(detected_plan),
                None,
                None,
                None,
            );
        }
        get_official_account_conn(&conn, &rec.id)?.unwrap_or(rec)
    };

    Ok(json!({
        "ok": true,
        "cached": false,
        "cooldownRemainingSec": COOLDOWN_SECS,
        "quota": quota_val,
        "quotaUpdatedAt": checked_at,
        "account": sanitize_account(&updated),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_jwt_claims_and_enforces_60s_cooldown() {
        let future_exp = chrono::Utc::now().timestamp() + 7200;
        let payload = URL_SAFE_NO_PAD.encode(
            json!({
                "exp": future_exp,
                "https://api.openai.com/auth": { "chatgpt_plan_type": "team" }
            })
            .to_string()
            .as_bytes(),
        );
        let jwt = format!("eyJhbGciOiJub25lIn0.{payload}.sig");
        let snap = json!({ "tokens": { "id_token": jwt } });
        let info = inspect_snapshot_jwt(&snap).expect("jwt claims should parse");
        assert_eq!(info.plan_tier, "team");
        assert!(!info.expired);
        assert!(info.expires_in_hours.unwrap_or(0.0) > 1.5);

        let recent = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let rem = check_cooldown_remaining(&recent);
        assert!(rem > 0 && rem <= COOLDOWN_SECS);
        assert_eq!(check_cooldown_remaining("2020-01-01T00:00:00Z"), 0);
    }
}
