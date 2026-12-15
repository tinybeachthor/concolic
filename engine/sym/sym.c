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
    int32_t str;   /* string table index of a string var's value, or -1 */
    uint32_t node;
    uint32_t presence; /* node of the linked "present" variable, or 0 */
    uint32_t at;       /* trace length when created */
} SymVarInfo;

typedef struct SymString {
    char *s;
    size_t len;
} SymString;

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
static SymString *strs;
static uint32_t n_strs, cap_strs;
typedef struct SymPin {
    uint32_t at;   /* trace length when recorded */
    uint32_t node;
} SymPin;
static SymPin *pins;
static uint32_t n_pins, cap_pins;
static uint32_t *cps;   /* requested checkpoint depths, ascending */
static uint32_t n_cps, cp_next;
static bool truncated;
static bool reuse_vars;
bool sym_cov_on = false;
static uint8_t cov_hits[SYM_COV_SIZE];  /* saturating counts by slot */
static uint16_t cov_used[SYM_COV_SIZE]; /* slots hit, in order of first hit */
static uint32_t n_cov;
static uint32_t shape = 0x811c9dc5u; /* FNV-1a over the keys */

/*
 * Once the trace is full no later decision is recorded, so nothing built from
 * here on can reach a path condition: it would only be sent to the controller
 * (a run that never ends builds millions of nodes this way). Such values stay
 * concrete, as they do when a limit is hit.
 */
static bool full(void)
{
    return n_trace >= MAX_TRACE;
}

static uint32_t push_node(SymOp op, SymKind kind, uint32_t a, uint32_t b, double c)
{
    if (n_nodes >= MAX_NODES || full()) {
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

static int32_t push_str(const char *s, size_t len)
{
    if (full()) return -1;
    if (n_strs >= cap_strs) {
        uint32_t nc = cap_strs ? cap_strs * 2 : 64;
        SymString *ns = realloc(strs, nc * sizeof(SymString));
        if (!ns) return -1;
        strs = ns;
        cap_strs = nc;
    }
    char *copy = malloc(len + 1);
    if (!copy) return -1;
    memcpy(copy, s, len);
    copy[len] = '\0';
    strs[n_strs].s = copy;
    strs[n_strs].len = len;
    return (int32_t)n_strs++;
}

uint32_t sym_str(const char *s, size_t len)
{
    int32_t i = push_str(s, len);
    if (i < 0) {
        truncated = true;
        return 0;
    }
    return push_node(S_STR, SK_STR, 0, 0, i);
}

void sym_reuse(bool on)
{
    reuse_vars = on;
}

/* the variable called `name` of this kind, when variables are reused */
static uint32_t find_var(const char *name, SymKind kind)
{
    if (!reuse_vars) return 0;
    for (uint32_t i = 0; i < n_vars; i++)
        if (vars[i].kind == kind && !strcmp(vars[i].name, name ? name : "")) return vars[i].node;
    return 0;
}

uint32_t sym_var_str(const char *name, const char *s, size_t len)
{
    uint32_t known = find_var(name, SK_STR);
    if (known) return known;
    int32_t i = push_str(s, len);
    if (i < 0) {
        truncated = true;
        return 0;
    }
    uint32_t id = sym_var(name, SK_STR, 0);
    if (id) vars[n_vars - 1].str = i;
    return id;
}

uint32_t sym_var(const char *name, SymKind kind, double concrete)
{
    uint32_t known = find_var(name, kind);
    if (known) return known;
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
    v->str = -1;
    v->presence = 0;
    v->at = n_trace;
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

void sym_link_presence(uint32_t var, uint32_t pres)
{
    if (var && var < n_nodes && nodes[var].op == S_VAR)
        vars[nodes[var].a].presence = pres;
}

uint32_t sym_presence(uint32_t id)
{
    if (id && id < n_nodes && nodes[id].op == S_VAR)
        return vars[nodes[id].a].presence;
    return 0;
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

void sym_shape_add(uint32_t key)
{
    shape = (shape ^ key) * 0x01000193u;
}

void sym_cover(uint32_t key)
{
    uint32_t i = key & (SYM_COV_SIZE - 1);
    if (!cov_hits[i])
        cov_used[n_cov++] = (uint16_t)i;
    if (cov_hits[i] < UINT8_MAX)
        cov_hits[i]++;
}

/* coarse classes, so a loop that runs once more is not news every time */
static int cov_class(uint8_t n)
{
    if (n <= 3) return n - 1;
    if (n <= 7) return 3;
    if (n <= 15) return 4;
    if (n <= 31) return 5;
    return n <= 127 ? 6 : 7;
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

void sym_pin(uint32_t node)
{
    if (!node) return;
    if (full()) {
        truncated = true;
        return;
    }
    if (n_pins >= cap_pins) {
        uint32_t nc = cap_pins ? cap_pins * 2 : 64;
        SymPin *np = realloc(pins, nc * sizeof(SymPin));
        if (!np) {
            truncated = true;
            return;
        }
        pins = np;
        cap_pins = nc;
    }
    pins[n_pins].at = n_trace;
    pins[n_pins].node = node;
    n_pins++;
}

bool sym_pin_first(uint32_t node)
{
    static uint8_t *seen; /* one byte per node id */
    static uint32_t cap;
    if (node >= cap) {
        uint32_t nc = cap ? cap : 1024;
        while (nc <= node)
            nc *= 2;
        uint8_t *ns = realloc(seen, nc);
        if (!ns)
            return true;
        memset(ns + cap, 0, nc - cap);
        seen = ns;
        cap = nc;
    }
    if (seen[node])
        return false;
    seen[node] = 1;
    return true;
}

uint32_t sym_trace_len(void) { return n_trace; }
uint32_t sym_node_count(void) { return n_nodes; }

void sym_node_info(uint32_t id, int *op, int *kind, uint32_t *a, uint32_t *b, double *c)
{
    SymNode *n = &nodes[id];
    *op = n->op;
    *kind = n->kind;
    *a = n->a;
    *b = n->b;
    *c = n->c;
}

const char *sym_str_get(uint32_t idx, size_t *len)
{
    if (idx >= n_strs) return NULL;
    *len = strs[idx].len;
    return strs[idx].s;
}

uint32_t sym_var_count(void) { return n_vars; }
const char *sym_var_name(uint32_t i) { return vars[i].name; }
int sym_var_kind(uint32_t i) { return vars[i].kind; }

int sym_var_concrete(uint32_t i, double *d, const char **s, size_t *len)
{
    if (vars[i].str >= 0) {
        *s = strs[vars[i].str].s;
        *len = strs[vars[i].str].len;
        return 1;
    }
    *d = vars[i].concrete;
    return 0;
}

void sym_cp_set(const char *spec)
{
    free(cps);
    cps = NULL;
    n_cps = cp_next = 0;
    if (!spec || !strcmp(spec, "-")) return;
    uint32_t cap = 8;
    cps = malloc(cap * sizeof(uint32_t));
    for (const char *p = spec; *p;) {
        char *end;
        unsigned long v = strtoul(p, &end, 10);
        if (end == p) break;
        if (n_cps == cap) {
            cap *= 2;
            cps = realloc(cps, cap * sizeof(uint32_t));
        }
        cps[n_cps++] = (uint32_t)v;
        p = *end == ',' ? end + 1 : end;
    }
}

bool sym_cp_take(void)
{
    while (cp_next < n_cps && cps[cp_next] < n_trace) cp_next++;
    if (cp_next < n_cps && cps[cp_next] == n_trace) {
        cp_next++;
        return true;
    }
    return false;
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

/* A JS string value in the engine's UTF-8, which writes a lone surrogate as
   three bytes (ED A0..BF xx). Decoders reject those, so they go out as a
   \u escape, which JSON.parse turns back into the surrogate. */
static void put_strn(FILE *f, const char *s, size_t len)
{
    fputc('"', f);
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c == '"' || c == '\\') {
            fputc('\\', f);
            fputc(c, f);
        } else if (c < 0x20) {
            fprintf(f, "\\u%04x", c);
        } else if (c == 0xed && i + 2 < len && (unsigned char)s[i + 1] >= 0xa0) {
            fprintf(f, "\\u%04x", 0xd000 | (s[i + 1] & 0x3f) << 6 | (s[i + 2] & 0x3f));
            i += 2;
        } else {
            fputc(c, f);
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
        fprintf(f, ",\"kind\":%d,\"node\":%u,\"at\":%u,\"concrete\":", vars[i].kind, vars[i].node, vars[i].at);
        if (vars[i].str >= 0)
            put_strn(f, strs[vars[i].str].s, strs[vars[i].str].len);
        else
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
    fputs("],\"strs\":[", f);
    for (uint32_t i = 0; i < n_strs; i++) {
        if (i) fputc(',', f);
        put_strn(f, strs[i].s, strs[i].len);
    }
    /* trace: [line, col, pc, node, taken] */
    fputs("],\"trace\":[", f);
    for (uint32_t i = 0; i < n_trace; i++) {
        SymBranch *t = &trace[i];
        fprintf(f, "%s[%d,%d,%u,%u,%d]", i ? "," : "", t->line, t->col, t->pc, t->e, t->taken);
    }
    fputs("],\"pins\":[", f);
    for (uint32_t i = 0; i < n_pins; i++)
        fprintf(f, "%s[%u,%u]", i ? "," : "", pins[i].at, pins[i].node);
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
    fputs("],\"cov\":[", f);
    for (uint32_t i = 0; i < n_cov; i++) {
        uint32_t slot = cov_used[i];
        fprintf(f, "%s%u", i ? "," : "", slot * 8 + cov_class(cov_hits[slot]));
    }
    fprintf(f, "],\"shape\":%u,\"truncated\":%s}", shape,
            truncated ? "true" : "false");
}
