/*
 * ccrun: concolic execution host.
 *
 * Loads a target bundle into QuickJS once (the "zygote"), then serves run
 * requests. Each run forks the zygote (copy-on-write snapshot of the whole
 * JS heap), executes the target in the child with the given input, and
 * reports the outcome. Module loading and harness setup are paid once.
 *
 * stdin  (text lines):
 *   run <id> <timeoutMs> <input-json>
 *   ping
 *   exit
 * stdout (JSON lines):
 *   {"event":"ready","pid":N,"setupMs":X}
 *   {"event":"fatal","error":"..."}
 *   {"event":"pong"}
 *   {"event":"result","id":ID,"ms":X,"exit":{...},"body":{...},"sym":{...}}
 *
 * The child writes its body JSON, a newline, then the symbolic trace JSON
 * (see engine/sym/sym.h) to a pipe; the parent forwards both.
 */
#include <errno.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "quickjs.h"
#include "sym.h"
#include "prelude.h" /* generated: prelude_js, prelude_js_len */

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

static void fatal(const char *msg)
{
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

static void child_run(JSContext *ctx, int out_fd, const char *input,
                      size_t input_len, long timeout_ms)
{
    JSRuntime *rt = JS_GetRuntime(ctx);
    if (timeout_ms > 0) {
        g_deadline = now_ms() + timeout_ms;
        /* hard backstop in case the interpreter never polls the handler */
        alarm((unsigned)(timeout_ms * 2 / 1000 + 2));
    }

    JSValue global = JS_GetGlobalObject(ctx);
    JSValue cc = JS_GetPropertyStr(ctx, global, "__cc");
    JSValue start = JS_GetPropertyStr(ctx, cc, "start");
    JSValue finish = JS_GetPropertyStr(ctx, cc, "finish");
    JSValue arg = JS_NewStringLen(ctx, input, input_len);
    JSValue st = JS_Call(ctx, start, cc, 1, &arg);
    JS_FreeValue(ctx, arg);

    if (!JS_IsException(st)) {
        /* drain microtasks (async targets) */
        for (;;) {
            JSContext *jctx;
            int r = JS_ExecutePendingJob(rt, &jctx);
            if (r == 0) break;
            if (r < 0) {
                if (g_timed_out) break;
                JS_FreeValue(ctx, JS_GetException(ctx));
            }
        }
    }

    if (g_timed_out) {
        static const char body[] = "{\"status\":\"timeout\"}";
        write_all(out_fd, body, sizeof(body) - 1);
        write_sym(out_fd);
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
        write_all(out_fd, body, len);
        write_sym(out_fd);
        _exit(0);
    }

    g_deadline = 0; /* finishing must not be interrupted */
    JSValue json = JS_Call(ctx, finish, cc, 1, &st);
    size_t len;
    const char *s = JS_IsException(json) ? NULL : JS_ToCStringLen(ctx, &len, json);
    if (!s) {
        static const char body[] =
            "{\"status\":\"error\",\"error\":{\"name\":\"HostError\",\"message\":\"finish failed\"}}";
        write_all(out_fd, body, sizeof(body) - 1);
    } else {
        write_all(out_fd, s, len);
    }
    write_sym(out_fd);
    _exit(0);
}

/* ---- parent: fork per run ---------------------------------------------- */

static void serve_run(JSContext *ctx, char *args)
{
    char *id = strtok(args, " ");
    char *timeout = strtok(NULL, " ");
    char *input = strtok(NULL, ""); /* rest of line */
    if (!id || !timeout || !input) {
        fputs("{\"event\":\"error\",\"error\":\"malformed run command\"}\n", stdout);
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
        child_run(ctx, fds[1], input, strlen(input), timeout_ms);
        _exit(0); /* not reached */
    }
    close(fds[1]);

    /* read the child's result body */
    size_t cap = 4096, len = 0;
    char *body = malloc(cap);
    for (;;) {
        if (len + 4096 > cap) {
            cap *= 2;
            body = realloc(body, cap);
        }
        ssize_t n = read(fds[0], body + len, cap - len - 1);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        len += n;
    }
    body[len] = '\0';
    close(fds[0]);

    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    double ms = now_ms() - t0;

    printf("{\"event\":\"result\",\"id\":%s,\"ms\":%.3f,\"exit\":", id, ms);
    if (WIFSIGNALED(status))
        printf("{\"signal\":%d}", WTERMSIG(status));
    else
        printf("{\"code\":%d}", WEXITSTATUS(status));
    char *nl = memchr(body, '\n', len);
    size_t body_len = nl ? (size_t)(nl - body) : len;
    fputs(",\"body\":", stdout);
    if (body_len > 0) {
        fwrite(body, 1, body_len, stdout);
    } else if (WIFSIGNALED(status) && WTERMSIG(status) == SIGALRM) {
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
    free(body);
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

    JSRuntime *rt = JS_NewRuntime();
    JS_SetMemoryLimit(rt, mem_mb * 1024 * 1024);
    JS_SetMaxStackSize(rt, 8 * 1024 * 1024);
    JS_SetInterruptHandler(rt, interrupt_handler, NULL);
    JSContext *ctx = JS_NewContext(rt);
    if (!ctx) fatal("cannot create context");

    eval_or_die(ctx, (const char *)prelude_js, prelude_js_len, "<prelude>");
    install_natives(ctx);
    JS_SymSetSkipFilename(ctx, "<prelude>");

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
    free(line);
    return 0;
}
