#include "sym.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

#define MAX_NODES   (1u << 22)
#define MAX_TRACE   100000u
#define MAX_EVENTS  256u
#define MAX_VARS    4096u

typedef struct SymNode {
    uint8_t op;
    uint8_t kind;
    uint32_t a, b;
    double c;
} SymNode;

typedef struct SymBranch {
    int32_t line, col;
    uint32_t pc;
    uint32_t e;
    uint8_t taken;
} SymBranch;

typedef struct SymVarInfo {
    char *name;
    uint8_t kind;
    double concrete;
    uint32_t node;
} SymVarInfo;

typedef struct SymEvent {
    char *kind;
    char *detail;
    int32_t line, col;
    uint32_t count;
} SymEvent;

bool sym_active = false;
bool sym_keep_ret = false;

static SymNode *nodes;       /* index 0 unused */
static uint32_t n_nodes = 1, cap_nodes;
static SymBranch *trace;
static uint32_t n_trace, cap_trace;
static SymVarInfo vars[MAX_VARS];
static uint32_t n_vars;
static SymEvent events[MAX_EVENTS];
static uint32_t n_events;
static bool truncated;

static uint32_t push_node(SymOp op, SymKind kind, uint32_t a, uint32_t b, double c)
{
    if (n_nodes >= MAX_NODES) {
        truncated = true;
        return 0;
    }
    if (n_nodes >= cap_nodes) {
        uint32_t nc = cap_nodes ? cap_nodes * 2 : 1024;
        SymNode *nn = realloc(nodes, nc * sizeof(SymNode));
        if (!nn) {
            truncated = true;
            return 0;
        }
        nodes = nn;
        cap_nodes = nc;
    }
    SymNode *n = &nodes[n_nodes];
    n->op = op;
    n->kind = kind;
    n->a = a;
    n->b = b;
    n->c = c;
    return n_nodes++;
}

uint32_t sym_var(const char *name, SymKind kind, double concrete)
{
    if (n_vars >= MAX_VARS) {
        truncated = true;
        return 0;
    }
    uint32_t id = push_node(S_VAR, kind, n_vars, 0, concrete);
    if (!id) return 0;
    SymVarInfo *v = &vars[n_vars++];
    v->name = strdup(name ? name : "");
    v->kind = kind;
    v->concrete = concrete;
    v->node = id;
    sym_active = true;
    return id;
}

uint32_t sym_num(double v)
{
    return push_node(S_NUM, SK_NUM, 0, 0, v);
}

uint32_t sym_bool(int b)
{
    return push_node(S_BOOL, SK_BOOL, 0, 0, b ? 1 : 0);
}

uint32_t sym_node(SymOp op, SymKind kind, uint32_t a, uint32_t b)
{
    if (!a) return 0;
    return push_node(op, kind, a, b, 0);
}

SymKind sym_kind(uint32_t id)
{
    return (id && id < n_nodes) ? (SymKind)nodes[id].kind : SK_NUM;
}

void sym_branch(int line, int col, uint32_t pc, uint32_t e, int taken)
{
    if (!e) return;
    if (n_trace >= MAX_TRACE) {
        truncated = true;
        return;
    }
    if (n_trace >= cap_trace) {
        uint32_t nc = cap_trace ? cap_trace * 2 : 256;
        SymBranch *nt = realloc(trace, nc * sizeof(SymBranch));
        if (!nt) {
            truncated = true;
            return;
        }
        trace = nt;
        cap_trace = nc;
    }
    SymBranch *t = &trace[n_trace++];
    t->line = line;
    t->col = col;
    t->pc = pc;
    t->e = e;
    t->taken = taken ? 1 : 0;
}

void sym_event(const char *kind, const char *detail, int line, int col)
{
    if (!detail) detail = "";
    for (uint32_t i = 0; i < n_events; i++) {
        SymEvent *ev = &events[i];
        if (ev->line == line && ev->col == col && !strcmp(ev->kind, kind) &&
            !strcmp(ev->detail, detail)) {
            ev->count++;
            return;
        }
    }
    if (n_events >= MAX_EVENTS) return;
    SymEvent *ev = &events[n_events++];
    ev->kind = strdup(kind);
    ev->detail = strdup(detail);
    ev->line = line;
    ev->col = col;
    ev->count = 1;
}

/* ---- JSON output -------------------------------------------------------- */

static void put_str(FILE *f, const char *s)
{
    fputc('"', f);
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        if (*p == '"' || *p == '\\') {
            fputc('\\', f);
            fputc(*p, f);
        } else if (*p < 0x20) {
            fprintf(f, "\\u%04x", *p);
        } else {
            fputc(*p, f);
        }
    }
    fputc('"', f);
}

static void put_num(FILE *f, double d)
{
    if (isnan(d)) fputs("\"NaN\"", f);
    else if (isinf(d)) fputs(d > 0 ? "\"Infinity\"" : "\"-Infinity\"", f);
    else if (d == 0 && signbit(d)) fputs("\"-0\"", f);
    else fprintf(f, "%.17g", d);
}

void sym_dump_json(FILE *f)
{
    fputs("{\"vars\":[", f);
    for (uint32_t i = 0; i < n_vars; i++) {
        if (i) fputc(',', f);
        fputs("{\"name\":", f);
        put_str(f, vars[i].name);
        fprintf(f, ",\"kind\":%d,\"node\":%u,\"concrete\":", vars[i].kind, vars[i].node);
        put_num(f, vars[i].concrete);
        fputc('}', f);
    }
    /* nodes: [op, kind, a, b, c]; index 0 is a placeholder */
    fputs("],\"nodes\":[0", f);
    for (uint32_t i = 1; i < n_nodes; i++) {
        SymNode *n = &nodes[i];
        fprintf(f, ",[%d,%d,%u,%u,", n->op, n->kind, n->a, n->b);
        put_num(f, n->c);
        fputc(']', f);
    }
    /* trace: [line, col, pc, node, taken] */
    fputs("],\"trace\":[", f);
    for (uint32_t i = 0; i < n_trace; i++) {
        SymBranch *t = &trace[i];
        fprintf(f, "%s[%d,%d,%u,%u,%d]", i ? "," : "", t->line, t->col, t->pc, t->e, t->taken);
    }
    fputs("],\"events\":[", f);
    for (uint32_t i = 0; i < n_events; i++) {
        SymEvent *ev = &events[i];
        if (i) fputc(',', f);
        fputs("{\"kind\":", f);
        put_str(f, ev->kind);
        fputs(",\"detail\":", f);
        put_str(f, ev->detail);
        fprintf(f, ",\"line\":%d,\"col\":%d,\"count\":%u}", ev->line, ev->col, ev->count);
    }
    fprintf(f, "],\"truncated\":%s}", truncated ? "true" : "false");
}
