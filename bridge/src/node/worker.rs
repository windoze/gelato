// Only serialized values cross thread boundaries. The receiver may be created
// after postMessage, so queue the initial messages until the child attaches.
use super::{
    jobs::{LOCAL, Task},
    *,
};
use std::{cell::Cell, collections::HashMap, sync::Mutex};

struct Worker {
    owner: Task,
    child: Option<Task>,
    pending: Vec<Value>,
    options: Value,
}
static WORKERS: LazyLock<Mutex<HashMap<u64, Worker>>> = LazyLock::new(Default::default);
thread_local! {static CURRENT:Cell<u64>=const {Cell::new(0)};}

pub(super) fn options() -> Value {
    let id = CURRENT.get();
    if id == 0 {
        return Value::Null;
    }
    WORKERS
        .lock()
        .unwrap()
        .get(&id)
        .map(|w| w.options.clone())
        .unwrap_or_default()
}

pub(super) fn dispatch(op: &str, a: &Value) -> Result<Value> {
    let mut table = WORKERS.lock().unwrap();
    if op == "workerNew" {
        let owner = LOCAL.with(Task::new);
        let id = owner.id;
        let mut options = a[0].clone();
        options["threadId"] = json!(id);
        table.insert(
            id,
            Worker {
                owner,
                child: None,
                pending: vec![],
                options,
            },
        );
        return Ok(json!(id));
    }
    let id = if matches!(op, "workerSend" | "workerEnter" | "workerCancel") {
        a[0].as_u64().context("Invalid worker")?
    } else {
        CURRENT.get()
    };
    if op == "workerExit" || op == "workerError" || op == "workerCancel" {
        if let Some(worker) = table.remove(&id) {
            if op == "workerError" {
                worker.owner.send("workerError", a[0].clone())
            }
            worker.owner.send(
                "exit",
                if op == "workerExit" {
                    a[0].clone()
                } else {
                    json!(1)
                },
            );
        }
        return Ok(Value::Null);
    }
    let Some(worker) = table.get_mut(&id) else {
        return Ok(Value::Null);
    };
    match op {
        "workerEnter" => {
            CURRENT.set(id);
            let target = LOCAL.with(|mail| Task {
                id,
                owner: std::sync::Arc::downgrade(mail),
            });
            for data in worker.pending.drain(..) {
                target.send("message", data)
            }
            worker.child = Some(target);
            worker.owner.send("online", Value::Null);
        }
        "workerSend" => {
            if let Some(child) = &worker.child {
                child.send("message", a[1].clone())
            } else {
                worker.pending.push(a[1].clone())
            }
        }
        "workerStdout" => worker.owner.send("stdout", a[0].clone()),
        "workerStderr" => worker.owner.send("stderr", a[0].clone()),
        "workerReply" => worker.owner.send("message", a[0].clone()),
        _ => bail!("Unknown worker operation"),
    }
    Ok(Value::Null)
}
