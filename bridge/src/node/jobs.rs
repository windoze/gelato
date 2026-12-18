// Tokio 只收到拥有所有权的字节和参数。每个 JS 线程有独立的收件箱，
// 原生任务不能持有 Scoop、V8 或其他 isolate 的指针。
use super::*;
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::{
    Arc, Mutex, Weak,
    atomic::{AtomicU64, Ordering},
};
use tokio::{runtime::Runtime, sync::mpsc};

pub(super) static POOL: LazyLock<Runtime> = LazyLock::new(|| {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(32)
        .thread_name("gelato-io")
        .enable_all()
        .build()
        .expect("I/O runtime")
});
static NEXT: AtomicU64 = AtomicU64::new(10);
pub(super) fn next() -> u64 {
    NEXT.fetch_add(1, Ordering::Relaxed)
}
pub(super) type Inbox = Arc<Mailbox>;
pub(super) type Receiver = mpsc::UnboundedReceiver<Value>;
#[derive(Default)]
pub(super) struct Mailbox {
    events: Mutex<VecDeque<Value>>,
    channels: Mutex<HashMap<u64, mpsc::UnboundedSender<Value>>>,
    pub files: Mutex<HashMap<u64, Arc<Mutex<fs::File>>>>,
}
thread_local! {pub(super) static LOCAL: Inbox=Inbox::default();}

#[derive(Clone)]
pub(super) struct Task {
    pub id: u64,
    pub owner: Weak<Mailbox>,
}
impl Task {
    pub fn new(inbox: &Inbox) -> Self {
        Self {
            id: next(),
            owner: Arc::downgrade(inbox),
        }
    }
    pub fn send(&self, kind: &str, payload: Value) {
        if let Some(inbox) = self.owner.upgrade() {
            inbox
                .events
                .lock()
                .unwrap()
                .push_back(json!([self.id, kind, payload]));
        }
    }
    pub fn error(&self, e: &anyhow::Error) {
        self.send("error", error_info(e))
    }
    pub fn channel(&self) -> Receiver {
        let (tx, rx) = mpsc::unbounded_channel();
        if let Some(inbox) = self.owner.upgrade() {
            inbox.channels.lock().unwrap().insert(self.id, tx);
        }
        rx
    }
    pub fn spawn(&self, job: impl Future<Output = Result<()>> + Send + 'static) {
        let task = self.clone();
        POOL.spawn(async move {
            if let Err(e) = job.await {
                task.error(&e);
            }
            if let Some(mail) = task.owner.upgrade() {
                mail.channels.lock().unwrap().remove(&task.id);
            }
            task.send("close", Value::Null);
        });
    }
}
pub(super) fn poll() -> Value {
    LOCAL.with(|inbox| {
        let mut q = inbox.events.lock().unwrap();
        let n = q.len().min(64);
        Value::Array(q.drain(..n).collect())
    })
}
pub(super) fn control(a: &Value) -> Result<Value> {
    let id = a[0].as_u64().context("Invalid handle")?;
    Ok(LOCAL.with(|inbox| {
        json!(
            inbox
                .channels
                .lock()
                .unwrap()
                .get(&id)
                .is_some_and(|s| s.send(a[1].clone()).is_ok())
        )
    }))
}

fn file_task(task: &Task, op: &str, args: &Value) -> Result<Value> {
    use std::io::{Seek, SeekFrom};
    let mail = task.owner.upgrade().context("Runtime closed")?;
    if op == "open" {
        let mut options = fs::OpenOptions::new();
        let flag = args[1].as_str().unwrap_or("r");
        ensure!(
            matches!(
                flag,
                "r" | "r+" | "w" | "w+" | "a" | "a+" | "wx" | "wx+" | "ax" | "ax+"
            ),
            "Unsupported open flags"
        );
        options
            .read(flag.starts_with('r') || flag.contains('+'))
            .write(flag != "r")
            .create(!flag.starts_with('r'))
            .truncate(flag.starts_with('w'))
            .append(flag.starts_with('a'))
            .create_new(flag.contains('x'));
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(args[2].as_u64().unwrap_or(0o666) as u32);
        }
        let file = options.open(args[0].as_str().context("Expected path")?)?;
        let id = next();
        mail.files
            .lock()
            .unwrap()
            .insert(id, Arc::new(Mutex::new(file)));
        return Ok(json!(id));
    }
    if op.starts_with("fd") {
        let id = args[0].as_u64().context("Invalid file")?;
        if op == "fdClose" {
            mail.files.lock().unwrap().remove(&id);
            return Ok(Value::Null);
        }
        let handle = mail
            .files
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .context("Closed file")?;
        let mut f = handle.lock().unwrap();
        let mut prior = None;
        if let Some(n) = args[2].as_u64() {
            prior = Some(f.stream_position()?);
            f.seek(SeekFrom::Start(n))?;
        }
        let result = (|| -> Result<Value> {
            match op {
                "fdRead" => {
                    let mut buf = vec![0; args[1].as_u64().unwrap_or(65536).min(16 << 20) as usize];
                    let n = f.read(&mut buf)?;
                    return Ok(json!(B64.encode(&buf[..n])));
                }
                "fdReadFile" => {
                    let mut buf = vec![];
                    f.read_to_end(&mut buf)?;
                    return Ok(json!(B64.encode(buf)));
                }
                "fdWrite" => {
                    let bytes = B64.decode(args[1].as_str().context("Missing bytes")?)?;
                    f.write_all(&bytes)?;
                    return Ok(json!(bytes.len()));
                }
                "fdStat" => return Ok(stat(f.metadata()?)),
                "fdTruncate" => f.set_len(args[1].as_u64().unwrap_or(0))?,
                "fdSync" => f.sync_all()?,
                _ => bail!("Unknown file operation"),
            }
            Ok(Value::Null)
        })();
        if let Some(pos) = prior {
            f.seek(SeekFrom::Start(pos))?;
        }
        return result;
    }
    ensure!(
        matches!(
            op,
            "lookup"
                | "gzip"
                | "gunzip"
                | "inflate"
                | "deflate"
                | "readFile"
                | "writeFile"
                | "mkdir"
                | "mkdtemp"
                | "readdir"
                | "realpath"
                | "readlink"
                | "link"
                | "symlink"
                | "chmod"
                | "access"
                | "stat"
                | "lstat"
                | "rename"
                | "copyFile"
                | "unlink"
                | "rmdir"
                | "rm"
                | "truncate"
                | "readStdin"
                | "stdout"
                | "stderr"
        ),
        "Invalid file operation"
    );
    dispatch(op, args)
}
pub(super) fn submit(a: &Value) -> Result<Value> {
    let task = LOCAL.with(Task::new);
    let id = task.id;
    let args = a[1].clone();
    let mut info = Value::Null;
    match a[0].as_str().context("Invalid job")? {
        "watch" => super::watch::start(task, args)?,
        "listen" => info = super::network::listen(task, args)?,
        "connect" => super::network::connect(task, args),
        "spawn" => info = super::child::start(task, args)?,
        op => {
            let op = op.to_owned();
            POOL.spawn_blocking(move || match file_task(&task, &op, &args) {
                Ok(value) => task.send("result", value),
                Err(e) => task.error(&e),
            });
        }
    }
    Ok(json!([id, info]))
}
impl Mailbox {
    pub(super) fn remove(&self, id: u64) {
        self.channels.lock().unwrap().remove(&id);
    }
}
pub(super) fn sync_file(op: &str, a: &Value) -> Result<Value> {
    LOCAL.with(|mail| file_task(&Task::new(mail), op, a))
}
