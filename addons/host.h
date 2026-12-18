#pragma once

#include "binding.h"
#include <uv.h>
#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <deque>
#include <list>
#include <mutex>
#include <unordered_map>
#include <string>
#include <thread>

namespace gelato {
void setImportMeta(const v8::FunctionCallbackInfo<v8::Value>&);
void memoryUsage(const v8::FunctionCallbackInfo<v8::Value>&);
void compileScript(const v8::FunctionCallbackInfo<v8::Value>&);
void createContext(const v8::FunctionCallbackInfo<v8::Value>&);
struct Env;
struct Hook {
  napi_cleanup_hook callback;
  void *data;
};
struct Host {
  // Only the isolate thread enters V8. Workers wake this loop via uv_async_t.
  uv_loop_t loop{};
  uv_async_t keep{};
  std::list<Env*> environments;
  std::vector<Hook> hooks;
  std::unordered_set<napi_threadsafe_function> functions;
  std::mutex cleanup_mutex;
  size_t async_cleanup = 0;
  size_t pending_work = 0;
  bool stopping = false;
  bool init();
  void pump();
  void close();
};

struct Env final : napi_env__ {
  Host *host;
  std::string filename;
  Env(v8::Local<v8::Context> ctx, int32_t version, Host *h, std::string file)
    : napi_env__(ctx, version), host(h), filename(std::move(file)) {}
  bool can_call_into_js() const override { return !host->stopping; }
  void CallFinalizer(napi_finalize cb, void *data, void *hint) override {
    v8::HandleScope handles(isolate);
    CallIntoModule([&](napi_env e) { cb(e, data, hint); });
  }
  void drain() {
    while (!pending_finalizers.empty()) {
      auto *f = *pending_finalizers.begin();
      pending_finalizers.erase(f);
      f->Finalize();
    }
  }
};
inline Env *envOf(node_api_basic_env e) {
  return static_cast<Env *>(const_cast<napi_env>(e));
}
inline Host *hostOf(node_api_basic_env e) { return envOf(e)->host; }
void abortFunctions(Host *);
} // namespace gelato
