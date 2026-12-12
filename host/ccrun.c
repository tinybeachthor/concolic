/*
 * ccrun: concolic execution host.
 *
 * Loads a target bundle into QuickJS once (the "zygote"), then serves run
 * requests. Each run forks the zygote (copy-on-write snapshot of the whole
 * JS heap), executes the target in the child with the given input, and
 * reports the outcome. Module loading and harness setup are paid once.
 *
 * stdin  (text lines):
 *   run <id> <timeoutMs> <checkpoints> <input-json>
 *   resume <id> <stateId> <timeoutMs> <checkpoints> <payload-json>
 *   drop <stateId>
 *   ping
 *   exit
 * stdout (JSON lines):
 *   {"event":"ready","pid":N,"setupMs":X}
 *   {"event":"fatal","error":"..."}
 *   {"event":"pong"}
 *   {"event":"checkpoint","state":S,"run":ID,"depth":D}
 *   {"event":"result","id":ID,"ms":X,"exit":{...},"body":{...},"sym":{...}}
 *
 * <checkpoints> is "-" or comma-separated trace depths: when the run reaches
 * that many symbolic branches, it forks a suspended state there (see
 * engine/sym/sym.h, SymHostHooks). States connect to the zygote's listening
 * Unix socket (in $TMPDIR) and register with one line. `resume`
 * sends the state new input values; the state forks a resumed run that
 * re-concretizes its heap and continues, and relays the result back.
 * Checkpoint events for a run are printed before its result.
 *
 * A run writes its body JSON, a newline, then the symbolic trace JSON to a
 * pipe; the parent forwards both.
 */
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "quickjs.h"
#include "sym.h"
#include "prelude.h" /* generated: prelude_js, prelude_js_len */
#include "models.h"  /* generated: models_js, models_js_len */

static double now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

/* ---- output helpers ---------------------------------------------------- */

static void put_json_string(FILE *f, const char *s)
{
    fputc('"', f);
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        switch (*p) {
        case '"': fputs("\\\"", f); break;
        case '\\': fputs("\\\\", f); break;
        case '\n': fputs("\\n", f); break;
        case '\r': fputs("\\r", f); break;
        case '\t': fputs("\\t", f); break;
        default:
            if (*p < 0x20) fprintf(f, "\\u%04x", *p);
            else fputc(*p, f);
        }
    }
    fputc('"', f);
}

static char g_sock_path[104];       /* states connect here; sizeof(sun_path) on macOS */
static pid_t g_zygote_pid;

static void fatal(const char *msg)
{
    if (g_sock_path[0] && getpid() == g_zygote_pid) unlink(g_sock_path);
    fputs("{\"event\":\"fatal\",\"error\":", stdout);
    put_json_string(stdout, msg);
    fputs("}\n", stdout);
    fflush(stdout);
    exit(1);
}

/* Formats the pending exception as "Name: message\nstack" (caller frees). */
static char *exception_string(JSContext *ctx)
{
    JSValue exc = JS_GetException(ctx);
    const char *msg = JS_ToCString(ctx, exc);
    char *out = NULL;
    const char *stack = NULL;
    JSValue st = JS_UNDEFINED;
    if (JS_IsObject(exc)) {
        st = JS_GetPropertyStr(ctx, exc, "stack");
        if (!JS_IsUndefined(st))
            stack = JS_ToCString(ctx, st);
    }
    if (asprintf(&out, "%s%s%s", msg ? msg : "<exception>",
                 stack ? "\n" : "", stack ? stack : "") < 0)
        out = NULL;
    if (stack) JS_FreeCString(ctx, stack);
    if (msg) JS_FreeCString(ctx, msg);
    JS_FreeValue(ctx, st);
    JS_FreeValue(ctx, exc);
    return out;
}

/* ---- interrupt (timeout) ----------------------------------------------- */

static double g_deadline = 0; /* 0 = no deadline */
static bool g_timed_out = false;

static int interrupt_handler(JSContext *ctx, void *opaque)
{
    if (g_deadline > 0 && now_ms() > g_deadline) {
        g_timed_out = true;
        return 1;
    }
    return 0;
}

static void write_all(int fd, const char *buf, size_t len);

/* ---- natives: symbolic inputs ------------------------------------------ */

/* __cc.symNumber(name, value) -> value with a fresh symbolic variable */
static JSValue js_cc_sym_number(JSContext *ctx, JSValueConst this_val,
                                int argc, JSValueConst *argv)
{
    double d;
    if (argc < 2 || JS_ToFloat64(ctx, &d, argv[1]))
        return JS_ThrowTypeError(ctx, "symNumber(name, value)");
    const char *name = JS_ToCString(ctx, argv[0]);
    JSValue v = JS_NewNumber(ctx, d);
    v.sym = sym_var(name, SK_NUM, d);
    if (name) JS_FreeCString(ctx, name);
    sym_keep_ret = true;
    return v;
}

/* __cc.symBool(name, value) -> boolean with a fresh symbolic variable */
static JSValue js_cc_sym_bool(JSContext *ctx, JSValueConst this_val,
                              int argc, JSValueConst *argv)
{
    if (argc < 2)
        return JS_ThrowTypeError(ctx, "symBool(name, value)");
    int b = JS_ToBool(ctx, argv[1]);
    const char *name = JS_ToCString(ctx, argv[0]);
    JSValue v = JS_NewBool(ctx, b > 0);
    v.sym = sym_var(name, SK_BOOL, b > 0);
    if (name) JS_FreeCString(ctx, name);
    sym_keep_ret = true;
    return v;
}

/* __cc.symString(name, value) -> string with a fresh symbolic variable */
static JSValue js_cc_sym_string(JSContext *ctx, JSValueConst this_val,
                                int argc, JSValueConst *argv)
{
    size_t len;
    if (argc < 2 || !JS_IsString(argv[1]))
        return JS_ThrowTypeError(ctx, "symString(name, string)");
    const char *name = JS_ToCString(ctx, argv[0]);
    const char *str = JS_ToCStringLen(ctx, &len, argv[1]);
    JSValue v = JS_DupValue(ctx, argv[1]);
    v.sym = sym_var_str(name, str ? str : "", str ? len : 0);
    if (str) JS_FreeCString(ctx, str);
    if (name) JS_FreeCString(ctx, name);
    sym_keep_ret = true;
    return v;
}

/* __cc.symArray(name, array) -> the same array whose length is the symbolic
   variable `name` (reads of .length see it) */
static JSValue js_cc_sym_array(JSContext *ctx, JSValueConst this_val,
                               int argc, JSValueConst *argv)
{
    int64_t len;
    if (argc < 2 || !JS_IsArray(argv[1]))
        return JS_ThrowTypeError(ctx, "symArray(name, array)");
    if (JS_GetLength(ctx, argv[1], &len))
        return JS_EXCEPTION;
    const char *name = JS_ToCString(ctx, argv[0]);
    JSValue v = JS_DupValue(ctx, argv[1]);
    v.sym = sym_var(name, SK_NUM, (double)len);
    if (name) JS_FreeCString(ctx, name);
    sym_keep_ret = true;
    return v;
}

/* __cc.symAbsent(name, isNull) -> undefined (or null) carrying the boolean
   variable `name` = "the value is present" (false in this run) */
static JSValue js_cc_sym_absent(JSContext *ctx, JSValueConst this_val,
                                int argc, JSValueConst *argv)
{
    if (argc < 1)
        return JS_ThrowTypeError(ctx, "symAbsent(name, isNull)");
    const char *name = JS_ToCString(ctx, argv[0]);
    JSValue v = argc > 1 && JS_ToBool(ctx, argv[1]) > 0 ? JS_NULL : JS_UNDEFINED;
    v.sym = sym_var(name, SK_BOOL, 0);
    if (name) JS_FreeCString(ctx, name);
    sym_keep_ret = true;
    return v;
}

/* __cc.symPresent(name, value) -> value, marked as a present optional:
   the boolean variable `name` (true here) is linked to the value so that
   comparisons with undefined/null stay symbolic */
static JSValue js_cc_sym_present(JSContext *ctx, JSValueConst this_val,
                                 int argc, JSValueConst *argv)
{
    if (argc < 2)
        return JS_ThrowTypeError(ctx, "symPresent(name, value)");
    const char *name = JS_ToCString(ctx, argv[0]);
    uint32_t pres = sym_var(name, SK_BOOL, 1);
    JSValue v = JS_DupValue(ctx, argv[1]);
    if (name) JS_FreeCString(ctx, name);
    if (v.sym)
        sym_link_presence(v.sym, pres);
    else if (JS_IsObject(v))
        v.sym = pres;
    sym_keep_ret = true;
    return v;
}

/* __cc.symCover(on): the harness leaves its own branches out of coverage */
static JSValue js_cc_sym_cover(JSContext *ctx, JSValueConst this_val,
                               int argc, JSValueConst *argv)
{
    sym_cov_on = argc > 0 && JS_ToBool(ctx, argv[0]) > 0;
    return JS_UNDEFINED;
}

/* __cc.symReuse(on): variables with the name of an existing one are that
   variable (see sym_reuse) */
static JSValue js_cc_sym_reuse(JSContext *ctx, JSValueConst this_val,
                               int argc, JSValueConst *argv)
{
    sym_reuse(argc > 0 && JS_ToBool(ctx, argv[0]) > 0);
    return JS_UNDEFINED;
}

/* __cc.symRest(f, array) -> before f is called with the array's elements as
   its rest arguments: the array f collects them in gets this array's length
   shadow */
static JSValue js_cc_sym_rest(JSContext *ctx, JSValueConst this_val,
                              int argc, JSValueConst *argv)
{
    int64_t len;
    if (argc < 2 || !JS_IsFunction(ctx, argv[0]) || !JS_IsArray(argv[1]))
        return JS_ThrowTypeError(ctx, "symRest(function, array)");
    if (JS_GetLength(ctx, argv[1], &len))
        return JS_EXCEPTION;
    JS_SymSetRest(JS_VALUE_GET_PTR(argv[0]), argv[1].sym, (int)len);
    sym_keep_ret = true;
    return JS_UNDEFINED;
}

/* __cc.symMap(isSet, name, entries) -> a Map or Set of the entries whose size
   is the symbolic variable `name` (null: concrete) */
static JSValue js_cc_sym_map(JSContext *ctx, JSValueConst this_val,
                             int argc, JSValueConst *argv)
{
    int64_t size;
    JSValue v;
    if (argc < 3 || !JS_IsArray(argv[2]))
        return JS_ThrowTypeError(ctx, "symMap(isSet, name, entries)");
    v = JS_SymNewCollection(ctx, JS_ToBool(ctx, argv[0]) > 0, argv[2]);
    if (JS_IsException(v))
        return v;
    if (JS_IsString(argv[1])) {
        const char *name = JS_ToCString(ctx, argv[1]);
        JSValue n = JS_GetPropertyStr(ctx, v, "size");
        if (JS_ToInt64(ctx, &size, n))
            size = 0;
        JS_SymSetSize(v, sym_var(name, SK_NUM, (double)size));
        JS_FreeValue(ctx, n);
        if (name) JS_FreeCString(ctx, name);
    }
    sym_keep_ret = true;
    return v;
}

/* __cc.model(native, fn, flags): fn stands in for the native when it is called
   with symbolic values (see JS_SymAddModel); flags bit 0: check it against the
   native on every call */
static JSValue js_cc_model(JSContext *ctx, JSValueConst this_val,
                           int argc, JSValueConst *argv)
{
    int flags = 0;
    if (argc < 2)
        return JS_ThrowTypeError(ctx, "model(native, function, flags)");
    if (argc > 2 && JS_ToInt32(ctx, &flags, argv[2]))
        return JS_EXCEPTION;
    return JS_NewBool(ctx, JS_SymAddModel(ctx, argv[0], argv[1], flags));
}

/* __cc.decline(value): what a model returns to leave the call to the native */
static JSValue js_cc_decline(JSContext *ctx, JSValueConst this_val,
                             int argc, JSValueConst *argv)
{
    if (argc < 1)
        return JS_ThrowTypeError(ctx, "decline(value)");
    JS_SymSetDecline(ctx, argv[0]);
    return JS_UNDEFINED;
}

/* For models (host/models.js). Each returns without a shadow, and the call
   itself pins nothing:
   __cc.plain(v)   v, for a native that only looks at its structure
   __cc.pinned(v)  v, whose value the model goes on to depend on
   __cc.finite(v)  whether the number v is finite */
static JSValue js_cc_plain(JSContext *ctx, JSValueConst this_val,
                           int argc, JSValueConst *argv, int pin)
{
    JSValue v = argc > 0 ? JS_DupValue(ctx, argv[0]) : JS_UNDEFINED;
    if (pin)
        JS_SymPinValue(ctx, v);
    v.sym = 0;
    sym_keep_ret = true;
    return v;
}

static JSValue js_cc_finite(JSContext *ctx, JSValueConst this_val,
                            int argc, JSValueConst *argv)
{
    double d;
    if (argc < 1 || JS_ToFloat64(ctx, &d, argv[0]))
        return JS_ThrowTypeError(ctx, "finite(number)");
    if (!JS_SymIsFiniteInput(argv[0]))
        JS_SymPinValue(ctx, argv[0]);
    sym_keep_ret = true;
    return JS_NewBool(ctx, isfinite(d));
}

static void install_natives(JSContext *ctx)
{
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue cc = JS_GetPropertyStr(ctx, global, "__cc");
    JS_SetPropertyStr(ctx, cc, "symNumber", JS_NewCFunction(ctx, js_cc_sym_number, "symNumber", 2));
    JS_SetPropertyStr(ctx, cc, "symBool", JS_NewCFunction(ctx, js_cc_sym_bool, "symBool", 2));
    JS_SetPropertyStr(ctx, cc, "symString", JS_NewCFunction(ctx, js_cc_sym_string, "symString", 2));
    JS_SetPropertyStr(ctx, cc, "symArray", JS_NewCFunction(ctx, js_cc_sym_array, "symArray", 2));
    JS_SetPropertyStr(ctx, cc, "symAbsent", JS_NewCFunction(ctx, js_cc_sym_absent, "symAbsent", 2));
    JS_SetPropertyStr(ctx, cc, "symPresent", JS_NewCFunction(ctx, js_cc_sym_present, "symPresent", 2));
    JS_SetPropertyStr(ctx, cc, "symCover", JS_NewCFunction(ctx, js_cc_sym_cover, "symCover", 1));
    JS_SetPropertyStr(ctx, cc, "model", JS_NewCFunction(ctx, js_cc_model, "model", 3));
    JS_SetPropertyStr(ctx, cc, "decline", JS_NewCFunction(ctx, js_cc_decline, "decline", 1));
    JS_SetPropertyStr(ctx, cc, "plain", JS_NewCFunctionMagic(ctx, js_cc_plain, "plain", 1, JS_CFUNC_generic_magic, 0));
    JS_SetPropertyStr(ctx, cc, "pinned", JS_NewCFunctionMagic(ctx, js_cc_plain, "pinned", 1, JS_CFUNC_generic_magic, 1));
    JS_SetPropertyStr(ctx, cc, "finite", JS_NewCFunction(ctx, js_cc_finite, "finite", 1));
    JS_SetPropertyStr(ctx, cc, "symReuse", JS_NewCFunction(ctx, js_cc_sym_reuse, "symReuse", 1));
    JS_SetPropertyStr(ctx, cc, "symRest", JS_NewCFunction(ctx, js_cc_sym_rest, "symRest", 2));
    JS_SetPropertyStr(ctx, cc, "symMap", JS_NewCFunction(ctx, js_cc_sym_map, "symMap", 3));
    JS_FreeValue(ctx, cc);
    JS_FreeValue(ctx, global);
}

/* writes "\n" + trace JSON after the body */
static void write_sym(int out_fd)
{
    char *buf = NULL;
    size_t len = 0;
    FILE *mf = open_memstream(&buf, &len);
    fputc('\n', mf);
    sym_dump_json(mf);
    fclose(mf);
    write_all(out_fd, buf, len);
}

/* ---- child: execute one run -------------------------------------------- */

static int g_out_fd = -1;           /* where the current run writes its result */
static int g_listen = -1;           /* zygote: states connect here */
static char g_run_id[32];

static void write_all(int fd, const char *buf, size_t len)
{
    while (len > 0) {
        ssize_t n = write(fd, buf, len);
        if (n < 0) {
            if (errno == EINTR) continue;
            _exit(3);
        }
        buf += n;
        len -= n;
    }
}

static char *read_all(int fd, size_t *plen)
{
    size_t cap = 4096, len = 0;
    char *buf = malloc(cap);
    for (;;) {
        if (len + 4096 > cap) {
            cap *= 2;
            buf = realloc(buf, cap);
        }
        ssize_t n = read(fd, buf + len, cap - len - 1);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        len += n;
    }
    buf[len] = '\0';
    *plen = len;
    return buf;
}

static void set_deadline(long timeout_ms)
{
    g_timed_out = false;
    g_deadline = 0;
    alarm(0);
    if (timeout_ms > 0) {
        g_deadline = now_ms() + timeout_ms;
        /* hard backstop in case the interpreter never polls the handler */
        alarm((unsigned)(timeout_ms * 2 / 1000 + 2));
    }
}

/* ---- unhandled promise rejections ------------------------------------------
   Rejected promises nobody handles, oldest first. The promises are kept, not
   their reasons: a resumed run recomputes a promise's result from its
   expression, so the reason is read when it is reported. */

static JSValue *g_unhandled;
static size_t g_unhandled_n, g_unhandled_cap;

static void rejection_tracker(JSContext *ctx, JSValueConst promise, JSValueConst reason,
                              bool is_handled, void *opaque)
{
    if (is_handled) {
        for (size_t i = 0; i < g_unhandled_n; i++) {
            if (JS_VALUE_GET_PTR(g_unhandled[i]) != JS_VALUE_GET_PTR(promise))
                continue;
            JS_FreeValue(ctx, g_unhandled[i]);
            memmove(g_unhandled + i, g_unhandled + i + 1, (g_unhandled_n - i - 1) * sizeof(JSValue));
            g_unhandled_n--;
            return;
        }
        return;
    }
    if (g_unhandled_n == g_unhandled_cap) {
        g_unhandled_cap = g_unhandled_cap ? g_unhandled_cap * 2 : 8;
        g_unhandled = realloc(g_unhandled, g_unhandled_cap * sizeof(JSValue));
    }
    g_unhandled[g_unhandled_n++] = JS_DupValue(ctx, promise);
}

/* the first unhandled rejection ends the run, as it ends a Node process */
static void report_unhandled(JSContext *ctx, JSValueConst cc)
{
    JSValue reason = JS_PromiseResult(ctx, g_unhandled[0]);
    JSValue fn = JS_GetPropertyStr(ctx, cc, "unhandled");
    JSValue r = JS_Call(ctx, fn, cc, 1, &reason);
    JS_FreeValue(ctx, r);
    JS_FreeValue(ctx, fn);
    JS_FreeValue(ctx, reason);
}

/* Runs the target. A resumed run returns into this function from the
   checkpoint inside JS_Call and finishes the same way, writing to the
   g_out_fd it was given. */
static void child_run(JSContext *ctx, const char *input, size_t input_len, long timeout_ms)
{
    JSRuntime *rt = JS_GetRuntime(ctx);
    set_deadline(timeout_ms);
    sym_cov_on = true; /* states and resumed runs inherit it */
    JS_SetHostPromiseRejectionTracker(rt, rejection_tracker, NULL);

    JSValue global = JS_GetGlobalObject(ctx);
    JSValue cc = JS_GetPropertyStr(ctx, global, "__cc");
    JSValue start = JS_GetPropertyStr(ctx, cc, "start");
    JSValue finish = JS_GetPropertyStr(ctx, cc, "finish");
    JSValue arg = JS_NewStringLen(ctx, input, input_len);
    JSValue st = JS_Call(ctx, start, cc, 1, &arg);
    JS_FreeValue(ctx, arg);

    if (!JS_IsException(st)) {
        /* drain microtasks (async targets); when none are left, fire the
           next virtual timer and repeat */
        JSValue run_timer = JS_GetPropertyStr(ctx, cc, "runTimer");
        for (;;) {
            JSContext *jctx;
            int r = JS_ExecutePendingJob(rt, &jctx);
            if (r < 0) {
                if (g_timed_out) break;
                JS_FreeValue(ctx, JS_GetException(ctx));
                continue;
            }
            if (r > 0) continue;
            /* no microtask is left: a rejection still unhandled stays so */
            if (g_unhandled_n > 0) {
                report_unhandled(ctx, cc);
                break;
            }
            JSValue fired = JS_Call(ctx, run_timer, cc, 0, NULL);
            if (JS_IsException(fired)) {
                if (g_timed_out) break;
                JS_FreeValue(ctx, JS_GetException(ctx));
                break;
            }
            bool more = JS_ToBool(ctx, fired) > 0;
            JS_FreeValue(ctx, fired);
            if (!more) break;
        }
        JS_FreeValue(ctx, run_timer);
    }

    if (g_timed_out) {
        static const char body[] = "{\"status\":\"timeout\"}";
        write_all(g_out_fd, body, sizeof(body) - 1);
        write_sym(g_out_fd);
        _exit(0);
    }
    if (JS_IsException(st)) {
        char *err = exception_string(ctx);
        char *body = NULL;
        size_t len = 0;
        FILE *mf = open_memstream(&body, &len);
        fputs("{\"status\":\"error\",\"error\":{\"name\":\"HostError\",\"message\":", mf);
        put_json_string(mf, err ? err : "");
        fputs("}}", mf);
        fclose(mf);
        write_all(g_out_fd, body, len);
        write_sym(g_out_fd);
        _exit(0);
    }

    g_deadline = 0; /* finishing must not be interrupted */
    JSValue json = JS_Call(ctx, finish, cc, 1, &st);
    size_t len;
    const char *s = JS_IsException(json) ? NULL : JS_ToCStringLen(ctx, &len, json);
    if (!s) {
        static const char body[] =
            "{\"status\":\"error\",\"error\":{\"name\":\"HostError\",\"message\":\"finish failed\"}}";
        write_all(g_out_fd, body, sizeof(body) - 1);
    } else {
        write_all(g_out_fd, s, len);
    }
    write_sym(g_out_fd);
    _exit(0);
}

/* ---- checkpoints: suspended states ---------------------------------------- */

/* in a state: serve resume requests until told to exit. Returns the payload
   in a resumed run (a fresh fork of the state). */
static char *state_loop(int sock)
{
    FILE *in = fdopen(sock, "r");
    char *line = NULL;
    size_t cap = 0;
    for (;;) {
        ssize_t n = getline(&line, &cap, in);
        if (n <= 0) _exit(0); /* zygote gone */
        if (line[n - 1] == '\n') line[--n] = '\0';
        if (!strcmp(line, "exit")) _exit(0);
        if (strncmp(line, "resume ", 7)) continue;
        char *save = NULL;
        char *id = strtok_r(line + 7, " ", &save);
        char *timeout = strtok_r(NULL, " ", &save);
        char *cp = strtok_r(NULL, " ", &save);
        char *payload = strtok_r(NULL, "", &save);
        if (!id || !timeout || !cp || !payload) continue;

        int rp[2];
        if (pipe(rp) < 0) _exit(1);
        double t0 = now_ms();
        pid_t pid = fork();
        if (pid < 0) _exit(1);
        if (pid == 0) {
            /* resumed run */
            close(rp[0]);
            close(sock);
            g_out_fd = rp[1];
            snprintf(g_run_id, sizeof(g_run_id), "%s", id);
            sym_cp_set(cp);
            set_deadline(strtol(timeout, NULL, 10));
            return strdup(payload);
        }
        close(rp[1]);
        size_t len;
        char *body = read_all(rp[0], &len);
        close(rp[0]);
        int status = 0;
        while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
        char hdr[160];
        int hl = snprintf(hdr, sizeof(hdr), "result %.3f %c %d %zu\n", now_ms() - t0,
                          WIFSIGNALED(status) ? 's' : 'c',
                          WIFSIGNALED(status) ? WTERMSIG(status) : WEXITSTATUS(status), len);
        write_all(sock, hdr, hl);
        write_all(sock, body, len);
        free(body);
    }
}

static char *host_checkpoint(JSContext *ctx, uint32_t depth)
{
    int ready[2];
    if (pipe(ready) < 0) return NULL;
    pid_t pid = fork();
    if (pid < 0) {
        close(ready[0]);
        close(ready[1]);
        return NULL;
    }
    if (pid > 0) {
        /* the original run continues once the state has registered, so the
           zygote sees the registration before this run's result */
        char c;
        close(ready[1]);
        while (read(ready[0], &c, 1) < 0 && errno == EINTR) {}
        close(ready[0]);
        return NULL;
    }
    /* the state */
    close(ready[0]);
    alarm(0);
    g_deadline = 0;
    g_timed_out = false;
    if (g_out_fd >= 0) close(g_out_fd); /* or the run's reader never sees EOF */
    g_out_fd = -1;
    int devnull = open("/dev/null", O_RDWR);
    if (devnull >= 0) {
        dup2(devnull, 0);
        dup2(devnull, 1);
        close(devnull);
    }
    /* Register by connecting to the zygote (no descriptor passing: macOS's
       in-flight socket GC can flush passed sockets under load). The line is
       buffered in the socket before the run continues, so the zygote reads
       it when it drains registrations after the run. */
    struct sockaddr_un addr = { .sun_family = AF_UNIX };
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", g_sock_path);
    int sock = socket(AF_UNIX, SOCK_STREAM, 0);
    char msg[128];
    int ml = snprintf(msg, sizeof(msg), "state %s %u %d\n", g_run_id, depth, (int)getpid());
    bool ok = sock >= 0 && connect(sock, (struct sockaddr *)&addr, sizeof(addr)) == 0 &&
              write(sock, msg, ml) == ml;
    write_all(ready[1], "k", 1);
    close(ready[1]);
    if (!ok) _exit(1);
    return state_loop(sock);
}

static void host_resume_failed(JSContext *ctx, const char *why)
{
    char *body = NULL;
    size_t len = 0;
    FILE *mf = open_memstream(&body, &len);
    fputs("{\"status\":\"error\",\"error\":{\"name\":\"ResumeError\",\"message\":", mf);
    put_json_string(mf, why);
    fputs("}}", mf);
    fclose(mf);
    write_all(g_out_fd, body, len);
    write_sym(g_out_fd);
    _exit(0);
}

/* ---- zygote: states table ------------------------------------------------- */

typedef struct State {
    int id;
    int fd;
} State;

static State *g_states;
static int g_n_states, g_cap_states, g_next_state = 1;

static State *find_state(int id)
{
    for (int i = 0; i < g_n_states; i++)
        if (g_states[i].id == id) return &g_states[i];
    return NULL;
}

static void remove_state(int id)
{
    for (int i = 0; i < g_n_states; i++) {
        if (g_states[i].id == id) {
            close(g_states[i].fd);
            g_states[i] = g_states[--g_n_states];
            return;
        }
    }
}

/* a forked child must not hold the zygote's ends of state sockets */
static void close_inherited(void)
{
    for (int i = 0; i < g_n_states; i++) close(g_states[i].fd);
    close(g_listen);
}

static int read_line_fd(int fd, char *buf, size_t cap);

/* accepts connections from new states and prints checkpoint events */
static void drain_registrations(void)
{
    for (;;) {
        int fd = accept(g_listen, NULL, NULL);
        if (fd < 0) {
            if (errno == EINTR) continue;
            return; /* EAGAIN: none pending */
        }
        fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) & ~O_NONBLOCK);
        char buf[128];
        char run[32];
        unsigned depth;
        int pid;
        if (read_line_fd(fd, buf, sizeof(buf)) < 0 || sscanf(buf, "state %31s %u %d", run, &depth, &pid) != 3) {
            close(fd);
            continue;
        }
        if (g_n_states == g_cap_states) {
            g_cap_states = g_cap_states ? g_cap_states * 2 : 16;
            g_states = realloc(g_states, g_cap_states * sizeof(State));
        }
        State *st = &g_states[g_n_states++];
        st->id = g_next_state++;
        st->fd = fd;
        printf("{\"event\":\"checkpoint\",\"state\":%d,\"run\":%s,\"depth\":%u}\n", st->id, run, depth);
    }
}

/* ---- zygote: commands ----------------------------------------------------- */

static void print_result(const char *id, double ms, bool signaled, int code, const char *body,
                         size_t len, int resumed)
{
    printf("{\"event\":\"result\",\"id\":%s,\"ms\":%.3f,", id, ms);
    if (resumed) printf("\"resumed\":%d,", resumed);
    printf("\"exit\":");
    if (signaled)
        printf("{\"signal\":%d}", code);
    else
        printf("{\"code\":%d}", code);
    const char *nl = memchr(body, '\n', len);
    size_t body_len = nl ? (size_t)(nl - body) : len;
    fputs(",\"body\":", stdout);
    if (body_len > 0) {
        fwrite(body, 1, body_len, stdout);
    } else if (signaled && code == SIGALRM) {
        fputs("{\"status\":\"timeout\"}", stdout);
    } else {
        fputs("{\"status\":\"crash\"}", stdout);
    }
    fputs(",\"sym\":", stdout);
    if (nl && len - body_len > 1)
        fwrite(nl + 1, 1, len - body_len - 1, stdout);
    else
        fputs("null", stdout);
    fputs("}\n", stdout);
    fflush(stdout);
}

static void serve_run(JSContext *ctx, char *args)
{
    char *id = strtok(args, " ");
    char *timeout = strtok(NULL, " ");
    char *cp = strtok(NULL, " ");
    char *input = strtok(NULL, ""); /* rest of line */
    if (!id || !timeout || !cp || !input) {
        fputs("{\"event\":\"error\",\"error\":\"malformed run command\"}\n", stdout);
        fflush(stdout);
        return;
    }
    long timeout_ms = strtol(timeout, NULL, 10);

    int fds[2];
    if (pipe(fds) < 0) fatal("pipe failed");
    double t0 = now_ms();
    fflush(stdout);
    pid_t pid = fork();
    if (pid < 0) fatal("fork failed");
    if (pid == 0) {
        close(fds[0]);
        close_inherited();
        g_out_fd = fds[1];
        snprintf(g_run_id, sizeof(g_run_id), "%s", id);
        sym_cp_set(cp);
        child_run(ctx, input, strlen(input), timeout_ms);
        _exit(0); /* not reached */
    }
    close(fds[1]);
    size_t len;
    char *body = read_all(fds[0], &len);
    close(fds[0]);
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    double ms = now_ms() - t0;
    drain_registrations();
    print_result(id, ms, WIFSIGNALED(status), WIFSIGNALED(status) ? WTERMSIG(status) : WEXITSTATUS(status),
                 body, len, 0);
    free(body);
}

static int read_line_fd(int fd, char *buf, size_t cap)
{
    size_t n = 0;
    while (n + 1 < cap) {
        ssize_t r = read(fd, buf + n, 1);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return -1;
        if (buf[n] == '\n') break;
        n++;
    }
    buf[n] = '\0';
    return (int)n;
}

static void serve_resume(char *args)
{
    char *id = strtok(args, " ");
    char *state = strtok(NULL, " ");
    char *timeout = strtok(NULL, " ");
    char *cp = strtok(NULL, " ");
    char *payload = strtok(NULL, "");
    static const char gone[] = "{\"status\":\"error\",\"error\":{\"name\":\"ResumeError\",\"message\":\"state gone\"}}";
    if (!id || !state || !timeout || !cp || !payload) {
        fputs("{\"event\":\"error\",\"error\":\"malformed resume command\"}\n", stdout);
        fflush(stdout);
        return;
    }
    int sid = atoi(state);
    State *st = find_state(sid);
    if (!st) {
        print_result(id, 0, false, 0, gone, sizeof(gone) - 1, sid);
        return;
    }
    char *cmd = NULL;
    int cl = asprintf(&cmd, "resume %s %s %s %s\n", id, timeout, cp, payload);
    double t0 = now_ms();
    bool ok = cl > 0 && write(st->fd, cmd, cl) == cl;
    free(cmd);
    char hdr[160];
    double ms;
    char kind;
    int code;
    size_t len;
    if (!ok || read_line_fd(st->fd, hdr, sizeof(hdr)) < 0 ||
        sscanf(hdr, "result %lf %c %d %zu", &ms, &kind, &code, &len) != 4) {
        remove_state(sid);
        drain_registrations();
        print_result(id, now_ms() - t0, false, 0, gone, sizeof(gone) - 1, sid);
        return;
    }
    char *body = malloc(len + 1);
    size_t got = 0;
    while (got < len) {
        ssize_t r = read(st->fd, body + got, len - got);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) break;
        got += r;
    }
    body[got] = '\0';
    drain_registrations();
    print_result(id, now_ms() - t0, kind == 's', code, body, got, sid);
    free(body);
}

static void serve_drop(char *args)
{
    int sid = atoi(args);
    State *st = find_state(sid);
    if (st) {
        static const char bye[] = "exit\n";
        if (write(st->fd, bye, sizeof(bye) - 1) < 0) {}
        remove_state(sid);
    }
}

/* ---- main --------------------------------------------------------------- */

static char *read_file(const char *path, size_t *plen)
{
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    char *buf = malloc(n + 1);
    if (fread(buf, 1, n, f) != (size_t)n) {
        fclose(f);
        free(buf);
        return NULL;
    }
    buf[n] = '\0';
    fclose(f);
    *plen = n;
    return buf;
}

static void eval_or_die(JSContext *ctx, const char *src, size_t len, const char *name)
{
    JSValue v = JS_Eval(ctx, src, len, name, JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(v)) {
        char *err = exception_string(ctx);
        char *msg = NULL;
        if (asprintf(&msg, "evaluating %s: %s", name, err ? err : "?") < 0) msg = err;
        fatal(msg);
    }
    JS_FreeValue(ctx, v);
}

int main(int argc, char **argv)
{
    if (argc < 2) {
        fprintf(stderr, "usage: ccrun <bundle.js> [--mem-mb N]\n");
        return 2;
    }
    size_t mem_mb = 1024;
    for (int i = 2; i + 1 < argc; i++)
        if (!strcmp(argv[i], "--mem-mb")) mem_mb = strtoul(argv[++i], NULL, 10);

    signal(SIGPIPE, SIG_IGN);
    double t0 = now_ms();

    /* listening socket for state registration */
    g_zygote_pid = getpid();
    const char *tmp = getenv("TMPDIR");
    if (!tmp || !*tmp) tmp = "/tmp";
    snprintf(g_sock_path, sizeof(g_sock_path), "%s%sccrun-%d.sock", tmp,
             tmp[strlen(tmp) - 1] == '/' ? "" : "/", (int)getpid());
    struct sockaddr_un addr = { .sun_family = AF_UNIX };
    if (strlen(g_sock_path) >= sizeof(addr.sun_path)) fatal("socket path too long; set TMPDIR");
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", g_sock_path);
    unlink(g_sock_path);
    g_listen = socket(AF_UNIX, SOCK_STREAM, 0);
    if (g_listen < 0 || bind(g_listen, (struct sockaddr *)&addr, sizeof(addr)) < 0 || listen(g_listen, 256) < 0)
        fatal("cannot listen for states");
    fcntl(g_listen, F_SETFL, fcntl(g_listen, F_GETFL) | O_NONBLOCK);

    JSRuntime *rt = JS_NewRuntime();
    JS_SetMemoryLimit(rt, mem_mb * 1024 * 1024);
    JS_SetMaxStackSize(rt, 8 * 1024 * 1024);
    JS_SetInterruptHandler(rt, interrupt_handler, NULL);
    JSContext *ctx = JS_NewContext(rt);
    if (!ctx) fatal("cannot create context");
    SymHostHooks hooks = { .checkpoint = host_checkpoint, .resume_failed = host_resume_failed };
    JS_SymSetHostHooks(&hooks);

    /* JS_Eval wants the byte after the source to be NUL; the embedded array
       has none, so what followed it in memory decided whether this loaded */
    char *prelude = malloc(prelude_js_len + 1);
    if (!prelude) fatal("out of memory");
    memcpy(prelude, prelude_js, prelude_js_len);
    prelude[prelude_js_len] = '\0';
    eval_or_die(ctx, prelude, prelude_js_len, "<prelude>");
    free(prelude);
    install_natives(ctx);
    JS_SymSetSkipFilename(ctx, "<prelude>");
    JS_SymSetModelsFilename(ctx, "<models>");
    /* CONCOLIC_MODELS=off runs without the models (to compare) */
    const char *models_env = getenv("CONCOLIC_MODELS");
    if (!models_env || strcmp(models_env, "off") != 0) {
        char *models = malloc(models_js_len + 1);
        if (!models) fatal("out of memory");
        memcpy(models, models_js, models_js_len);
        models[models_js_len] = '\0';
        eval_or_die(ctx, models, models_js_len, "<models>");
        free(models);
    }

    size_t blen;
    char *bundle = read_file(argv[1], &blen);
    if (!bundle) fatal("cannot read bundle");
    eval_or_die(ctx, bundle, blen, argv[1]);
    free(bundle);

    /* run top-level async setup to completion */
    for (;;) {
        JSContext *jctx;
        int r = JS_ExecutePendingJob(rt, &jctx);
        if (r == 0) break;
        if (r < 0) {
            char *err = exception_string(ctx);
            fatal(err ? err : "setup job failed");
        }
    }
    JS_RunGC(rt); /* compact before forking so children share a clean heap */

    printf("{\"event\":\"ready\",\"pid\":%d,\"setupMs\":%.3f}\n", (int)getpid(), now_ms() - t0);
    fflush(stdout);

    char *line = NULL;
    size_t cap = 0;
    ssize_t n;
    while ((n = getline(&line, &cap, stdin)) > 0) {
        if (line[n - 1] == '\n') line[--n] = '\0';
        if (!strncmp(line, "run ", 4)) {
            serve_run(ctx, line + 4);
        } else if (!strncmp(line, "resume ", 7)) {
            serve_resume(line + 7);
        } else if (!strncmp(line, "drop ", 5)) {
            serve_drop(line + 5);
        } else if (!strcmp(line, "ping")) {
            fputs("{\"event\":\"pong\"}\n", stdout);
            fflush(stdout);
        } else if (!strcmp(line, "exit")) {
            break;
        } else if (n > 0) {
            fputs("{\"event\":\"error\",\"error\":\"unknown command\"}\n", stdout);
            fflush(stdout);
        }
    }
    /* states exit when told to, or on EOF when the zygote goes away */
    while (g_n_states > 0) {
        static const char bye[] = "exit\n";
        if (write(g_states[0].fd, bye, sizeof(bye) - 1) < 0) {}
        remove_state(g_states[0].id);
    }
    close(g_listen);
    unlink(g_sock_path);
    free(line);
    return 0;
}
