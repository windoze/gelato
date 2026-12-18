// Gelato adapter for Node's embedder-independent V8 implementation.
#pragma once

#include <v8.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <optional>
#include <unordered_set>
#include <utility>
#include <vector>

#define NODE_API_DEFAULT_MODULE_API_VERSION 8
#define NODE_API_SUPPORTED_VERSION_MAX 10
#define NAPI_ARRAYSIZE(x) (sizeof(x) / sizeof(*(x)))
#define CHECK(x) do { if (!(x)) v8impl::OnFatalError(__func__, #x); } while (false)
#define CHECK_EQ(a, b) CHECK((a) == (b))
#define CHECK_LE(a, b) CHECK((a) <= (b))
#define NAPI_FIXED_ONE_BYTE_STRING(i, text) v8::String::NewFromUtf8Literal((i), text)
#define NAPI_PRIVATE_KEY(c, name) v8::Private::ForApi(v8::Isolate::GetCurrent(), NAPI_FIXED_ONE_BYTE_STRING(v8::Isolate::GetCurrent(), "gelato.napi." #name))

namespace node {
template<class F> struct OnScopeLeave {
  F callback;
  ~OnScopeLeave() { callback(); }
};
template<class F> OnScopeLeave(F) -> OnScopeLeave<F>;
}
namespace v8impl {
template<class T> using Persistent = v8::Global<T>;
struct PersistentToLocal {
  template<class T> static v8::Local<T> Strong(const Persistent<T>& value) {
    return value.Get(v8::Isolate::GetCurrent());
  }
};
[[noreturn]] inline void OnFatalError(const char* where, const char* message) {
  std::fprintf(stderr, "gelato: fatal Node-API error in %s: %s\n",
               where ? where : "addon", message);
  std::abort();
}
}
