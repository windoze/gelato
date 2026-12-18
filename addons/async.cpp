#include "host.h"

using gelato::hostOf;

struct napi_async_context__ {
  v8::Global<v8::Data> saved;
  explicit napi_async_context__(napi_env e) :
    saved(e->isolate, e->isolate->GetContinuationPreservedEmbedderDataV2()) {}
};

struct napi_callback_scope__ {
  napi_env env;
  napi_async_context__ prev;
  napi_callback_scope__(napi_env e, napi_async_context ctx) : env(e), prev(e) {
    ++env->open_callback_scopes;
    if (ctx) env->isolate->SetContinuationPreservedEmbedderDataV2(ctx->saved.Get(env->isolate));
  }
  ~napi_callback_scope__() {
    env->isolate->SetContinuationPreservedEmbedderDataV2(prev.saved.Get(env->isolate));
    --env->open_callback_scopes;
  }
};

napi_status napi_async_init(napi_env env, napi_value, napi_value name, napi_async_context *out) {
  CHECK_ENV(env);
  CHECK_ARG(env, name);
  CHECK_ARG(env, out);
  *out = new napi_async_context__(env);
  return napi_clear_last_error(env);
}
napi_status napi_async_destroy(napi_env env, napi_async_context ctx) {
  CHECK_ENV(env);
  CHECK_ARG(env, ctx);
  delete ctx;
  return napi_clear_last_error(env);
}
napi_status napi_open_callback_scope(napi_env env, napi_value, napi_async_context ctx,
                                     napi_callback_scope *out) {
  CHECK_ENV(env);
  CHECK_ARG(env, out);
  *out = new napi_callback_scope__(env, ctx);
  return napi_clear_last_error(env);
}
napi_status napi_close_callback_scope(napi_env env, napi_callback_scope scope) {
  CHECK_ENV(env);
  if (!scope || scope->env != env || !env->open_callback_scopes)
    return napi_set_last_error(env, napi_callback_scope_mismatch);
  delete scope;
  return napi_clear_last_error(env);
}
napi_status napi_make_callback(napi_env env, napi_async_context ctx, napi_value recv,
                               napi_value fn, size_t argc, const napi_value *args,
                               napi_value *out) {
  CHECK_ENV(env);
  napi_callback_scope__ scope(env, ctx);
  return napi_call_function(env, recv, fn, argc, args, out);
}

struct napi_async_work__ {
  uv_work_t request{};
  napi_env env;
  napi_async_execute_callback execute;
  napi_async_complete_callback complete;
  void *data;
  napi_async_context__ context;
  bool queued = false;
};

napi_status napi_create_async_work(napi_env env, napi_value, napi_value name,
                                   napi_async_execute_callback execute,
                                   napi_async_complete_callback complete, void *data,
                                   napi_async_work *out) {
  CHECK_ENV(env);
  CHECK_ARG(env, name);
  CHECK_ARG(env, execute);
  CHECK_ARG(env, out);
  *out = new napi_async_work__{{}, env, execute, complete, data, napi_async_context__(env)};
  (*out)->request.data = *out;
  return napi_clear_last_error(env);
}
napi_status napi_delete_async_work(napi_env env, napi_async_work work) {
  CHECK_ENV(env);
  if (!work || work->env != env || work->queued) return napi_set_last_error(env, napi_invalid_arg);
  delete work;
  return napi_clear_last_error(env);
}
napi_status napi_queue_async_work(node_api_basic_env env, napi_async_work work) {
  CHECK_ENV(env);
  if (!work || work->env != env || work->queued) return napi_invalid_arg;
  auto *host = hostOf(env);
  if (host->stopping) return napi_closing;
  auto status = uv_queue_work(&host->loop, &work->request, [](uv_work_t *req) {
    auto *w = static_cast<napi_async_work>(req->data);
    w->execute(w->env, w->data);
  }, [](uv_work_t *req, int status) {
    auto *w = static_cast<napi_async_work>(req->data);
    auto *e = w->env;
    --hostOf(e)->pending_work;
    w->queued = false;
    // The completion callback can delete its work object.
    v8::HandleScope scope(e->isolate);
    napi_callback_scope__ cb(e, &w->context);
    if (w->complete) e->CallIntoModule([&](napi_env env) {
      w->complete(env, status == UV_ECANCELED ? napi_cancelled : napi_ok, w->data);
    });
  });
  if (status) return napi_set_last_error(env, napi_generic_failure, status);
  ++host->pending_work;
  work->queued = true;
  return napi_clear_last_error(env);
}
napi_status napi_cancel_async_work(node_api_basic_env env, napi_async_work work) {
  CHECK_ENV(env);
  if (!work || work->env != env || !work->queued) return napi_invalid_arg;
  int rc = uv_cancel(reinterpret_cast<uv_req_t*>(&work->request));
  return rc ? napi_set_last_error(env, napi_generic_failure, rc) : napi_clear_last_error(env);
}

struct napi_threadsafe_function__ {
  uv_async_t async{};
  napi_env env;
  v8::Global<v8::Function> callback;
  napi_async_context__ context;
  napi_threadsafe_function_call_js call;
  void *data;
  napi_finalize finalize;
  void *hint;
  const size_t limit;
  size_t users;
  const std::thread::id owner = std::this_thread::get_id();
  std::deque<void*> queue;
  std::mutex mutex;
  std::condition_variable space;
  bool aborted = false;
  bool closing = false;
  bool closed = false;

  // The event loop can close an aborted TSFN before its producers have
  // observed napi_closing. Retain just the queue state until the last
  // producer releases its reference. All V8 handles die on the owner.
  void releaseIfDone(std::unique_lock<std::mutex> &lock) {
    if (closed && !users) {
      lock.unlock();
      delete this;
    }
  }
  uv_handle_t *handle() { return reinterpret_cast<uv_handle_t*>(&async); }

  // Producers never touch a V8 handle. Only the owner runs dispatch, including
  // finalization and the null-env cleanup of messages left on abort.
  void dispatch() {
    v8::HandleScope handles(env->isolate);
    napi_callback_scope__ scope(env, &context);
    std::unique_lock lock(mutex);
    for (unsigned n = 0; !aborted && !queue.empty() && n < 512; ++n) {
      auto *item = queue.front();
      queue.pop_front();
      space.notify_one();
      lock.unlock();
      {
        v8::HandleScope each(env->isolate);
        napi_value fn = callback.IsEmpty() ? nullptr :
            v8impl::JsValueFromV8LocalValue(callback.Get(env->isolate));
        env->CallIntoModule([&](napi_env e) {
          if (call) call(e, fn, data, item);
          else {
            napi_value recv;
            napi_get_undefined(e, &recv);
            napi_call_function(e, recv, fn, 0, nullptr, nullptr);
          }
        });
      }
      lock.lock();
    }
    if (aborted || (!users && queue.empty())) {
      closing = true;
      space.notify_all();
      uv_close(handle(), [](uv_handle_t *h) {
        auto *f = static_cast<napi_threadsafe_function>(h->data);
        hostOf(f->env)->functions.erase(f);
        if (f->finalize) f->env->CallFinalizer(f->finalize, f->hint, f->data);
        if (f->call) for (auto *item : f->queue) f->call(nullptr, nullptr, f->data, item);
        f->callback.Reset();
        f->context.saved.Reset();
        std::unique_lock lock(f->mutex);
        f->queue.clear();
        f->closed = true;
        f->releaseIfDone(lock);
      });
    } else if (!queue.empty()) {
      uv_async_send(&async);
    }
  }
};

napi_status napi_create_threadsafe_function(napi_env env, napi_value fn, napi_value,
    napi_value name, size_t limit, size_t threads, void *hint, napi_finalize finalize,
    void *data, napi_threadsafe_function_call_js call, napi_threadsafe_function *out) {
  CHECK_ENV(env);
  CHECK_ARG(env, name);
  CHECK_ARG(env, out);
  if (!threads || (!fn && !call)) return napi_set_last_error(env, napi_invalid_arg);
  if (hostOf(env)->stopping) return napi_closing;
  if (fn && !v8impl::V8LocalValueFromJsValue(fn)->IsFunction())
    return napi_set_last_error(env, napi_function_expected);
  auto f = new napi_threadsafe_function__{{}, env, {}, napi_async_context__(env),
                                           call, data, finalize, hint, limit, threads};
  if (fn) f->callback.Reset(env->isolate, v8impl::V8LocalValueFromJsValue(fn).As<v8::Function>());
  int rc = uv_async_init(&hostOf(env)->loop, &f->async, [](uv_async_t *a) {
    static_cast<napi_threadsafe_function>(a->data)->dispatch();
  });
  if (rc) { delete f; return napi_set_last_error(env, napi_generic_failure, rc); }
  f->async.data = f;
  hostOf(env)->functions.insert(f);
  *out = f;
  return napi_clear_last_error(env);
}
napi_status napi_call_threadsafe_function(napi_threadsafe_function f, void *data,
                                          napi_threadsafe_function_call_mode mode) {
  if (!f) return napi_invalid_arg;
  std::unique_lock lock(f->mutex);
  while (!f->aborted && f->users && f->limit && f->queue.size() >= f->limit) {
    if (mode == napi_tsfn_nonblocking) return napi_queue_full;
    if (std::this_thread::get_id() == f->owner) return napi_would_deadlock;
    f->space.wait(lock);
  }
  if (f->aborted || !f->users) {
    if (f->users) --f->users;
    f->releaseIfDone(lock);
    return napi_closing;
  }
  f->queue.push_back(data);
  uv_async_send(&f->async);
  return napi_ok;
}
napi_status napi_acquire_threadsafe_function(napi_threadsafe_function f) {
  if (!f) return napi_invalid_arg;
  std::lock_guard lock(f->mutex);
  if (f->aborted || !f->users) return napi_closing;
  ++f->users;
  return napi_ok;
}
napi_status napi_release_threadsafe_function(napi_threadsafe_function f,
                                             napi_threadsafe_function_release_mode mode) {
  if (!f) return napi_invalid_arg;
  std::unique_lock lock(f->mutex);
  if (!f->users) return napi_invalid_arg;
  --f->users;
  if (mode == napi_tsfn_abort) f->aborted = true;
  if (!f->users || f->aborted) {
    f->space.notify_all();
    if (!f->closing) uv_async_send(&f->async);
  }
  f->releaseIfDone(lock);
  return napi_ok;
}
napi_status napi_get_threadsafe_function_context(napi_threadsafe_function f, void **out) {
  if (!f || !out) return napi_invalid_arg;
  *out = f->data;
  return napi_ok;
}
napi_status napi_ref_threadsafe_function(node_api_basic_env env, napi_threadsafe_function f) {
  if (!f || f->env != env) return napi_invalid_arg;
  uv_ref(f->handle());
  return napi_ok;
}
napi_status napi_unref_threadsafe_function(node_api_basic_env env, napi_threadsafe_function f) {
  if (!f || f->env != env) return napi_invalid_arg;
  uv_unref(f->handle());
  return napi_ok;
}
void gelato::abortFunctions(Host *h) {
  for (auto *f : h->functions) {
    std::lock_guard lock(f->mutex);
    f->aborted = true;
    f->space.notify_all();
    if (!f->closing) uv_async_send(&f->async);
  }
}
