use super::*;
use flate2::{
    Compression,
    write::{GzDecoder, GzEncoder},
};
use std::{cell::RefCell, collections::HashMap};

enum Codec {
    Encode(GzEncoder<Vec<u8>>),
    Decode(GzDecoder<Vec<u8>>),
}
thread_local! {
    static STREAMS: RefCell<HashMap<u64,Codec>>=RefCell::default();
}
pub(super) fn open(mode: &str, level: i64) -> Result<Value> {
    ensure!((-1..=9).contains(&level), "Invalid compression level");
    let compression = if level < 0 {
        Compression::default()
    } else {
        Compression::new(level as u32)
    };
    let stream = match mode {
        "gzip" => Codec::Encode(GzEncoder::new(vec![], compression)),
        "gunzip" => Codec::Decode(GzDecoder::new(vec![])),
        _ => bail!("Invalid compression mode"),
    };
    let id = jobs::next();
    STREAMS.with_borrow_mut(|map| map.insert(id, stream));
    Ok(json!(id))
}
pub(super) fn update(a: &Value) -> Result<Value> {
    let id = a[0].as_u64().context("Missing compression handle")?;
    let op = a[1].as_str().context("Missing compression command")?;
    STREAMS.with_borrow_mut(|map| {
        if op == "close" {
            map.remove(&id);
            return Ok(Value::Null);
        }
        let stream = map.get_mut(&id).context("Closed compression stream")?;
        let data = B64.decode(a[2].as_str().unwrap_or_default())?;
        // 每次只取走新产生的字节，压缩状态和 CRC 在整个流中保留。
        macro_rules! consume {
            ($codec:expr) => {{
                match op {
                    "write" => $codec.write_all(&data)?,
                    "flush" => $codec.flush()?,
                    "finish" => $codec.try_finish()?,
                    _ => bail!("Invalid compression operation"),
                }
                let out = $codec.get_mut();
                let result = B64.encode(&*out);
                out.clear();
                result
            }};
        }
        let bytes = match stream {
            Codec::Encode(c) => consume!(c),
            Codec::Decode(c) => consume!(c),
        };
        if op == "finish" {
            map.remove(&id);
        }
        Ok(json!(bytes))
    })
}
