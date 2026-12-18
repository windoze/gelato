#include "host.h"

// File URL conversion and package resolution belong to the Gelato loader.
// Keep its initializer in the context's object graph, scoped to this isolate.
namespace gelato {
using namespace v8;

static Local<Private> metaInitializer(Isolate *isolate) {
  return Private::ForApi(isolate, String::NewFromUtf8Literal(isolate, "gelato.importMeta"));
}

static void initializeMeta(Local<Context> context, Local<Module> module,
                           Local<Object> meta) {
  auto *isolate = Isolate::GetCurrent();
  auto url = module->GetResourceName();
  if (meta->CreateDataProperty(context, String::NewFromUtf8Literal(isolate, "url"), url)
          .IsNothing()) return;
  Local<Value> callback;
  if (!context->Global()->GetPrivate(context, metaInitializer(isolate)).ToLocal(&callback)
      || !callback->IsFunction()) return;
  Local<Value> argv[] = {meta, url};
  Local<Value> result;
  if (!callback.As<Function>()->Call(context, Undefined(isolate), 2, argv).ToLocal(&result)) return;
}

void setImportMeta(const FunctionCallbackInfo<Value>& args) {
  auto *isolate = args.GetIsolate();
  auto context = isolate->GetCurrentContext();
  if (context->Global()->SetPrivate(context, metaInitializer(isolate), args[0]).IsNothing()) return;
  isolate->SetHostInitializeImportMetaObjectCallback(initializeMeta);
}
} // namespace gelato
