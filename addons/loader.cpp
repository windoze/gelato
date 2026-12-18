#include "host.h"
#ifndef _WIN32
#include <dlfcn.h>
#endif

namespace {
using namespace gelato;
using namespace v8;

// Gelato has a dedicated runtime thread for each worker. Its event driver ends
// and tears down all associated environments before disposing that isolate.
thread_local Host *current = nullptr;
thread_local napi_addon_register_func legacy = nullptr;

void fail(Isolate *isolate, const std::string &message) {
  auto ctx = isolate->GetCurrentContext();
  auto error = Exception::Error(String::NewFromUtf8(isolate, message.c_str()).ToLocalChecked()).As<Object>();
  error->Set(ctx, String::NewFromUtf8Literal(isolate, "code"),
             String::NewFromUtf8Literal(isolate, "ERR_DLOPEN_FAILED")).Check();
  isolate->ThrowException(error);
}

#ifndef _WIN32
struct Module {
  napi_addon_register_func start;
  int32_t version;
};
// dlclose can invalidate outstanding deleters, thread-local destructors and
// instructions in foreign threads. Pin each image for the process lifetime.
// JS exports and napi_env are independent per isolate.
std::mutex modulesLock;
std::unordered_map<std::string, Module> modules;
bool open(const std::string &file, Module &out, std::string &error) {
  std::lock_guard guard(modulesLock);
  if (auto it = modules.find(file); it != modules.end()) {
    out = it->second;
    return true;
  }
  legacy = nullptr;
  auto *image = dlopen(file.c_str(), RTLD_NOW | RTLD_LOCAL);
  if (!image) {
    error = dlerror();
    return false;
  }
  out.start = reinterpret_cast<napi_addon_register_func>(dlsym(image, "napi_register_module_v1"));
  if (!out.start) out.start = legacy;
  if (!out.start) {
    error = "Missing Node-API entry point napi_register_module_v1";
    dlclose(image);
    return false;
  }
  auto version = reinterpret_cast<node_api_addon_get_api_version_func>(
      dlsym(image, "node_api_module_get_api_version_v1"));
  out.version = version ? version() : NODE_API_DEFAULT_MODULE_API_VERSION;
  if (out.version > NODE_API_SUPPORTED_VERSION_MAX || out.version < 1) {
    error = "Unsupported Node-API version " + std::to_string(out.version);
    dlclose(image);
    return false;
  }
  modules.emplace(file, out);
  return true;
}
#endif

void load(const FunctionCallbackInfo<Value> &args) {
  auto *i = args.GetIsolate();
#ifdef _WIN32
  fail(i, "Node-API loading is not available on Windows");
#else
  if (!args[0]->IsString() || !args[1]->IsObject())
    return fail(i, "Expected an absolute addon path and module exports");
  String::Utf8Value path(i, args[0]);
  std::string file(*path, path.length());
  if (file.empty() || file.front() != '/' || file.find('\0') != std::string::npos)
    return fail(i, "Invalid addon path");
  Module mod{};
  std::string error;
  if (!open(file, mod, error)) return fail(i, file + ": " + error);
  if (!current) {
    auto h = std::make_unique<Host>();
    if (!h->init()) return fail(i, "Cannot initialize addon loop");
    current = h.release();
  }
  if (current->stopping) return fail(i, "Addon environment is closing");
  auto *env = new Env(i->GetCurrentContext(), mod.version, current, file);
  current->environments.push_back(env);
  env->CallIntoModule([&](napi_env e) {
    auto result = mod.start(e, v8impl::JsValueFromV8LocalValue(args[1]));
    args.GetReturnValue().Set(result ? v8impl::V8LocalValueFromJsValue(result) : args[1]);
  });
#endif
}

void pump(const FunctionCallbackInfo<Value>&) {
  if (current) current->pump();
}
} // namespace

void napi_module_register(napi_module *m) {
  if (m && m->nm_version == NAPI_MODULE_VERSION) legacy = m->nm_register_func;
}

extern "C" int gelato_addons_install() {
  auto *i = v8::Isolate::TryGetCurrent();
  if (!i || !i->InContext()) return 0;
  v8::HandleScope handles(i);
  auto ctx = i->GetCurrentContext();
  for (auto [name, fn] : {std::pair{"__gelatoNativeLoad", &load},
                          std::pair{"__gelatoSetImportMeta", &setImportMeta},
                          std::pair{"__gelatoMemoryUsage", &memoryUsage},
                          std::pair{"__gelatoCompileScript", &compileScript},
                          std::pair{"__gelatoCreateContext", &createContext},
                          std::pair{"__gelatoNativePump", &pump}}) {
    auto key = v8::String::NewFromUtf8(i, name).ToLocalChecked();
    ctx->Global()->Set(ctx, key, v8::Function::New(ctx, fn).ToLocalChecked()).Check();
  }
  return 1;
}

extern "C" int gelato_addons_active() { return current != nullptr; }

extern "C" int gelato_addons_pending() { return current && uv_loop_alive(&current->loop); }

extern "C" void gelato_addons_close() {
  if (!current) return;
  auto *i = current->environments.front()->isolate;
  v8::Isolate::Scope enter(i);
  v8::HandleScope handles(i);
  v8::Context::Scope context(current->environments.front()->context());
  current->close();
  delete std::exchange(current, nullptr);
}

namespace gelato {
bool Host::init() {
  if (uv_loop_init(&loop)) return false;
  if (uv_async_init(&loop, &keep, [](uv_async_t *) {})) {
    uv_loop_close(&loop);
    return false;
  }
  uv_unref(reinterpret_cast<uv_handle_t*>(&keep));
  return true;
}

void Host::pump() {
  // Also service unreferenced callbacks while another part of Gelato is live.
  uv_ref(reinterpret_cast<uv_handle_t*>(&keep));
  uv_run(&loop, UV_RUN_NOWAIT);
  uv_unref(reinterpret_cast<uv_handle_t*>(&keep));
  for (auto *env : environments) env->drain();
}

void Host::close() {
  stopping = true;
  while (pending_work) uv_run(&loop, UV_RUN_ONCE);
  while (!hooks.empty()) {
    auto hook = hooks.back();
    hooks.pop_back();
    hook.callback(hook.data);
  }
  // Addon finalizers (including fsevents) still own their TSFNs.
  for (auto *env : environments) {
    env->drain();
    v8impl::RefTracker::FinalizeAll(&env->finalizing_reflist);
  }
  abortFunctions(this);
  uv_ref(reinterpret_cast<uv_handle_t*>(&keep));
  for (;;) {
    {
      std::lock_guard lock(cleanup_mutex);
      if (!async_cleanup && functions.empty()) break;
    }
    uv_run(&loop, UV_RUN_ONCE);
  }
  for (auto *env : environments) {
    env->drain();
    env->Unref();
  }
  uv_close(reinterpret_cast<uv_handle_t*>(&keep), nullptr);
  uv_run(&loop, UV_RUN_NOWAIT);
  if (uv_loop_close(&loop)) v8impl::OnFatalError("teardown", "addon left active libuv handles");
}
} // namespace gelato
