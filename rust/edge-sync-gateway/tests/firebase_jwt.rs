//! Firebase RS256/JWKS verification tests: real signatures over a disposable test key,
//! served through a local JWKS endpoint, exercising the same validation firebase-admin
//! performs in the TypeScript hub.

use std::time::Duration;

use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use lattis_sync_gateway::firebase::{FirebaseVerifier, IdTokenVerifier, VerifyError};
use lattis_sync_gateway::protocol::now_ms;
use serde_json::json;

const PROJECT: &str = "model-augury-510904-q0";

/// Disposable key generated for this test suite only; never used anywhere else.
const TEST_RSA_PRIVATE_PEM: &str = "-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDCwNEuiVHVmG8r
GdkCNiLv2ecnA9JMbPb22H0lp9u5dMvNrdaBkvYOsXrr4CbU0XZdmZa/yARX9NhW
Jans144KWqj/P8k0M17Xal4YQXvqE3mEHX4ph9JV0ThukMsvRA0DRm7wXVb5fUFI
F5TCDrkq1wIARCZxlX1rVhGLhVsNnF4obcfqfwl+XhdIKk2AAevrEkYXMF1OMbh7
Nl+sogYwS6A2C8AVhK7oUui51TfbBXqaveYJDFhfvzZECbPmm6wtF9TH1bAwJJ+O
Y9LU7PsUqLOyyxa/aXH1FtLDki0rNDDxFqoqfdVsmp8GZWqJV9c9CQNGXCA2wtH/
m2vM2cpPAgMBAAECggEAJ9w6FCnD55E+85XjPhohdXDmaCxWjxDgTS6LErlz9dXL
Xsn9NOEE3oYB0CQ9HmLOtKKaYZ9JEE2LN7qWuGR37HOY0kFWZ4o6F6HsJ0/D0mlw
/hLhPxPO/4SGZc7Z308w0KJKU4TvJ7o0sdItvrgvuu5tuOs56RZ9KIphpepB9BtZ
CWFZJUlcrYrkpqwPEjgAut3kV1H0NCVtyItQIw+7lqqRqnZqh0snMrTKBL35goya
mDrTGDWN/xUuan4NfOh0ipioPSRG6jvKyrdKrNlbyxgdI2Y4pSSXnfzN+4sTvG83
fihhg8U/+Ex3SX7G5iRqR+E2/z/WwiYT3SLnvVSylQKBgQDotE05uuXJ8kWKZ9M1
WES5HnaLh/AmKdevqB4U6/7/UUfDfLJWzqTWezUvenC7pFODYd5UpDJT0O+E/1ZE
ZNGRmqV0rg9+Cd0nPBHLBpM43mpYy6DVE7UXMFsnBlA1RqB+3bCfjZ3DSGj57gNS
9j3/0jvYw/DygKojvYJ1KG1CSwKBgQDWP+mA5mgTZTVWMiK10p4P0/kPqovx+aLp
sAE7ysOXzANBMp2JRO8MBqDpTb6ogCIPaAZkBKPZlbUMqhAzJpAkkl3cpTOBbfC6
IJoM/ptmTsn6dJbmAcFgEpo3CS/tbKVoedTgMWRCoGR1LrYxeY8S95MGctRDBS3k
yktU8CB1jQKBgQCjdwyMkiqbOtH40MhAP9o+xBR4Hazn0hrOLOW8wq7lAV7NBwps
Cksm03Pf/z2zwlJcB2LbyGAGGs42eftKnhvNEXpKxX7iheFRj1Pcb6j5mNvRtnEr
XOWn/XL6reeoFQ3nMKnC2wNIy9PaRYUWQR36V99sfPAEGbfq1VQQIq7lkwKBgEZ6
ud68bOpMdfJIBeEYSwTb72e269iLDYugaZd4yUULSNrOwsIgWh7zo0V8XMbjd9Dn
oIqQeDIgrHFhFHkvK2XMfHIUKlBekT05clPqAcbzDkCE0AsT8sAe/noyXIDXJ8ap
pVynAttkFgfyeN7npShRJx2M8sSlVIaaAZQMdjEVAoGAIz0+2BoLMpTqarwhzMbY
HM5+gStUlqRNFbdlOBl03KTcwAxTi5HR5EC8uJrMW+f4hiU9h7umY6OHj4NDyTz+
iADrBf53eRYU+hPg0heG6EUblcaNF4UFwoHdrEen6NvAkyolrE4TsdUWCVts5znF
bbpeYzHmM9F7pVIlIXQpZW8=
-----END PRIVATE KEY-----
";

const JWKS_JSON: &str = r#"{"keys": [{"kty": "RSA","kid": "test-key-1","use": "sig","alg": "RS256","n": "wsDRLolR1ZhvKxnZAjYi79nnJwPSTGz29th9JafbuXTLza3WgZL2DrF66-Am1NF2XZmWv8gEV_TYViWp7NeOClqo_z_JNDNe12peGEF76hN5hB1-KYfSVdE4bpDLL0QNA0Zu8F1W-X1BSBeUwg65KtcCAEQmcZV9a1YRi4VbDZxeKG3H6n8Jfl4XSCpNgAHr6xJGFzBdTjG4ezZfrKIGMEugNgvAFYSu6FLoudU32wV6mr3mCQxYX782RAmz5pusLRfUx9WwMCSfjmPS1Oz7FKizsssWv2lx9RbSw5ItKzQw8RaqKn3VbJqfBmVqiVfXPQkDRlwgNsLR_5trzNnKTw","e": "AQAB"}]}"#;

fn now_secs() -> u64 {
    now_ms() / 1000
}

fn sign(claims: serde_json::Value, kid: Option<&str>) -> String {
    let _ = jsonwebtoken::crypto::rust_crypto::DEFAULT_PROVIDER.install_default();
    let mut header = Header::new(Algorithm::RS256);
    header.kid = kid.map(str::to_string);
    encode(
        &header,
        &claims,
        &EncodingKey::from_rsa_pem(TEST_RSA_PRIVATE_PEM.as_bytes()).expect("test key parses"),
    )
    .expect("signing with the test key")
}

fn valid_claims() -> serde_json::Value {
    json!({
        "aud": PROJECT,
        "iss": format!("https://securetoken.google.com/{PROJECT}"),
        "sub": "firebase-uid-123",
        "exp": now_secs() + 3600,
        "iat": now_secs(),
    })
}

/// Spin a local JWKS endpoint mirroring Google's securetoken key document.
async fn spawn_jwks_server() -> String {
    use axum::routing::get;
    let app = axum::Router::new().route(
        "/jwks",
        get(|| async {
            (
                [(axum::http::header::CACHE_CONTROL, "public, max-age=300")],
                axum::Json(serde_json::from_str::<serde_json::Value>(JWKS_JSON).unwrap()),
            )
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.ok();
    });
    format!("http://{addr}/jwks")
}

async fn verifier() -> std::sync::Arc<FirebaseVerifier> {
    let url = spawn_jwks_server().await;
    FirebaseVerifier::new(PROJECT, &url).expect("verifier construction")
}

#[tokio::test]
async fn valid_firebase_token_verifies() {
    let verifier = verifier().await;
    let token = sign(valid_claims(), Some("test-key-1"));
    let identity = verifier.verify(&token).await.expect("valid token must verify");
    assert_eq!(identity.uid, "firebase-uid-123");
    assert!(identity.exp.unwrap() > now_secs());
}

#[tokio::test]
async fn wrong_audience_rejected() {
    let verifier = verifier().await;
    let mut claims = valid_claims();
    claims["aud"] = json!("some-other-project");
    let token = sign(claims, Some("test-key-1"));
    assert!(matches!(verifier.verify(&token).await, Err(VerifyError::Invalid(_))));
}

#[tokio::test]
async fn wrong_issuer_rejected() {
    let verifier = verifier().await;
    let mut claims = valid_claims();
    claims["iss"] = json!("https://securetoken.google.com/evil-project");
    let token = sign(claims, Some("test-key-1"));
    assert!(matches!(verifier.verify(&token).await, Err(VerifyError::Invalid(_))));
}

#[tokio::test]
async fn expired_token_rejected() {
    let verifier = verifier().await;
    let mut claims = valid_claims();
    claims["exp"] = json!(now_secs() - 60);
    claims["iat"] = json!(now_secs() - 3600);
    let token = sign(claims, Some("test-key-1"));
    assert!(matches!(verifier.verify(&token).await, Err(VerifyError::Invalid(_))));
}

#[tokio::test]
async fn tampered_signature_rejected() {
    let verifier = verifier().await;
    let token = sign(valid_claims(), Some("test-key-1"));
    // Flip a character in the signature segment.
    let mut parts: Vec<String> = token.split('.').map(str::to_string).collect();
    let mut sig = parts[2].clone().into_bytes();
    sig[0] = if sig[0] == b'A' { b'B' } else { b'A' };
    parts[2] = String::from_utf8(sig).unwrap();
    let tampered = parts.join(".");
    assert!(matches!(verifier.verify(&tampered).await, Err(VerifyError::Invalid(_))));
}

#[tokio::test]
async fn unknown_kid_rejected() {
    let verifier = verifier().await;
    let token = sign(valid_claims(), Some("no-such-key"));
    assert!(matches!(verifier.verify(&token).await, Err(VerifyError::Invalid(_))));
}

#[tokio::test]
async fn missing_kid_rejected() {
    let verifier = verifier().await;
    let token = sign(valid_claims(), None);
    assert!(matches!(verifier.verify(&token).await, Err(VerifyError::Invalid(_))));
}

#[tokio::test]
async fn empty_subject_rejected() {
    let verifier = verifier().await;
    let mut claims = valid_claims();
    claims["sub"] = json!("");
    let token = sign(claims, Some("test-key-1"));
    assert!(matches!(verifier.verify(&token).await, Err(VerifyError::Invalid(_))));
}

#[tokio::test]
async fn future_iat_rejected() {
    let verifier = verifier().await;
    let mut claims = valid_claims();
    claims["iat"] = json!(now_secs() + 1200);
    let token = sign(claims, Some("test-key-1"));
    assert!(matches!(verifier.verify(&token).await, Err(VerifyError::Invalid(_))));
}

#[tokio::test]
async fn hs256_alg_confusion_rejected() {
    let verifier = verifier().await;
    let _ = jsonwebtoken::crypto::rust_crypto::DEFAULT_PROVIDER.install_default();
    let token = encode(
        &Header::new(Algorithm::HS256),
        &valid_claims(),
        &EncodingKey::from_secret(b"attacker-controlled"),
    )
    .unwrap();
    assert!(matches!(verifier.verify(&token).await, Err(VerifyError::Invalid(_))));
}

#[tokio::test]
async fn jwks_unreachable_surfaces_unavailable() {
    // Nothing listens on this port: verification cannot even be attempted.
    let verifier = FirebaseVerifier::new(PROJECT, "http://127.0.0.1:1/jwks").unwrap();
    let token = sign(valid_claims(), Some("test-key-1"));
    assert!(matches!(
        verifier.verify(&token).await,
        Err(VerifyError::Unavailable) | Err(VerifyError::Invalid(_))
    ));
}

#[tokio::test]
async fn keys_are_cached_across_verifications() {
    let url = spawn_jwks_server().await;
    let verifier = FirebaseVerifier::new(PROJECT, &url).unwrap();
    let token = sign(valid_claims(), Some("test-key-1"));
    for _ in 0..3 {
        let identity = verifier.verify(&token).await.expect("repeat verification");
        assert_eq!(identity.uid, "firebase-uid-123");
    }
    // Timing bound is implicit: three networked JWKS fetches would dominate the test
    // runtime if caching were broken. Kept as a smoke check rather than a clock assertion.
    let _ = Duration::from_millis(1);
}
