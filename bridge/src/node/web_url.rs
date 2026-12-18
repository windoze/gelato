use super::*;
use url::{Url, form_urlencoded, quirks as q};

pub(super) fn parse(args: &Value) -> Result<Value> {
    let base = args[1].as_str().map(Url::parse).transpose()?;
    let mut u = Url::options()
        .base_url(base.as_ref())
        .parse(args[0].as_str().context("Expected URL")?)?;
    let v = args[3].as_str().unwrap_or_default();
    // URL 属性的非法更新应忽略，href 则由构造路径重新解析并抛出错误。
    match args[2].as_str() {
        Some("protocol") => {
            let _ = q::set_protocol(&mut u, v);
        }
        Some("host") => {
            let _ = q::set_host(&mut u, v);
        }
        Some("hostname") => {
            let _ = q::set_hostname(&mut u, v);
        }
        Some("port") => {
            let _ = q::set_port(&mut u, v);
        }
        Some("username") => {
            let _ = q::set_username(&mut u, v);
        }
        Some("password") => {
            let _ = q::set_password(&mut u, v);
        }
        Some("pathname") => q::set_pathname(&mut u, v),
        Some("search") => q::set_search(&mut u, v),
        Some("hash") => q::set_hash(&mut u, v),
        _ => {}
    }
    Ok(json!({
        "href":u.as_str(), "origin":q::origin(&u), "protocol":q::protocol(&u),
        "username":q::username(&u), "password":q::password(&u), "host":q::host(&u),
        "hostname":q::hostname(&u), "port":q::port(&u), "pathname":q::pathname(&u),
        "search":q::search(&u), "hash":q::hash(&u)
    }))
}

pub(super) fn params(query: &str) -> Value {
    json!(form_urlencoded::parse(query.as_bytes()).collect::<Vec<_>>())
}
