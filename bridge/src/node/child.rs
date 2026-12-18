use super::{
    jobs::{POOL, Task},
    *,
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

async fn forward(task: Task, kind: &str, mut reader: Option<impl AsyncRead + Unpin>) -> Result<()> {
    if let Some(r) = reader.as_mut() {
        let mut buf = vec![0; 32768];
        loop {
            let n = r.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            task.send(kind, json!(B64.encode(&buf[..n])));
        }
    }
    task.send(kind, Value::Null);
    Ok(())
}

pub(super) fn start(task: Task, a: Value) -> Result<Value> {
    let mut cmd = tokio::process::Command::new(a["command"].as_str().context("Missing command")?);
    cmd.args(serde_json::from_value::<Vec<String>>(a["args"].clone())?);
    if let Some(cwd) = a["cwd"].as_str() {
        cmd.current_dir(cwd);
    }
    if let Some(env) = a["env"].as_object() {
        cmd.env_clear();
        for (k, v) in env {
            if let Some(val) = v.as_str() {
                cmd.env(k, val);
            }
        }
    }
    let stdio = |n: usize| match a["stdio"][n].as_str().or_else(|| a["stdio"].as_str()) {
        Some("inherit") => Stdio::inherit(),
        Some("ignore") => Stdio::null(),
        _ => Stdio::piped(),
    };
    cmd.stdin(stdio(0))
        .stdout(stdio(1))
        .stderr(stdio(2))
        .kill_on_drop(true);
    let _guard = POOL.enter();
    #[cfg(unix)]
    let sockets = a["ipc"]
        .as_str()
        .map(|mode| super::ipc::prepare(&mut cmd, mode))
        .transpose()?;
    let mut child = cmd.spawn()?;
    #[cfg(unix)]
    let ipc = sockets
        .map(|(parent, _)| super::ipc::connect(parent))
        .transpose()?;
    #[cfg(not(unix))]
    let ipc = None::<u64>;
    let id = child.id().context("Missing child PID")?;
    let mut rx = task.channel();
    let mut input = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    task.clone().spawn(async move {
        let out = forward(task.clone(), "stdout", stdout);
        let err = forward(task.clone(), "stderr", stderr);
        let manage = async {
            loop {
                tokio::select! {
                    status=child.wait()=>{
                        let status=status?;
                        #[cfg(unix)]
                        let signal=std::os::unix::process::ExitStatusExt::signal(&status);
                        #[cfg(not(unix))]
                        let signal=None::<i32>;
                        task.send("exit",json!([status.code(),signal]));
                        break
                    }
                    command=rx.recv()=>{
                        let Some(cmd)=command else {child.kill().await?;break};
                        match cmd[0].as_str(){
                            Some("write")=>{
                                if let Some(stdin)=&mut input {
                                    let data=B64.decode(cmd[1].as_str().context("Missing input")?)?;
                                    stdin.write_all(&data).await?;
                                    task.send("written",Value::Null);
                                }
                            }
                            Some("end")=>{input.take();}
                            Some("kill")=>{
                                #[cfg(unix)] {
                                    let signal=cmd[1].as_i64().unwrap_or(15) as i32;
                                    // 只向尚未 wait 的本任务子进程发送信号。
                                    unsafe {libc::kill(id as i32,signal);}
                                }
                                #[cfg(not(unix))]
                                child.start_kill()?;
                            }
                            _=>()
                        }
                    }
                }
            }
            Ok::<_, anyhow::Error>(())
        };
        tokio::try_join!(out, err, manage)?;
        Ok(())
    });
    Ok(json!([id, ipc]))
}
