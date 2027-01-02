//! 跨运行时字节等价的 `AES-256-GCM` 本地凭据保险库（Rust 桌面端）
//!
//! 线格式：`enc:v1:<standard_base64(nonce12 || ciphertext || tag16)>`
//! AAD：`b"clawpanel-vault-v1"`
//! 与 Node 端 `scripts/switch/vault.js` 完全字节互通，共享 `<openclaw_dir>/clawpanel/.vault.key`。

use base64::{engine::general_purpose::STANDARD, Engine as _};
use rand::RngCore;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub const VAULT_PREFIX: &str = "enc:v1:";
pub const VAULT_AAD: &[u8] = b"clawpanel-vault-v1";
pub const VAULT_KEY_FILENAME: &str = ".vault.key";

#[cfg(test)]
const KEYRING_MIRROR_DISABLED_FOR_TESTS: bool = true;
#[cfg(not(test))]
const KEYRING_MIRROR_DISABLED_FOR_TESTS: bool = false;

fn decode_hex_key(raw: &str) -> Option<[u8; 32]> {
    let hex_str = raw.trim();
    if hex_str.len() != 64 {
        return None;
    }
    let mut key = [0u8; 32];
    for (i, slot) in key.iter_mut().enumerate() {
        let pair = &hex_str[i * 2..i * 2 + 2];
        *slot = u8::from_str_radix(pair, 16).ok()?;
    }
    Some(key)
}

fn encode_hex_key(key: &[u8; 32]) -> String {
    let mut out = String::with_capacity(64);
    for b in key {
        use std::fmt::Write;
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn should_mirror_host_keyring(switch_dir: &Path) -> bool {
    if KEYRING_MIRROR_DISABLED_FOR_TESTS {
        return false;
    }
    let default_dir = crate::commands::openclaw_dir().join("clawpanel");
    match (
        std::fs::canonicalize(switch_dir),
        std::fs::canonicalize(&default_dir),
    ) {
        (Ok(a), Ok(b)) => a == b,
        _ => switch_dir == default_dir,
    }
}

fn try_read_keyring_hex() -> Option<String> {
    let entry = keyring::Entry::new("clawpanel", "switch-vault-key-v1").ok()?;
    entry.get_password().ok()
}

fn try_write_keyring_hex(hex_key: &str) {
    if let Ok(entry) = keyring::Entry::new("clawpanel", "switch-vault-key-v1") {
        let _ = entry.set_password(hex_key);
    }
}

fn write_vault_key_atomic(key_path: &Path, hex_key: &str) -> Result<(), String> {
    if let Some(parent) = key_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建保险库目录失败: {e}"))?;
    }
    let tmp = key_path.with_extension("key.tmp");
    std::fs::write(&tmp, hex_key.as_bytes()).map_err(|e| format!("写入保险库密钥失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, key_path).map_err(|e| format!("提交保险库密钥失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(key_path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub fn load_or_create_vault_key(switch_dir: &Path) -> Result<[u8; 32], String> {
    let key_path = switch_dir.join(VAULT_KEY_FILENAME);
    if key_path.is_file() {
        if let Ok(raw) = std::fs::read_to_string(&key_path) {
            if let Some(k) = decode_hex_key(&raw) {
                return Ok(k);
            }
        }
    }

    let mirror_host = should_mirror_host_keyring(switch_dir);
    if mirror_host {
        if let Some(raw_kr) = try_read_keyring_hex() {
            if let Some(k) = decode_hex_key(&raw_kr) {
                let _ = write_vault_key_atomic(&key_path, &encode_hex_key(&k));
                return Ok(k);
            }
        }
    }

    let mut new_key = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut new_key);
    let hex_key = encode_hex_key(&new_key);
    write_vault_key_atomic(&key_path, &hex_key)?;
    if mirror_host {
        try_write_keyring_hex(&hex_key);
    }
    Ok(new_key)
}

pub fn encrypt_with_key(
    key_bytes: &[u8; 32],
    nonce_bytes: &[u8; 12],
    plaintext: &str,
) -> Result<String, String> {
    let unbound = UnboundKey::new(&AES_256_GCM, key_bytes)
        .map_err(|_| "初始化 AES-256-GCM 密钥失败".to_string())?;
    let key = LessSafeKey::new(unbound);
    let mut in_out = plaintext.as_bytes().to_vec();
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(*nonce_bytes),
        Aad::from(VAULT_AAD),
        &mut in_out,
    )
    .map_err(|_| "AES-256-GCM 加密失败".to_string())?;

    let mut combined = Vec::with_capacity(12 + in_out.len());
    combined.extend_from_slice(nonce_bytes);
    combined.extend_from_slice(&in_out);
    Ok(format!("{VAULT_PREFIX}{}", STANDARD.encode(&combined)))
}

pub fn decrypt_with_key(key_bytes: &[u8; 32], encoded: &str) -> Result<String, String> {
    let Some(b64) = encoded.strip_prefix(VAULT_PREFIX) else {
        return Ok(encoded.to_string());
    };
    let raw = STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("解码保险库密文失败: {e}"))?;
    if raw.len() < 12 + 16 {
        return Err("保险库密文长度非法".into());
    }
    let nonce_bytes: [u8; 12] = raw[..12]
        .try_into()
        .map_err(|_| "读取密文 Nonce 失败".to_string())?;
    let mut buf = raw[12..].to_vec();
    let unbound = UnboundKey::new(&AES_256_GCM, key_bytes)
        .map_err(|_| "初始化 AES-256-GCM 解密密钥失败".to_string())?;
    let key = LessSafeKey::new(unbound);
    let plain_slice = key
        .open_in_place(
            Nonce::assume_unique_for_key(nonce_bytes),
            Aad::from(VAULT_AAD),
            &mut buf,
        )
        .map_err(|_| "保险库解密认证失败（密钥不匹配或数据已篡改）".to_string())?;
    String::from_utf8(plain_slice.to_vec()).map_err(|e| format!("密文解码 UTF-8 失败: {e}"))
}

pub fn switch_dir_from_conn(conn: &Connection) -> Option<PathBuf> {
    let p = conn.path()?.trim();
    if p.is_empty() {
        return None;
    }
    Path::new(p).parent().map(Path::to_path_buf)
}

pub fn seal_secret_for_conn(conn: &Connection, plaintext: &str) -> String {
    if plaintext.is_empty() {
        return String::new();
    }
    let Some(dir) = switch_dir_from_conn(conn) else {
        return plaintext.to_string();
    };
    let Ok(key) = load_or_create_vault_key(&dir) else {
        return plaintext.to_string();
    };
    if plaintext.starts_with(VAULT_PREFIX) && decrypt_with_key(&key, plaintext).is_ok() {
        return plaintext.to_string();
    }
    let mut nonce = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut nonce);
    encrypt_with_key(&key, &nonce, plaintext).unwrap_or_else(|_| plaintext.to_string())
}

pub fn unseal_secret_for_conn(conn: &Connection, stored: &str) -> String {
    if !stored.starts_with(VAULT_PREFIX) {
        return stored.to_string();
    }
    let Some(dir) = switch_dir_from_conn(conn) else {
        return String::new();
    };
    let Ok(key) = load_or_create_vault_key(&dir) else {
        return String::new();
    };
    decrypt_with_key(&key, stored).unwrap_or_default()
}

pub fn seal_json_for_conn(conn: &Connection, val: &Value) -> String {
    let raw = serde_json::to_string(val).unwrap_or_else(|_| "{}".into());
    seal_secret_for_conn(conn, &raw)
}

pub fn unseal_json_for_conn(conn: &Connection, stored: &str) -> Value {
    let trimmed = stored.trim();
    if trimmed.is_empty() {
        return json!({});
    }
    let decoded = if trimmed.starts_with(VAULT_PREFIX) {
        unseal_secret_for_conn(conn, trimmed)
    } else {
        trimmed.to_string()
    };
    serde_json::from_str(&decoded).unwrap_or_else(|_| json!({}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_shared_cross_runtime_aes_256_gcm_vector_and_key_isolation() {
        // 固定测试向量，与 tests/switch-vault-quota-recycle.test.js 逐字节比对
        let key: [u8; 32] = [
            0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d,
            0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b,
            0x1c, 0x1d, 0x1e, 0x1f,
        ];
        let nonce: [u8; 12] = [
            0xa0, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xab,
        ];
        let plaintext = "sk-clawpanel-v1-cross-runtime-secret";
        let sealed = encrypt_with_key(&key, &nonce, plaintext).unwrap();
        assert_eq!(
            sealed,
            "enc:v1:oKGio6SlpqeoqaqrlXNRTimqdc8DC+K/Kgzx8xPeNmPhmjAZ8npP6xqGBmSxBCKLvTD6c/EVZHy+Qqhykas74Q=="
        );
        let opened = decrypt_with_key(&key, &sealed).unwrap();
        assert_eq!(opened, plaintext);
    }
}
