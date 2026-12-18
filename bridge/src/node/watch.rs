//! File notifications enter the same isolate mailbox as sockets and file I/O.
use super::{jobs::Task, *};
use notify::{Config, EventKind, RecommendedWatcher, RecursiveMode, Watcher, event::ModifyKind};

pub(crate) fn event_type(kind: EventKind) -> Option<&'static str> {
    match kind {
        EventKind::Access(_) => None,
        EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_)) => {
            Some("rename")
        }
        _ => Some("change"),
    }
}

pub(super) fn start(task: Task, args: Value) -> Result<()> {
    let path = fs::canonicalize(args["path"].as_str().context("Expected watched path")?)?;
    // Watch the parent of a file so editor save-by-rename doesn't invalidate the watch.
    let file = !path.is_dir();
    let root = if file {
        path.parent().context("Missing parent")?.to_owned()
    } else {
        path.clone()
    };
    let mode = if !file && args["recursive"] == true {
        RecursiveMode::Recursive
    } else {
        RecursiveMode::NonRecursive
    };
    let base = root.clone();
    let sink = task.clone();
    let mut watcher = RecommendedWatcher::new(
        move |event: notify::Result<notify::Event>| {
            let event = match event {
                Ok(event) => event,
                Err(e) => {
                    sink.error(&e.into());
                    return;
                }
            };
            let Some(kind) = event_type(event.kind) else {
                return;
            };
            for changed in &event.paths {
                if file && *changed != path {
                    continue;
                }
                let Ok(relative) = changed.strip_prefix(&base) else {
                    continue;
                };
                if mode == RecursiveMode::NonRecursive && relative.components().count() > 1 {
                    continue;
                }
                let name = if relative.as_os_str().is_empty() {
                    base.file_name().unwrap_or_default()
                } else {
                    relative.as_os_str()
                };
                sink.send("fs", json!([kind, name.to_string_lossy()]));
            }
        },
        Config::default().with_follow_symlinks(false),
    )?;
    watcher.watch(&root, mode)?;
    let mut control = task.channel();
    task.spawn(async move {
        control.recv().await;
        drop(watcher);
        Ok(())
    });
    Ok(())
}
