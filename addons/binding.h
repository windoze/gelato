#pragma once
#define NAPI_EXPERIMENTAL
#define NAPI_EXTERN __attribute__((visibility("default"), used))
#include "vendor/node_api.h"
#include "vendor/js_native_api_v8.h"
