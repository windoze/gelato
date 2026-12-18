// Deliberately link neither Node nor libuv. The host must provide both ABIs.
#include <node_api.h>
#include <uv.h>
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#define OK(call) assert((call) == napi_ok)

typedef struct {
  napi_env env;
  napi_deferred deferred;
  uv_timer_t timer;
} Alarm;

static void release_alarm(uv_handle_t *timer);
static void tick(uv_timer_t *timer) {
  Alarm *alarm = timer->data;
  napi_handle_scope scope;
  napi_value value;
  OK(napi_open_handle_scope(alarm->env, &scope));
  OK(napi_create_string_utf8(alarm->env, uv_version_string(), NAPI_AUTO_LENGTH, &value));
  OK(napi_resolve_deferred(alarm->env, alarm->deferred, value));
  OK(napi_close_handle_scope(alarm->env, scope));
  uv_close((uv_handle_t *)timer, release_alarm);
}
static void release_alarm(uv_handle_t *timer) {
  free(timer->data);
}
static napi_value later(napi_env env, napi_callback_info info) {
  Alarm *alarm = calloc(1, sizeof(Alarm));
  alarm->env = env;
  napi_value promise;
  uv_loop_t *loop;
  OK(napi_get_uv_event_loop(env, &loop));
  OK(napi_create_promise(env, &alarm->deferred, &promise));
  assert(uv_timer_init(loop, &alarm->timer) == 0);
  alarm->timer.data = alarm;
  assert(uv_timer_start(&alarm->timer, tick, 2, 0) == 0);
  return promise;
}

typedef struct {
  napi_threadsafe_function fn;
  uv_thread_t thread;
} Sender;
static void produce(void *data) {
  Sender *sender = data;
  for (int i = 0; i < 6; i++)
    OK(napi_call_threadsafe_function(sender->fn, NULL, napi_tsfn_blocking));
  OK(napi_release_threadsafe_function(sender->fn, napi_tsfn_release));
}
static void join(napi_env env, void *data, void *hint) {
  Sender *sender = data;
  assert(uv_thread_join(&sender->thread) == 0);
  free(sender);
}
static napi_value start(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value cb, name;
  OK(napi_get_cb_info(env, info, &argc, &cb, NULL, NULL));
  OK(napi_create_string_utf8(env, "sender", NAPI_AUTO_LENGTH, &name));
  Sender *sender = calloc(1, sizeof(Sender));
  OK(napi_create_threadsafe_function(env, cb, NULL, name, 1, 1, sender, join,
                                     NULL, NULL, &sender->fn));
  assert(uv_thread_create(&sender->thread, produce, sender) == 0);
  return NULL;
}

static void record(void *data) {
  FILE *out = fopen("cleanup.log", "a");
  assert(out);
  fputs(data, out);
  fclose(out);
}
static void closed(uv_handle_t *handle) {
  record("async\n");
  OK(napi_remove_async_cleanup_hook(handle->data));
  free(handle);
}
static void cleanup(napi_async_cleanup_hook_handle hook, void *data) {
  uv_timer_t *timer = calloc(1, sizeof(uv_timer_t));
  assert(uv_timer_init(data, timer) == 0);
  timer->data = hook;
  uv_close((uv_handle_t *)timer, closed);
}
static void dispose(napi_env env, void *data, void *hint) {
  free(data);
  record("external\n");
}

NAPI_MODULE_INIT() {
  uint32_t version;
  OK(napi_get_version(env, &version));
  assert(version == 10);
  uv_loop_t *loop;
  OK(napi_get_uv_event_loop(env, &loop));
  OK(napi_add_env_cleanup_hook(env, record, "sync\n"));
  OK(napi_add_async_cleanup_hook(env, cleanup, loop, NULL));
  napi_value bytes;
  unsigned char *ptr = malloc(1);
  *ptr = 42;
  OK(napi_create_external_buffer(env, 1, ptr, dispose, NULL, &bytes));
  OK(napi_set_named_property(env, exports, "bytes", bytes));
  napi_property_descriptor props[] = {
    {"later", NULL, later, NULL, NULL, NULL, napi_default, NULL},
    {"start", NULL, start, NULL, NULL, NULL, napi_default, NULL},
  };
  OK(napi_define_properties(env, exports, 2, props));
  return exports;
}
