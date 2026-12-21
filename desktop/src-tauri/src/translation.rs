use std::{fs, ops::Range, path::PathBuf, time::Duration};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

const CONFIG_FILE: &str = "translate-provider-config.json";
const BAIDU_ENDPOINT: &str = "https://fanyi-api.baidu.com/api/trans/vip/translate";
const VOLCENGINE_HOST: &str = "translate.volcengineapi.com";
const VOLCENGINE_VERSION: &str = "2020-06-01";

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct TranslateProviderConfig {
    pub provider: TranslateProvider,
    #[serde(rename = "baiduAppId")]
    pub baidu_app_id: String,
    #[serde(rename = "baiduSecret")]
    pub baidu_secret: String,
    #[serde(rename = "volcengineAccessKey")]
    pub volcengine_access_key: String,
    #[serde(rename = "volcengineSecretKey")]
    pub volcengine_secret_key: String,
    #[serde(rename = "volcengineRegion")]
    pub volcengine_region: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TranslateProvider {
    #[serde(alias = "openai_compatible")]
    Unconfigured,
    Baidu,
    Volcengine,
}

impl Default for TranslateProviderConfig {
    fn default() -> Self {
        Self {
            provider: TranslateProvider::Unconfigured,
            baidu_app_id: String::new(),
            baidu_secret: String::new(),
            volcengine_access_key: String::new(),
            volcengine_secret_key: String::new(),
            volcengine_region: "cn-north-1".to_string(),
        }
    }
}

impl TranslateProvider {
    pub fn display_name(&self) -> &'static str {
        match self {
            Self::Unconfigured => "未配置",
            Self::Baidu => "百度翻译",
            Self::Volcengine => "火山翻译",
        }
    }
}

use crate::vault;

fn masked(mut config: TranslateProviderConfig) -> TranslateProviderConfig {
    for field in [
        &mut config.baidu_app_id,
        &mut config.baidu_secret,
        &mut config.volcengine_access_key,
        &mut config.volcengine_secret_key,
    ] {
        if !field.is_empty() {
            *field = vault::MASK.into();
        }
    }
    config
}

pub fn resolve(
    app: &AppHandle,
    mut config: TranslateProviderConfig,
) -> Result<TranslateProviderConfig, String> {
    let current = load_config(app)?;
    for (field, saved) in [
        (&mut config.baidu_app_id, current.baidu_app_id),
        (&mut config.baidu_secret, current.baidu_secret),
        (
            &mut config.volcengine_access_key,
            current.volcengine_access_key,
        ),
        (
            &mut config.volcengine_secret_key,
            current.volcengine_secret_key,
        ),
    ] {
        if field == vault::MASK {
            *field = saved;
        }
    }
    Ok(sanitize_config(config))
}

fn read_file(app: &AppHandle) -> Result<(TranslateProviderConfig, Option<String>), String> {
    read_provider_file(config_path(app)?)
}

fn read_provider_file(path: PathBuf) -> Result<(TranslateProviderConfig, Option<String>), String> {
    let raw = match fs::read(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok((TranslateProviderConfig::default(), None))
        }
        Err(_) => return Err("无法读取翻译配置".into()),
    };
    let mut data: Value = serde_json::from_slice(&raw).map_err(|_| "翻译配置格式错误")?;
    let mut old = None;
    if let Some(id) = data["credential"].as_str() {
        let target = vault::name("translation", id)?;
        let payload = vault::read(&target)?;
        let secrets: Value = match payload {
            Some(raw) => serde_json::from_str(&raw).map_err(|_| "翻译凭据格式错误")?,
            None => json!({}),
        };
        for key in [
            "baiduAppId",
            "baiduSecret",
            "volcengineAccessKey",
            "volcengineSecretKey",
        ] {
            data[key] = json!(secrets[key].as_str().unwrap_or_default());
        }
        old = Some(target);
    }
    let config = serde_json::from_value(data).map_err(|_| "翻译配置字段不完整")?;
    Ok((sanitize_config(config), old))
}

const NO_PROVIDER: &str = "请在「设置 → 模型与服务」中配置百度翻译或火山翻译";

pub fn active_config(app: &AppHandle) -> Result<TranslateProviderConfig, String> {
    let config = load_config(app)?;
    validate_config(&config)?;
    Ok(config)
}

fn load_config(app: &AppHandle) -> Result<TranslateProviderConfig, String> {
    read_file(app).map(|(config, _)| config)
}

#[test]
#[ignore = "Uses configured translation provider on public comic fixtures"]
fn live_comic_int8_translation() {
    let folder = PathBuf::from(std::env::var_os("TABKEEP_COMIC_FIXTURE").unwrap());
    let config_path = PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap())
        .join("com.tabkeep.desktop").join(CONFIG_FILE);
    let (config, _) = read_provider_file(config_path).unwrap();
    let mut regions: Vec<Value> = serde_json::from_slice(&fs::read(folder.join("regions.json")).unwrap()).unwrap();
    let texts: Vec<_> = regions.iter().map(|r| r["sourceText"].as_str().unwrap().to_owned()).collect();
    assert!(!texts.is_empty() && texts.len() <= 20);
    let results = tauri::async_runtime::block_on(async {
        translate_comic_batch(&reqwest::Client::new(), &config, &texts, "ja-JP", "zh-CN").await
    });
    assert_eq!(results.len(), texts.len());
    for ((region, source), result) in regions.iter_mut().zip(texts).zip(results) {
        let value = result.unwrap();
        assert!(crate::usable_comic_text(&source, &value));
        region["translatedText"] = json!(value);
    }
    fs::write(folder.join("translated.json"), serde_json::to_vec(&regions).unwrap()).unwrap();
}

pub fn read_settings(app: &AppHandle) -> Result<TranslateProviderConfig, String> {
    let (config, old) = read_file(app)?;
    if old.is_none() && has_keys(&config) {
        store(app, &config, None)?;
    }
    Ok(masked(config))
}

fn has_keys(config: &TranslateProviderConfig) -> bool {
    [
        &config.baidu_app_id,
        &config.baidu_secret,
        &config.volcengine_access_key,
        &config.volcengine_secret_key,
    ]
    .iter()
    .any(|s| !s.is_empty())
}

fn store(
    app: &AppHandle,
    config: &TranslateProviderConfig,
    old: Option<String>,
) -> Result<(), String> {
    let path = config_path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| "创建翻译配置目录失败")?;
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    let target = vault::name("translation", &id)?;
    let mut public = json!(TranslateProviderConfig::default());
    public["provider"] = json!(config.provider);
    public["volcengineRegion"] = json!(config.volcengine_region);
    if has_keys(config) {
        vault::write(&target, &json!(config).to_string())?;
        public["credential"] = json!(id);
    }
    let tmp = path.with_extension(format!("{id}.tmp"));
    if fs::write(&tmp, public.to_string())
        .and_then(|_| fs::rename(&tmp, &path))
        .is_err()
    {
        let _ = fs::remove_file(tmp);
        let _ = vault::delete(&target);
        return Err("写入翻译配置失败，已保留原配置".into());
    }
    if let Some(name) = old {
        let _ = vault::delete(&name);
    }
    Ok(())
}

pub fn save_config(
    app: &AppHandle,
    config: &TranslateProviderConfig,
) -> Result<TranslateProviderConfig, String> {
    let config = resolve(app, config.clone())?;
    if config.provider != TranslateProvider::Unconfigured {
        validate_config(&config)?;
    }
    store(app, &config, read_file(app)?.1)?;
    Ok(masked(config))
}

pub fn validate_config(config: &TranslateProviderConfig) -> Result<(), String> {
    match config.provider {
        TranslateProvider::Unconfigured => Err(NO_PROVIDER.into()),
        TranslateProvider::Baidu => {
            if config.baidu_app_id.trim().is_empty() || config.baidu_secret.trim().is_empty() {
                Err("请先填写百度翻译 App ID 和密钥".to_string())
            } else {
                Ok(())
            }
        }
        TranslateProvider::Volcengine => {
            if config.volcengine_access_key.trim().is_empty()
                || config.volcengine_secret_key.trim().is_empty()
                || config.volcengine_region.trim().is_empty()
            {
                Err("请先填写火山翻译 Access Key 和 Secret Key".to_string())
            } else {
                Ok(())
            }
        }
    }
}

pub async fn translate_fast_provider(
    client: &reqwest::Client,
    config: &TranslateProviderConfig,
    text: &str,
    source_lang: &str,
    target_lang: &str,
) -> Result<String, String> {
    match config.provider {
        TranslateProvider::Baidu => {
            translate_baidu(client, config, text, source_lang, target_lang).await
        }
        TranslateProvider::Volcengine => {
            translate_volcengine(client, config, text, source_lang, target_lang).await
        }
        TranslateProvider::Unconfigured => Err(NO_PROVIDER.to_string()),
    }
}

pub fn unchanged(text: &str, result: &str) -> bool {
    text.split_whitespace()
        .flat_map(str::chars)
        .eq(result.split_whitespace().flat_map(str::chars))
}

// 整句被当作中文原样返回时，仅补译独立英文短语，避免改写中文或拆开网址、标识符。
fn english_parts(text: &str, result: &str, source: &str, target: &str) -> Vec<Range<usize>> {
    if volcengine_lang(source, true) != "auto"
        || !matches!(volcengine_lang(target, false).as_str(), "zh" | "zh-Hant")
        || !text.contains(|c| matches!(c, '一'..='鿿'))
        || text.contains(|c| matches!(c, 'ぁ'..='ヿ' | '가'..='힣'))
        || !unchanged(text, result)
    {
        return Vec::new();
    }

    let mut parts = Vec::new();
    let mut start = 0;
    let boundary = |c: char| !c.is_ascii() || matches!(c, '\n' | '\r');
    for (end, separator) in text
        .match_indices(boundary)
        .chain(std::iter::once((text.len(), "")))
    {
        let raw = &text[start..end];
        let phrase = raw
            .trim()
            .trim_end_matches(['.', ',', '!', '?', ';'])
            .trim_end();
        if phrase.len() >= 2
            && phrase.starts_with(|c: char| c.is_ascii_alphabetic())
            && phrase.ends_with(|c: char| c.is_ascii_alphabetic())
            && phrase
                .chars()
                .all(|c| c.is_ascii_alphabetic() || matches!(c, ' ' | '\'' | '-'))
            && phrase
                .split_whitespace()
                .all(|word| !word.chars().skip(1).any(|c| c.is_ascii_uppercase()))
        {
            let offset = start + raw.len() - raw.trim_start().len();
            parts.push(offset..offset + phrase.len());
        }
        start = end + separator.len();
    }
    parts
}

fn replace_parts(text: &str, parts: &[Range<usize>], translations: &[String]) -> String {
    let mut output = text.to_string();
    for (range, value) in parts.iter().zip(translations).rev() {
        output.replace_range(range.clone(), value.trim());
    }
    output
}

pub async fn translate_volcengine_selection(
    client: &reqwest::Client,
    config: &TranslateProviderConfig,
    text: &str,
    source: &str,
    target: &str,
) -> Result<String, String> {
    let result = translate_volcengine(client, config, text, source, target).await?;
    let parts = english_parts(text, &result, source, target);
    if parts.is_empty() {
        return Ok(result);
    }
    let phrases: Vec<_> = parts.iter().map(|r| text[r.clone()].to_string()).collect();
    let translations = translate_volcengine_batch(client, config, &phrases, "en", target).await?;
    Ok(replace_parts(text, &parts, &translations))
}

// Separate cached gaps and bound the UTF-8 payload without cutting a balloon.
pub fn comic_runs(pending: &[usize], texts: &[String]) -> Vec<std::ops::Range<usize>> {
    let mut runs = Vec::new();
    let mut start = 0;
    let mut bytes = 0;
    for (i, text) in texts.iter().enumerate() {
        if i > start && (pending[i] != pending[i-1] + 1 || bytes + text.len() > 4500) {
            runs.push(start..i);
            start = i;
            bytes = 0;
        }
        bytes += text.len() + 1;
    }
    if start < texts.len() { runs.push(start..texts.len()); }
    runs
}

pub async fn translate_comic_batch(
    client: &reqwest::Client,
    config: &TranslateProviderConfig,
    texts: &[String],
    source_lang: &str,
    target_lang: &str,
) -> Vec<Result<String, String>> {
    if texts.len() > 1 && texts.iter().all(|t| !t.trim().is_empty()) {
        let page = texts.iter().map(|text| text.replace(['\n', '\r'], " "))
            .collect::<Vec<_>>().join("\n");
        let result = translate_fast_provider_batch(client, config, &[page], source_lang, target_lang).await;
        match result.into_iter().next() {
            Some(Ok(value)) => {
                if let Some(lines) = parse_comic_page(&value, texts) {
                    return lines.into_iter().map(Ok).collect();
                }
            }
            Some(Err(err)) => return vec![Err(err); texts.len()],
            None => {}
        }
    }
    let mut output = Vec::new();
    for batch in texts.chunks(8) {
        output.extend(translate_fast_provider_batch(client, config, batch, source_lang, target_lang).await);
    }
    output
}

fn parse_comic_page(value: &str, texts: &[String]) -> Option<Vec<String>> {
    let mut lines = value.trim().lines().map(str::trim);
    let mut out = Vec::new();
    for source in texts {
        let line = lines.next()?;
        if !crate::usable_comic_text(source, line) { return None; }
        out.push(line.to_owned());
    }
    lines.next().is_none().then_some(out)
}

#[test]
fn comic_context_boundaries() {
    let texts = vec!["字".repeat(900); 3];
    assert_eq!(comic_runs(&[0,1,2], &texts), vec![0..1,1..2,2..3]);
    let lines = vec![String::from("对白"); 10];
    assert_eq!(comic_runs(&(0..10).collect::<Vec<_>>(), &lines), vec![0..10]);
    assert_eq!(comic_runs(&[0,2,3], &lines[..3]), vec![0..1,1..3]);
    for bad in ["合并", "甲\n\n乙", "甲\n乙\n丙"] {
        assert!(parse_comic_page(bad, &lines[..2]).is_none());
    }
    assert_eq!(parse_comic_page("甲\r\n乙", &lines[..2]).unwrap(), ["甲","乙"]);
}

pub async fn translate_fast_provider_batch(
    client: &reqwest::Client,
    config: &TranslateProviderConfig,
    texts: &[String],
    source_lang: &str,
    target_lang: &str,
) -> Vec<Result<String, String>> {
    match config.provider {
        TranslateProvider::Baidu => {
            let mut results = Vec::with_capacity(texts.len());
            for group in texts.chunks(2) {
                let first = translate_baidu(client, config, &group[0], source_lang, target_lang);
                if let Some(second) = group.get(1) {
                    let (a, b) = tokio::join!(first, translate_baidu(client, config, second, source_lang, target_lang));
                    results.extend([a, b]);
                } else {
                    results.push(first.await);
                }
            }
            results
        }
        TranslateProvider::Volcengine => {
            match translate_volcengine_batch(client, config, texts, source_lang, target_lang).await
            {
                Ok(translations) => translations.into_iter().map(Ok).collect(),
                Err(error) => texts.iter().map(|_| Err(error.clone())).collect(),
            }
        }
        TranslateProvider::Unconfigured => texts
            .iter()
            .map(|_| Err(NO_PROVIDER.to_string()))
            .collect(),
    }
}

pub fn explain_translate_error(error: &str) -> String {
    let lower = error.to_lowercase();
    let hint = if lower.contains("signaturedoesnotmatch")
        || lower.contains("invalid sign")
        || lower.contains("sign")
    {
        Some("签名校验失败,请检查密钥是否填对,以及是否复制了多余空格")
    } else if lower.contains("unsynchronized") {
        Some("账号状态未同步,请确认服务已开通并等待控制台同步完成")
    } else if lower.contains("account status abnormal") {
        Some("账号状态异常,请检查实名、欠费、冻结或子账号权限")
    } else if lower.contains("unauthorized")
        || lower.contains("forbidden")
        || lower.contains("\"-403\"")
        || lower.contains("permission")
    {
        Some("服务拒绝访问,请检查账号权限、服务开通状态和计费状态")
    } else if lower.contains("timeout") || lower.contains("timed out") {
        Some("请求超时,请检查网络或稍后重试")
    } else if lower.contains("language")
        || lower.contains("unsupported")
        || lower.contains("语种")
        || lower.contains("lang")
    {
        Some("当前语言方向可能不被该翻译服务支持")
    } else {
        None
    };

    match hint {
        Some(hint) => format!("{hint}: {}", trim_detail(error)),
        None => trim_detail(error),
    }
}

async fn translate_baidu(
    client: &reqwest::Client,
    config: &TranslateProviderConfig,
    text: &str,
    source_lang: &str,
    target_lang: &str,
) -> Result<String, String> {
    let app_id = config.baidu_app_id.trim();
    let secret = config.baidu_secret.trim();
    if app_id.is_empty() || secret.is_empty() {
        return Err("请先配置百度翻译 App ID 和密钥".to_string());
    }

    let salt = Utc::now().timestamp_millis().to_string();
    let sign = md5_hex(&format!("{app_id}{text}{salt}{secret}"));
    let from = baidu_lang(source_lang, true);
    let to = baidu_lang(target_lang, false);
    let params = [
        ("q", text.to_string()),
        ("from", from),
        ("to", to),
        ("appid", app_id.to_string()),
        ("salt", salt),
        ("sign", sign),
    ];

    let response = client
        .post(BAIDU_ENDPOINT)
        .timeout(Duration::from_secs(8))
        .form(&params)
        .send()
        .await
        .map_err(|err| format!("百度翻译请求失败: {err}"))?;
    let status = response.status();
    let raw = response
        .text()
        .await
        .map_err(|err| format!("读取百度翻译响应失败: {err}"))?;
    if !status.is_success() {
        return Err(format!(
            "百度翻译 HTTP {}: {}",
            status.as_u16(),
            trim_detail(&raw)
        ));
    }

    let payload: BaiduResponse = serde_json::from_str(&raw)
        .map_err(|err| format!("百度翻译响应不是合法 JSON: {err}; {}", trim_detail(&raw)))?;
    if let Some(items) = payload.trans_result {
        let result = items
            .into_iter()
            .map(|item| item.dst)
            .collect::<Vec<_>>()
            .join("\n")
            .trim()
            .to_string();
        if !result.is_empty() {
            return Ok(result);
        }
    }

    Err(format!(
        "百度翻译失败: {} {}",
        payload.error_code.unwrap_or_else(|| "unknown".to_string()),
        payload.error_msg.unwrap_or_else(|| trim_detail(&raw))
    ))
}

async fn translate_volcengine(
    client: &reqwest::Client,
    config: &TranslateProviderConfig,
    text: &str,
    source_lang: &str,
    target_lang: &str,
) -> Result<String, String> {
    translate_volcengine_batch(
        client,
        config,
        &[text.to_string()],
        source_lang,
        target_lang,
    )
    .await?
    .into_iter()
    .next()
    .ok_or_else(|| "火山翻译没有返回译文".to_string())
}

async fn translate_volcengine_batch(
    client: &reqwest::Client,
    config: &TranslateProviderConfig,
    texts: &[String],
    source_lang: &str,
    target_lang: &str,
) -> Result<Vec<String>, String> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let access_key = config.volcengine_access_key.trim();
    let secret_key = config.volcengine_secret_key.trim();
    if access_key.is_empty() || secret_key.is_empty() {
        return Err("请先配置火山翻译 Access Key 和 Secret Key".to_string());
    }

    let region = config.volcengine_region.trim();
    let region = if region.is_empty() {
        "cn-north-1"
    } else {
        region
    };
    let source = volcengine_lang(source_lang, true);
    let target = volcengine_lang(target_lang, false);
    let body = if source == "auto" {
        json!({
            "TargetLanguage": target,
            "TextList": texts,
        })
    } else {
        json!({
            "SourceLanguage": source,
            "TargetLanguage": target,
            "TextList": texts,
        })
    };
    let body_text =
        serde_json::to_string(&body).map_err(|err| format!("序列化火山翻译请求失败: {err}"))?;
    let body_hash = sha256_hex(body_text.as_bytes());
    let x_date = Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
    let date = &x_date[..8];
    let service = "translate";
    let signed_headers = "content-type;host;x-content-sha256;x-date";
    let canonical_query = format!("Action=TranslateText&Version={VOLCENGINE_VERSION}");
    let canonical_headers = format!(
        "content-type:application/json\nhost:{VOLCENGINE_HOST}\nx-content-sha256:{body_hash}\nx-date:{x_date}\n"
    );
    let canonical_request =
        format!("POST\n/\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{body_hash}");
    let hashed_request = sha256_hex(canonical_request.as_bytes());
    let credential_scope = format!("{date}/{region}/{service}/request");
    let string_to_sign = format!("HMAC-SHA256\n{x_date}\n{credential_scope}\n{hashed_request}");
    let signing_key = volcengine_signing_key(secret_key.as_bytes(), date, region, service);
    let signature = bytes_to_hex(&hmac_sha256(&signing_key, string_to_sign.as_bytes()));
    let authorization = format!(
        "HMAC-SHA256 Credential={access_key}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}"
    );
    let url = format!("https://{VOLCENGINE_HOST}/?{canonical_query}");

    let response = client
        .post(url)
        .timeout(Duration::from_secs(8))
        .header("Authorization", authorization)
        .header("Content-Type", "application/json")
        .header("Host", VOLCENGINE_HOST)
        .header("X-Content-Sha256", body_hash)
        .header("X-Date", x_date)
        .body(body_text)
        .send()
        .await
        .map_err(|err| format!("火山翻译请求失败: {err}"))?;
    let status = response.status();
    let raw = response
        .text()
        .await
        .map_err(|err| format!("读取火山翻译响应失败: {err}"))?;
    if !status.is_success() {
        return Err(format!(
            "火山翻译 HTTP {}: {}",
            status.as_u16(),
            trim_detail(&raw)
        ));
    }

    let payload: Value = serde_json::from_str(&raw)
        .map_err(|err| format!("火山翻译响应不是合法 JSON: {err}; {}", trim_detail(&raw)))?;
    if let Some(error) = payload
        .get("ResponseMetadata")
        .and_then(|value| value.get("Error"))
        .filter(|value| !value.is_null())
    {
        return Err(format!("火山翻译失败: {error}"));
    }
    let translations = payload
        .get("TranslationList")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| {
                    item.get("Translation")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .collect::<Option<Vec<_>>>()
        })
        .flatten()
        .unwrap_or_default();
    if translations.len() != texts.len() || translations.iter().any(|text| text.trim().is_empty()) {
        return Err(format!("火山翻译没有返回译文: {}", trim_detail(&raw)));
    }
    Ok(translations)
}

#[derive(Deserialize)]
struct BaiduResponse {
    #[serde(rename = "trans_result")]
    trans_result: Option<Vec<BaiduTranslation>>,
    #[serde(rename = "error_code")]
    error_code: Option<String>,
    #[serde(rename = "error_msg")]
    error_msg: Option<String>,
}

#[derive(Deserialize)]
struct BaiduTranslation {
    dst: String,
}

fn sanitize_config(mut config: TranslateProviderConfig) -> TranslateProviderConfig {
    config.baidu_app_id = config.baidu_app_id.trim().to_string();
    config.baidu_secret = config.baidu_secret.trim().to_string();
    config.volcengine_access_key = config.volcengine_access_key.trim().to_string();
    config.volcengine_secret_key = config.volcengine_secret_key.trim().to_string();
    if config.volcengine_region.trim().is_empty() {
        config.volcengine_region = "cn-north-1".to_string();
    } else {
        config.volcengine_region = config.volcengine_region.trim().to_string();
    }
    config
}

pub fn settings_revision(app: &AppHandle) -> Option<std::time::SystemTime> {
    fs::metadata(config_path(app).ok()?).ok()?.modified().ok()
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|err| format!("获取应用数据目录失败: {err}"))?
        .join(CONFIG_FILE))
}

fn baidu_lang(value: &str, allow_auto: bool) -> String {
    let key = normalize_lang_key(value);
    match key.as_str() {
        "auto" if allow_auto => "auto",
        "zh" | "zh-cn" | "zh-hans" | "chinese" | "简体中文" | "中文" => "zh",
        "zh-tw" | "zh-hant" | "繁体中文" | "繁體中文" => "cht",
        "en" | "en-us" | "english" | "英文" => "en",
        "ja" | "ja-jp" | "jp" | "日本語" | "日语" => "jp",
        "ko" | "ko-kr" | "kor" | "한국어" | "韩语" => "kor",
        "fr" | "français" | "french" | "法语" => "fra",
        "de" | "deutsch" | "german" | "德语" => "de",
        "es" | "spanish" | "西班牙语" => "spa",
        "ru" | "russian" | "俄语" => "ru",
        "it" | "italian" | "意大利语" => "it",
        "pt" | "portuguese" | "葡萄牙语" => "pt",
        "vi" | "vietnamese" | "越南语" => "vie",
        other if other == "auto" => "zh",
        other => other,
    }
    .to_string()
}

fn volcengine_lang(value: &str, allow_auto: bool) -> String {
    let key = normalize_lang_key(value);
    match key.as_str() {
        "auto" if allow_auto => "auto",
        "zh" | "zh-cn" | "zh-hans" | "chinese" | "简体中文" | "中文" => "zh",
        "zh-tw" | "zh-hant" | "繁体中文" | "繁體中文" => "zh-Hant",
        "en" | "en-us" | "english" | "英文" => "en",
        "ja" | "ja-jp" | "jp" | "日本語" | "日语" => "ja",
        "ko" | "ko-kr" | "kor" | "한국어" | "韩语" => "ko",
        "fr" | "français" | "french" | "法语" => "fr",
        "de" | "deutsch" | "german" | "德语" => "de",
        "es" | "spanish" | "西班牙语" => "es",
        "ru" | "russian" | "俄语" => "ru",
        "it" | "italian" | "意大利语" => "it",
        "pt" | "portuguese" | "葡萄牙语" => "pt",
        "vi" | "vietnamese" | "越南语" => "vi",
        other if other == "auto" => "zh",
        other => other,
    }
    .to_string()
}

fn normalize_lang_key(value: &str) -> String {
    value.trim().to_lowercase()
}

fn trim_detail(value: &str) -> String {
    value.chars().take(500).collect()
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    bytes_to_hex(&hasher.finalize())
}

fn volcengine_signing_key(secret: &[u8], date: &str, region: &str, service: &str) -> [u8; 32] {
    let k_date = hmac_sha256(secret, date.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, service.as_bytes());
    hmac_sha256(&k_service, b"request")
}

fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut normalized_key = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let mut hasher = Sha256::new();
        hasher.update(key);
        normalized_key[..32].copy_from_slice(&hasher.finalize());
    } else {
        normalized_key[..key.len()].copy_from_slice(key);
    }

    let mut outer = [0x5cu8; BLOCK_SIZE];
    let mut inner = [0x36u8; BLOCK_SIZE];
    for index in 0..BLOCK_SIZE {
        outer[index] ^= normalized_key[index];
        inner[index] ^= normalized_key[index];
    }

    let mut inner_hasher = Sha256::new();
    inner_hasher.update(inner);
    inner_hasher.update(message);
    let inner_hash = inner_hasher.finalize();

    let mut outer_hasher = Sha256::new();
    outer_hasher.update(outer);
    outer_hasher.update(inner_hash);
    let result = outer_hasher.finalize();
    let mut bytes = [0u8; 32];
    bytes.copy_from_slice(&result);
    bytes
}

fn md5_hex(input: &str) -> String {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613,
        0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193,
        0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d,
        0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
        0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122,
        0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
        0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244,
        0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb,
        0xeb86d391,
    ];

    let mut message = input.as_bytes().to_vec();
    let bit_len = (message.len() as u64) * 8;
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_le_bytes());

    let mut a0 = 0x67452301u32;
    let mut b0 = 0xefcdab89u32;
    let mut c0 = 0x98badcfeu32;
    let mut d0 = 0x10325476u32;

    for chunk in message.chunks(64) {
        let mut m = [0u32; 16];
        for (index, item) in m.iter_mut().enumerate() {
            let start = index * 4;
            *item = u32::from_le_bytes([
                chunk[start],
                chunk[start + 1],
                chunk[start + 2],
                chunk[start + 3],
            ]);
        }

        let mut a = a0;
        let mut b = b0;
        let mut c = c0;
        let mut d = d0;

        for index in 0..64 {
            let (f, g) = if index < 16 {
                ((b & c) | ((!b) & d), index)
            } else if index < 32 {
                ((d & b) | ((!d) & c), (5 * index + 1) % 16)
            } else if index < 48 {
                (b ^ c ^ d, (3 * index + 5) % 16)
            } else {
                (c ^ (b | (!d)), (7 * index) % 16)
            };
            let next = a
                .wrapping_add(f)
                .wrapping_add(K[index])
                .wrapping_add(m[g])
                .rotate_left(S[index]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(next);
        }

        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }

    let mut output = Vec::with_capacity(16);
    output.extend_from_slice(&a0.to_le_bytes());
    output.extend_from_slice(&b0.to_le_bytes());
    output.extend_from_slice(&c0.to_le_bytes());
    output.extend_from_slice(&d0.to_le_bytes());
    bytes_to_hex(&output)
}

fn bytes_to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    output
}

#[cfg(test)]
mod tests {
    use super::{english_parts, md5_hex, replace_parts};

    #[test]
    fn retries_only_the_english_part_of_an_echoed_selection() {
        let text = "非常的fantastic";
        let parts = english_parts(text, text, "auto", "简体中文");
        assert_eq!(&text[parts[0].clone()], "fantastic");
        assert_eq!(replace_parts(text, &parts, &["棒".into()]), "非常的棒");
    }

    #[test]
    fn keeps_phrases_and_original_separators() {
        let text = "这句“well done”很cool！\n再说一次cool。";
        let echoed = "这句“well done”很 cool！\n再说一次 cool。";
        let parts = english_parts(text, echoed, "auto", "zh");
        let phrases: Vec<_> = parts.iter().map(|r| &text[r.clone()]).collect();
        assert_eq!(phrases, ["well done", "cool", "cool"]);
        let translations = ["干得好".into(), "酷".into(), "酷".into()];
        assert_eq!(
            replace_parts(text, &parts, &translations),
            "这句“干得好”很酷！\n再说一次酷。"
        );
    }

    #[test]
    fn preserves_identical_words_inside_links() {
        let text = "看https://example.com/?cool，感觉 cool!";
        let parts = english_parts(text, text, "auto", "中文");
        assert_eq!(parts.len(), 1);
        assert_eq!(
            replace_parts(text, &parts, &["酷".into()]),
            "看https://example.com/?cool，感觉 酷!"
        );
    }

    #[test]
    fn skips_translated_text_other_languages_and_technical_tokens() {
        let text = "非常的fantastic";
        assert!(english_parts(text, "非常棒", "auto", "中文").is_empty());
        assert!(english_parts(text, text, "auto", "英语").is_empty());
        assert!(english_parts(text, text, "zh", "zh").is_empty());
        for input in [
            "只有中文",
            "fantastic",
            "请用API和TabKeep",
            "网址https://example.com/path",
            "邮件a@example.com",
            "变量foo_bar和test123",
            "请用`print`",
            "これはcoolな日本語です",
        ] {
            assert!(
                english_parts(input, input, "auto", "zh").is_empty(),
                "{input}"
            );
        }
    }

    #[test]
    fn md5_matches_known_values() {
        assert_eq!(md5_hex(""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5_hex("hello"), "5d41402abc4b2a76b9719d911017c592");
    }
}

#[test]
fn legacy_model_translation_requires_explicit_provider() {
    let mut data = json!(TranslateProviderConfig::default());
    data["provider"] = json!("openai_compatible");
    data["baiduAppId"] = json!("saved");
    data["baiduSecret"] = json!("saved");
    let config: TranslateProviderConfig = serde_json::from_value(data).unwrap();
    assert_eq!(config.provider, TranslateProvider::Unconfigured);
    assert_eq!(validate_config(&config).unwrap_err(), NO_PROVIDER);
    assert_eq!(config.baidu_app_id, "saved");
    assert_eq!(json!(config)["provider"], "unconfigured");
}
