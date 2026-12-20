//! Firebase ID token verification, mirroring `adminAuth.verifyIdToken` used by server.ts:
//! RS256 signature checked against Google's securetoken JWKS, `aud` == project id,
//! `iss` == `https://securetoken.google.com/<project id>`, `exp` strictly in the future,
//! `iat` not in the future, `sub` a non-empty string.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use jsonwebtoken::{Algorithm, DecodingKey, Validation, crypto, decode, decode_header, jwk::JwkSet};
use tokio::sync::RwLock;

/// Identity produced by a successful token verification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedIdentity {
    pub uid: String,
    /// Token expiry in seconds since the Unix epoch, when the token carries `exp`.
    pub exp: Option<u64>,
}

#[derive(Debug)]
pub enum VerifyError {
    /// The token itself is at fault: malformed, bad signature, wrong aud/iss, expired,
    /// future iat, or empty sub. Maps to close code 4003, exactly like a
    /// `verifyIdToken` rejection in the TypeScript hub.
    Invalid(&'static str),
    /// Verification could not be attempted (JWKS unreachable). Also maps to 4003;
    /// the client retries with a fresh token anyway.
    Unavailable,
}

#[async_trait]
pub trait IdTokenVerifier: Send + Sync {
    async fn verify(&self, token: &str) -> Result<VerifiedIdentity, VerifyError>;
}

/// Minimum delay between JWKS refetches so tokens with random `kid`s cannot force the
/// gateway into a fetch loop against Google.
const MIN_REFETCH_INTERVAL: Duration = Duration::from_secs(10);
const MIN_KEY_CACHE_TTL: Duration = Duration::from_secs(60);
const MAX_KEY_CACHE_TTL: Duration = Duration::from_secs(24 * 3600);
const DEFAULT_KEY_CACHE_TTL: Duration = Duration::from_secs(300);
/// Tolerance for `iat`-in-the-future checks to absorb clock skew between signers.
const MAX_IAT_SKEW_SECS: u64 = 300;

struct KeyCache {
    keys: HashMap<String, DecodingKey>,
    refresh_after: Instant,
    last_fetch: Option<Instant>,
}

pub struct FirebaseVerifier {
    jwks_url: String,
    http: reqwest::Client,
    validation: Validation,
    cache: RwLock<KeyCache>,
}

impl FirebaseVerifier {
    pub fn new(project_id: &str, jwks_url: &str) -> Result<Arc<Self>, VerifyError> {
        // Process-wide RustCrypto provider for jsonwebtoken; installing is idempotent-fail,
        // so a repeated call (or another component installing first) is not an error here.
        let _ = crypto::rust_crypto::DEFAULT_PROVIDER.install_default();

        let mut validation = Validation::new(Algorithm::RS256);
        // firebase-admin rejects expired tokens strictly; no leeway.
        validation.leeway = 0;
        validation.validate_exp = true;
        validation.validate_nbf = false;
        validation.set_audience(&[project_id]);
        validation.set_issuer(&[format!("https://securetoken.google.com/{project_id}")]);
        validation.set_required_spec_claims(&["exp", "aud", "iss", "sub"]);

        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| VerifyError::Unavailable)?;

        Ok(Arc::new(Self {
            jwks_url: jwks_url.to_string(),
            http,
            validation,
            cache: RwLock::new(KeyCache {
                keys: HashMap::new(),
                refresh_after: Instant::now(),
                last_fetch: None,
            }),
        }))
    }

    /// Fetch the JWKS document and honor the response's Cache-Control max-age, clamped
    /// to a sane window in case the header is missing or absurd.
    async fn fetch_keys(&self) -> Result<(HashMap<String, DecodingKey>, Duration), VerifyError> {
        let response = self
            .http
            .get(&self.jwks_url)
            .send()
            .await
            .map_err(|_| VerifyError::Unavailable)?;
        if !response.status().is_success() {
            return Err(VerifyError::Unavailable);
        }
        let max_age = response
            .headers()
            .get(reqwest::header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_cache_control_max_age)
            .unwrap_or(DEFAULT_KEY_CACHE_TTL)
            .clamp(MIN_KEY_CACHE_TTL, MAX_KEY_CACHE_TTL);
        let set: JwkSet = response.json().await.map_err(|_| VerifyError::Unavailable)?;
        let mut keys = HashMap::new();
        for jwk in &set.keys {
            if let Some(kid) = jwk.common.key_id.as_ref() {
                if let Ok(key) = DecodingKey::from_jwk(jwk) {
                    keys.insert(kid.clone(), key);
                }
            }
        }
        if keys.is_empty() {
            return Err(VerifyError::Unavailable);
        }
        Ok((keys, max_age))
    }

    async fn key_for_kid(&self, kid: &str) -> Result<DecodingKey, VerifyError> {
        {
            let cache = self.cache.read().await;
            if cache.refresh_after > Instant::now() {
                if let Some(key) = cache.keys.get(kid) {
                    return Ok(key.clone());
                }
            }
        }

        let mut cache = self.cache.write().await;
        // Re-check: another task may have refetched while we waited on the write lock.
        if cache.refresh_after > Instant::now() {
            if let Some(key) = cache.keys.get(kid) {
                return Ok(key.clone());
            }
        }
        if let Some(last) = cache.last_fetch {
            if last.elapsed() < MIN_REFETCH_INTERVAL {
                // Key rotation does happen, but not this often: treat unknown kids as hostile noise.
                return Err(VerifyError::Invalid("unknown key id"));
            }
        }
        cache.last_fetch = Some(Instant::now());
        match self.fetch_keys().await {
            Ok((keys, max_age)) => {
                cache.refresh_after = Instant::now() + max_age;
                cache.keys = keys;
                cache.keys.get(kid).cloned().ok_or(VerifyError::Invalid("unknown key id"))
            }
            Err(err) => Err(err),
        }
    }
}

/// `aud`/`iss` membership is enforced by `Validation`; only the claims the hub itself
/// inspects need to deserialize here.
#[derive(Debug, serde::Deserialize)]
struct FirebaseClaims {
    sub: String,
    exp: u64,
    iat: Option<u64>,
}

#[async_trait]
impl IdTokenVerifier for FirebaseVerifier {
    async fn verify(&self, token: &str) -> Result<VerifiedIdentity, VerifyError> {
        let header = decode_header(token).map_err(|_| VerifyError::Invalid("malformed header"))?;
        if header.alg != Algorithm::RS256 {
            return Err(VerifyError::Invalid("unexpected algorithm"));
        }
        let kid = header.kid.ok_or(VerifyError::Invalid("missing key id"))?;
        let key = self.key_for_kid(&kid).await?;

        let token_data = decode::<FirebaseClaims>(token, &key, &self.validation).map_err(|err| {
            match err.kind() {
                jsonwebtoken::errors::ErrorKind::ExpiredSignature => VerifyError::Invalid("token expired"),
                _ => VerifyError::Invalid("signature or claims validation failed"),
            }
        })?;
        let claims = token_data.claims;

        // firebase-admin additionally rejects a future iat and an empty sub.
        let now_secs = crate::protocol::now_ms() / 1000;
        if let Some(iat) = claims.iat {
            if iat > now_secs + MAX_IAT_SKEW_SECS {
                return Err(VerifyError::Invalid("iat in the future"));
            }
        }
        if claims.sub.is_empty() {
            return Err(VerifyError::Invalid("empty subject"));
        }

        Ok(VerifiedIdentity {
            uid: claims.sub,
            exp: Some(claims.exp),
        })
    }
}

/// Extract `max-age` seconds from a Cache-Control header value.
fn parse_cache_control_max_age(value: &str) -> Option<Duration> {
    for directive in value.split(',') {
        let directive = directive.trim();
        if let Some(rest) = directive.strip_prefix("max-age=") {
            if let Ok(secs) = rest.trim().parse::<u64>() {
                return Some(Duration::from_secs(secs));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_control_parsing() {
        assert_eq!(
            parse_cache_control_max_age("public, max-age=19359, must-revalidate, no-transform"),
            Some(Duration::from_secs(19359))
        );
        assert_eq!(parse_cache_control_max_age("no-store"), None);
        assert_eq!(parse_cache_control_max_age("max-age=abc"), None);
    }
}
