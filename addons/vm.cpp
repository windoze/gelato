#include "host.h"

// Node 的 Script 在创建时检查语法，在执行时才绑定到调用者选择的上下文。
// 用 V8 自己的对象图持有脚本和上下文，避免额外的跨 isolate 生命周期管理。
namespace gelato {
using namespace v8;

void memoryUsage(const FunctionCallbackInfo<Value>& args) {
  Isolate* isolate = args.GetIsolate();
  auto context = isolate->GetCurrentContext();
  auto result = Object::New(isolate);
  HeapStatistics heap;
  isolate->GetHeapStatistics(&heap);
  size_t rss = 0;
  uv_resident_set_memory(&rss);
  for (auto [key, size] : {std::pair{"rss", rss}, std::pair{"heapTotal", heap.total_heap_size()},
                           std::pair{"heapUsed", heap.used_heap_size()},
                           std::pair{"external", heap.external_memory()}}) {
    if (result->CreateDataProperty(context, String::NewFromUtf8(isolate, key).ToLocalChecked(),
                                   Number::New(isolate, static_cast<double>(size))).IsNothing()) return;
  }
  args.GetReturnValue().Set(result);
}

void createContext(const FunctionCallbackInfo<Value>& args) {
  auto* isolate = args.GetIsolate();
  auto context = Context::New(isolate);
  context->SetSecurityToken(isolate->GetCurrentContext()->GetSecurityToken());
  args.GetReturnValue().Set(context->Global());
}

static void run(const FunctionCallbackInfo<Value>& args) {
  auto* isolate = args.GetIsolate();
  auto context = isolate->GetCurrentContext();
  if (args[0]->IsObject() && !args[0].As<Object>()->GetCreationContext(isolate).ToLocal(&context)) return;
  Context::Scope scope(context);
  auto compiled = args.Data().As<Object>()->GetInternalField(0).As<UnboundScript>();
  Local<Value> value;
  if (compiled->BindToCurrentContext()->Run(context).ToLocal(&value))
    args.GetReturnValue().Set(value);
}

void compileScript(const FunctionCallbackInfo<Value>& args) {
  auto* isolate = args.GetIsolate();
  auto context = isolate->GetCurrentContext();
  if (!args[0]->IsString() || !args[1]->IsString() || !args[2]->IsInt32() || !args[3]->IsInt32()) {
    isolate->ThrowException(Exception::TypeError(String::NewFromUtf8Literal(isolate, "Invalid script options")));
    return;
  }
  ScriptOrigin origin(args[1], args[2].As<Int32>()->Value(), args[3].As<Int32>()->Value());
  ScriptCompiler::Source src(args[0].As<String>(), origin);
  Local<UnboundScript> compiled;
  if (!ScriptCompiler::CompileUnboundScript(isolate, &src).ToLocal(&compiled)) return;
  auto shape = ObjectTemplate::New(isolate);
  shape->SetInternalFieldCount(1);
  Local<Object> owner;
  if (!shape->NewInstance(context).ToLocal(&owner)) return;
  owner->SetInternalField(0, compiled);
  Local<Function> fn;
  if (Function::New(context, run, owner, 1, ConstructorBehavior::kThrow).ToLocal(&fn))
    args.GetReturnValue().Set(fn);
}
} // namespace gelato
