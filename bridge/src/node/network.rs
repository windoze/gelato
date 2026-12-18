use super::{
    jobs::{POOL, Receiver, Task},
    *,
};
use std::{net::SocketAddr, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_rustls::{
    TlsAcceptor, TlsConnector,
    rustls::{
        ClientConfig, RootCertStore, ServerConfig,
        pki_types::{CertificateDer, PrivateKeyDer, ServerName, pem::PemObject},
    },
};

// Reuse the ring provider already linked by the package manager. Upstream
// marks it deprecated because it does not offer post-quantum key exchange.
#[allow(deprecated)]
fn crypto_provider() -> tokio_rustls::rustls::crypto::CryptoProvider {
    tokio_rustls::rustls::crypto::ring::default_provider()
}
fn address(addr: SocketAddr) -> Value {
    json!({"address":addr.ip().to_string(),"port":addr.port(),"family":if addr.is_ipv4(){"IPv4"}else{"IPv6"}})
}
fn addresses(s: &TcpStream) -> Result<Value> {
    Ok(json!({"local":address(s.local_addr()?),"remote":address(s.peer_addr()?)}))
}
fn protocols(opts: &Value) -> Vec<Vec<u8>> {
    opts["ALPNProtocols"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(|p| p.as_bytes().to_vec()))
        .collect()
}
fn server(opts: &Value) -> Result<TlsAcceptor> {
    let chain = CertificateDer::pem_slice_iter(
        opts["cert"]
            .as_str()
            .context("Missing certificate")?
            .as_bytes(),
    )
    .collect::<std::result::Result<Vec<_>, _>>()?;
    let key =
        PrivateKeyDer::from_pem_slice(opts["key"].as_str().context("Missing key")?.as_bytes())?;
    let mut cfg = ServerConfig::builder_with_provider(Arc::new(crypto_provider()))
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(chain, key)?;
    cfg.alpn_protocols = protocols(opts);
    Ok(TlsAcceptor::from(Arc::new(cfg)))
}
fn client(opts: &Value) -> Result<TlsConnector> {
    let mut roots = RootCertStore::empty();
    if let Some(ca) = opts["ca"].as_str() {
        for cert in CertificateDer::pem_slice_iter(ca.as_bytes()) {
            roots.add(cert?)?;
        }
    } else {
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned())
    }
    let mut cfg = ClientConfig::builder_with_provider(Arc::new(crypto_provider()))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    cfg.alpn_protocols = protocols(opts);
    Ok(TlsConnector::from(Arc::new(cfg)))
}
fn tls_info(c: &tokio_rustls::rustls::CommonState) -> Value {
    json!({"alpn":c.alpn_protocol().map(String::from_utf8_lossy),"protocol":c.protocol_version().map(|v|format!("{v:?}")),
        "cipher":c.negotiated_cipher_suite().map(|c|format!("{:?}",c.suite())),
        "peer":c.peer_certificates().and_then(|chain|chain.first()).map(|c|B64.encode(c.as_ref()))})
}
pub(super) fn listen(task: Task, args: Value) -> Result<Value> {
    let host = args["host"].as_str().unwrap_or("127.0.0.1");
    let port = u16::try_from(args["port"].as_u64().unwrap_or(0))?;
    let listener = std::net::TcpListener::bind((host, port))?;
    listener.set_nonblocking(true)?;
    let info = address(listener.local_addr()?);
    let tls = if args["tls"] == true {
        Some(server(&args)?)
    } else {
        None
    };
    let mut control = task.channel();
    task.clone().spawn(async move {
        let listener = TcpListener::from_std(listener)?;
        loop {
            tokio::select! {
                _=control.recv()=>break,
                incoming=listener.accept()=>{
                    let (socket,_)=incoming?;
                    socket.set_nodelay(true)?;
                    let options=socket2::SockRef::from(&socket).try_clone()?;
                    let Some(owner)=task.owner.upgrade()else{break};
                    let peer=Task::new(&owner);
                    let commands=peer.channel();
                    let parent=task.clone();
                    let tls=tls.clone();
                    let mut info=addresses(&socket)?;
                    info["id"]=json!(peer.id);
                    if let Some(acceptor)=tls {
                        POOL.spawn(async move{
                            match timeout(Duration::from_secs(10),acceptor.accept(socket)).await {
                                Ok(Ok(stream))=>{
                                    info["tls"]=tls_info(stream.get_ref().1);
                                    parent.send("accept",info);
                                    peer.clone().spawn(transport(peer,commands,stream, options));
                                }
                                _=>{
                                    if let Some(mail)=peer.owner.upgrade(){mail.remove(peer.id);}
                                    parent.send("handshakeError",json!("TLS handshake failed"));
                                }
                            }
                        });
                    }else{
                        parent.send("accept",info);
                        peer.clone().spawn(transport(peer,commands,socket, options));
                    }
                }
            }
        }
        Ok(())
    });
    Ok(info)
}
pub(super) fn connect(task: Task, args: Value) {
    let rx = task.channel();
    task.clone().spawn(async move {
        let host = args["host"].as_str().unwrap_or("localhost");
        let port = u16::try_from(args["port"].as_u64().context("Missing port")?)?;
        let socket = timeout(Duration::from_secs(30), TcpStream::connect((host, port)))
            .await
            .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))??;
        socket.set_nodelay(true)?;
        let options = socket2::SockRef::from(&socket).try_clone()?;
        let mut info = addresses(&socket)?;
        if args["tls"] == true {
            let domain =
                ServerName::try_from(args["servername"].as_str().unwrap_or(host).to_owned())?;
            let stream = timeout(
                Duration::from_secs(10),
                client(&args)?.connect(domain, socket),
            )
            .await??;
            info["tls"] = tls_info(stream.get_ref().1);
            task.send("connect", info);
            transport(task, rx, stream, options).await
        } else {
            task.send("connect", info);
            transport(task, rx, socket, options).await
        }
    });
}
// 读写相互独立，防止双方同时写满 TCP 窗口后死锁。接收端逐块确认。
async fn transport<S: AsyncRead + AsyncWrite + Unpin>(
    task: Task,
    mut rx: Receiver,
    socket: S,
    options: socket2::Socket,
) -> Result<()> {
    let (mut rd, mut wr) = tokio::io::split(socket);
    let (tx, mut writes) = tokio::sync::mpsc::unbounded_channel::<Option<Vec<u8>>>();
    let write = async {
        while let Some(data) = writes.recv().await {
            if let Some(bytes) = data {
                wr.write_all(&bytes).await?;
                wr.flush().await?;
                task.send("written", Value::Null);
            } else {
                wr.shutdown().await?;
                task.send("finish", Value::Null);
                break;
            }
        }
        Ok::<_, anyhow::Error>(())
    };
    tokio::pin!(write);
    let (mut eof, mut closed, mut read) = (false, false, true);
    let mut buf = vec![0; 65536];
    while !eof || !closed {
        tokio::select! {
            result=&mut write,if !closed=>{result?;closed=true;}
            command=rx.recv()=>{
                let Some(cmd)=command else{break};
                match cmd[0].as_str(){
                    Some("write")=>tx.send(Some(B64.decode(cmd[1].as_str().context("Missing bytes")?)?)).map_err(|_|io::Error::from(io::ErrorKind::BrokenPipe))?,
                    Some("end")=>{let _=tx.send(None);}
                    Some("read")=>read=true,
                    Some("noDelay")=>options.set_tcp_nodelay(cmd[1]==true)?,
                    _=>break,
                }
            }
            res=rd.read(&mut buf),if !eof && read=>{
                let n=res?;
                if n==0{eof=true;task.send("eof",Value::Null)}
                else {read=false;task.send("data",json!(B64.encode(&buf[..n])))}
            }
        }
    }
    Ok(())
}
