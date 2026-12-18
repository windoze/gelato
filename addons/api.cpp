#include "host.h"

using gelato::hostOf;
using v8impl::JsValueFromV8LocalValue;
using v8impl::V8LocalValueFromJsValue;

napi_status node_api_create_buffer_from_arraybuffer(napi_env env, napi_value ab,
    size_t offset, size_t len, napi_value *out) {
  NAPI_PREAMBLE(env);
  CHECK_ARG(env, ab);
  CHECK_ARG(env, out);
  auto value = V8LocalValueFromJsValue(ab);
  if (!value->IsArrayBuffer()) return napi_set_last_error(env, napi_arraybuffer_expected);
  auto buffer = value.As<v8::ArrayBuffer>();
  if (offset > buffer->ByteLength() || len > buffer->ByteLength() - offset)
    return napi_set_last_error(env, napi_invalid_arg);
  auto view = v8::Uint8Array::New(buffer, offset, len);
  auto ctx = env->context();
  v8::Local<v8::Value> ctor, proto;
  if (!ctx->Global()->Get(ctx, v8::String::NewFromUtf8Literal(env->isolate, "Buffer")).ToLocal(&ctor) ||
      !ctor->IsFunction() ||
      !ctor.As<v8::Function>()->Get(ctx, v8::String::NewFromUtf8Literal(env->isolate, "prototype")).ToLocal(&proto) ||
      !view->SetPrototypeV2(ctx, proto).FromMaybe(false))
    return napi_set_last_error(env, napi_generic_failure);
  *out = JsValueFromV8LocalValue(view);
  return napi_ok;
}
napi_status napi_create_buffer(napi_env env, size_t length, void **data, napi_value *result) {
  CHECK_ENV(env);
  CHECK_ARG(env, result);
  napi_value ab;
  STATUS_CALL(napi_create_arraybuffer(env, length, data, &ab));
  return node_api_create_buffer_from_arraybuffer(env, ab, 0, length, result);
}
napi_status napi_create_buffer_copy(napi_env env, size_t length, const void *data,
                                    void **dest, napi_value *result) {
  if (length && !data) return napi_invalid_arg;
  void *ptr;
  STATUS_CALL(napi_create_buffer(env, length, &ptr, result));
  if (length) std::memcpy(ptr, data, length);
  if (dest) *dest = ptr;
  return napi_ok;
}
napi_status napi_create_external_buffer(napi_env env, size_t length, void *data,
    node_api_basic_finalize cb, void *hint, napi_value *out) {
  CHECK_ENV(env);
  CHECK_ARG(env, out);
  if (length && !data) return napi_set_last_error(env, napi_invalid_arg);
  // Attach cleanup to the backing ArrayBuffer, not to a temporary Buffer view.
  // Views may outlive that view and the callback must run on the isolate thread.
  auto store = v8::ArrayBuffer::NewBackingStore(data, length, v8::BackingStore::EmptyDeleter, nullptr);
  auto ab = JsValueFromV8LocalValue(v8::ArrayBuffer::New(env->isolate, std::move(store)));
  STATUS_CALL(node_api_create_buffer_from_arraybuffer(env, ab, 0, length, out));
  if (cb) return napi_add_finalizer(env, ab, data, cb, hint, nullptr);
  return napi_ok;
}
napi_status napi_is_buffer(napi_env env, napi_value value, bool *out) {
  CHECK_ENV(env);
  CHECK_ARG(env, value);
  CHECK_ARG(env, out);
  *out = V8LocalValueFromJsValue(value)->IsArrayBufferView();
  return napi_clear_last_error(env);
}
napi_status napi_get_buffer_info(napi_env env, napi_value value, void **data, size_t *length) {
  CHECK_ENV(env);
  CHECK_ARG(env, value);
  auto v = V8LocalValueFromJsValue(value);
  if (!v->IsArrayBufferView()) return napi_set_last_error(env, napi_invalid_arg);
  auto view = v.As<v8::ArrayBufferView>();
  if (data) {
    auto *base = static_cast<uint8_t *>(view->Buffer()->Data());
    *data = base ? base + view->ByteOffset() : nullptr;
  }
  if (length) *length = view->ByteLength();
  return napi_clear_last_error(env);
}

napi_status napi_get_node_version(node_api_basic_env env, const napi_node_version **out) {
  CHECK_ENV(env);
  CHECK_ARG(env, out);
  static const napi_node_version version{22, 14, 0, "gelato"};
  *out = &version;
  return napi_clear_last_error(env);
}
napi_status node_api_get_module_file_name(node_api_basic_env env, const char **out) {
  CHECK_ENV(env);
  CHECK_ARG(env, out);
  *out = gelato::envOf(env)->filename.c_str();
  return napi_clear_last_error(env);
}
napi_status napi_get_uv_event_loop(node_api_basic_env env, uv_loop_s **out) {
  CHECK_ENV(env);
  CHECK_ARG(env, out);
  *out = &hostOf(env)->loop;
  return napi_clear_last_error(env);
}
napi_status napi_fatal_exception(napi_env env, napi_value error) {
  CHECK_ENV(env);
  CHECK_ARG(env, error);
  env->isolate->ThrowException(V8LocalValueFromJsValue(error));
  return napi_ok;
}
void napi_fatal_error(const char *where, size_t where_size, const char *msg, size_t msg_size) {
  auto str = [](const char *p, size_t size) {
    return !p ? std::string() : size == NAPI_AUTO_LENGTH ? std::string(p) : std::string(p, size);
  };
  v8impl::OnFatalError(str(where, where_size).c_str(), str(msg, msg_size).c_str());
}

napi_status napi_add_env_cleanup_hook(node_api_basic_env env, napi_cleanup_hook fn, void *data) {
  CHECK_ENV(env);
  CHECK_ARG(env, fn);
  hostOf(env)->hooks.push_back({fn, data});
  return napi_ok;
}
napi_status napi_remove_env_cleanup_hook(node_api_basic_env env, napi_cleanup_hook fn, void *data) {
  CHECK_ENV(env);
  auto &hooks = hostOf(env)->hooks;
  auto it = std::find_if(hooks.begin(), hooks.end(), [=](auto h) {
    return h.callback == fn && h.data == data;
  });
  if (it == hooks.end()) return napi_invalid_arg;
  hooks.erase(it);
  return napi_ok;
}
struct napi_async_cleanup_hook_handle__ {
  node_api_basic_env env;
  napi_async_cleanup_hook callback;
  void *data;
  bool called = false;
  static void start(void *p) {
    auto *h = static_cast<napi_async_cleanup_hook_handle>(p);
    h->called = true;
    {
      auto *host = hostOf(h->env);
      std::lock_guard lock(host->cleanup_mutex);
      ++host->async_cleanup;
    }
    h->callback(h, h->data);
  }
};
napi_status napi_add_async_cleanup_hook(node_api_basic_env env, napi_async_cleanup_hook fn,
    void *data, napi_async_cleanup_hook_handle *out) {
  CHECK_ENV(env);
  CHECK_ARG(env, fn);
  auto *h = new napi_async_cleanup_hook_handle__{env, fn, data};
  if (out) *out = h;
  return napi_add_env_cleanup_hook(env, h->start, h);
}
napi_status napi_remove_async_cleanup_hook(napi_async_cleanup_hook_handle h) {
  if (!h) return napi_invalid_arg;
  if (h->called) {
    auto *host = hostOf(h->env);
    std::lock_guard lock(host->cleanup_mutex);
    --host->async_cleanup;
    uv_async_send(&host->keep);
  } else {
    STATUS_CALL(napi_remove_env_cleanup_hook(h->env, h->start, h));
  }
  delete h;
  return napi_ok;
}
