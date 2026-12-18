use super::*;

// HTTP/1 upgrade needs the exact offset of the first non-HTTP byte. Do not
// decode a socket chunk as a string: it may already contain binary frames.
pub(super) fn parse(encoded: &str, response: bool) -> Result<Value> {
    let bytes = B64.decode(encoded)?;
    let mut storage = [httparse::EMPTY_HEADER; 128];
    let (status, mut result, headers) = if response {
        let mut res = httparse::Response::new(&mut storage);
        let status = res.parse(&bytes)?;
        (
            status,
            json!({"version":res.version,"code":res.code,"reason":res.reason}),
            res.headers,
        )
    } else {
        let mut req = httparse::Request::new(&mut storage);
        let status = req.parse(&bytes)?;
        (
            status,
            json!({"version":req.version,"method":req.method,"path":req.path}),
            req.headers,
        )
    };
    let httparse::Status::Complete(n) = status else {
        return Ok(Value::Null);
    };
    result["offset"] = json!(n);
    result["headers"] = json!(
        headers
            .iter()
            .map(|h| (
                h.name,
                h.value.iter().map(|b| char::from(*b)).collect::<String>()
            ))
            .collect::<Vec<_>>()
    );
    Ok(result)
}
