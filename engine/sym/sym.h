/*
 * Symbolic expression store and path trace for concolic execution.
 *
 * Each JSValue carries a `sym` id (see quickjs.h). A non-zero id refers to a
 * node in this store describing how the value was computed from symbolic
 * inputs. The interpreter records a trace entry at every conditional branch
 * whose condition has a shadow. The store is process-global: one runtime
 * per process, and each run is a fresh fork of the zygote.
 */
#ifndef CONCOLIC_SYM_H
#define CONCOLIC_SYM_H

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>

/* Kind of value a node denotes. The meaning of a JSValue's shadow also
   depends on the value's tag:
     number/bool/string tag -> the value itself
     object tag (arrays)    -> the array's length (SK_NUM)
     undefined/null tag     -> "the optional value is present" (SK_BOOL);
                               the value is an absent-value handle */
typedef enum SymKind {
    SK_NUM = 0,
    SK_BOOL = 1,
    SK_STR = 2,
} SymKind;

/* Keep in sync with packages/core/src/sym.ts (SymOp). */
typedef enum SymOp {
    S_VAR = 1,  /* a = var index */
    S_NUM,      /* c = constant */
    S_BOOL,     /* c = 0/1 */
    S_ADD, S_SUB, S_MUL, S_DIV, S_MOD, S_POW,
    S_NEG,      /* unary */
    S_TONUM,    /* unary: ToNumber (identity on numbers, 0/1 on bools) */
    S_BNOT,     /* unary ~ */
    S_SHL, S_SAR, S_SHR, S_BAND, S_BOR, S_BXOR,
    S_LT, S_LE, S_GT, S_GE,
    S_EQ, S_NE, S_SEQ, S_SNE,
    S_LNOT,     /* unary ! */
    /* M2: strings and builtins */
    S_STR,      /* c = index into the string table */
    S_PAIR,     /* (a, b) argument pair for 3-operand ops */
    S_STRLEN,   /* a.length */
    S_STRAT,    /* a[b], a.charAt(b) */
    S_AT,       /* a.at(b): negative b counts from the end */
    S_CHARCODE, /* a.charCodeAt(b) */
    S_INDEXOF,  /* a.indexOf(PAIR(t, from)) */
    S_INCLUDES, /* a.includes(b) */
    S_STARTS,   /* a.startsWith(b) */
    S_ENDS,     /* a.endsWith(b) */
    S_SLICE,    /* a.slice(PAIR(start, end)) */
    S_SUBSTRING,/* a.substring(PAIR(start, end)) */
    S_TOSTR,    /* String(a) */
    S_STRTOINT, /* Number(a) / parseInt(a) for digit strings */
    S_FLOOR, S_CEIL, S_TRUNC, S_ABS,
    S_MIN, S_MAX,
    /* M4 */
    S_STRIDX,   /* a[b] on a string (undefined when out of range) */
    S_ISDIGITS, /* a is a non-empty string of ASCII digits */
    S_PARSEINT, /* parseInt(a) (S_STRTOINT is Number(a)) */
    S_LASTINDEXOF, /* a.lastIndexOf(PAIR(t, from)) */
    S_LOWER,    /* a.toLowerCase() */
    S_UPPER,    /* a.toUpperCase() */
    S_RETEST,   /* PAIR(STR pattern, NUM flags).test(a), no g/y flags */
    S_FROMCHARCODE, /* String.fromCharCode(a), one code */
    S_OP_COUNT
} SymOp;

/* true once any symbolic input exists in this process */
extern bool sym_active;
/* set by natives that intentionally return a symbolic value */
extern bool sym_keep_ret;

uint32_t sym_var(const char *name, SymKind kind, double concrete);
/* While on, a variable named like an existing one is that variable (its node
   is returned, nothing is added): a harness building one input twice, for two
   versions of the target, gets one set of variables. Off at the start of
   every run. */
void sym_reuse(bool on);
/* vars carry the trace length at creation ("at") for resume pins */
uint32_t sym_var_str(const char *name, const char *s, size_t len);
uint32_t sym_num(double v);
uint32_t sym_str(const char *s, size_t len);
uint32_t sym_bool(int b);
uint32_t sym_node(SymOp op, SymKind kind, uint32_t a, uint32_t b);
SymKind sym_kind(uint32_t id);
/* optional inputs: links variable node `var` to its "present" variable */
void sym_link_presence(uint32_t var, uint32_t pres);
/* the "present" variable linked to node `id` (a variable), or 0 */
uint32_t sym_presence(uint32_t id);

/* condition `e` evaluated to `taken` at bundle position line:col (pc in fn) */
void sym_branch(int line, int col, uint32_t pc, uint32_t e, int taken);
/* ---- coverage of every conditional jump, symbolic condition or not ------ */
/* The trace only has branches on symbolic data. Where symbolic tracking is
   lost, or code branches on values derived from the input, this is what tells
   the controller that a run got somewhere new. */
#define SYM_COV_SIZE (1u << 16)
/* on while a run executes the target (not while it builds the inputs) */
extern bool sym_cov_on;
/* counts one execution of the branch side hashed to `key` */
void sym_cover(uint32_t key);

/* ---- shape: which way a run went where no input is in sight ------------- */
/* A parser branches on token kinds: concrete values, picked by earlier
   symbolic branches. The shape is a fingerprint of the branches on concrete
   values, in order, taken while sym_cov_on, so the controller can tell inputs
   the program treats alike from ones that took it somewhere new. */
/* mixes in one branch side, hashed to `key` */
void sym_shape_add(uint32_t key);

/* informational: symbolic data was lost or not modeled at line:col */
void sym_event(const char *kind, const char *detail, int line, int col);

/* Pins: boolean nodes that held when symbolic data was concretized (the
   value stayed the same afterwards). A resumed run is only sound for
   inputs that satisfy every pin recorded before its checkpoint. */
void sym_pin(uint32_t bool_node);
/* true the first time `node` is asked about. One pin per node is enough:
   its value does not change within a run, and the first pin is the earliest. */
bool sym_pin_first(uint32_t node);

/* ---- accessors for the resume evaluator ---- */
uint32_t sym_trace_len(void);
uint32_t sym_node_count(void);
void sym_node_info(uint32_t id, int *op, int *kind, uint32_t *a, uint32_t *b, double *c);
const char *sym_str_get(uint32_t idx, size_t *len);
uint32_t sym_var_count(void);
const char *sym_var_name(uint32_t i);
int sym_var_kind(uint32_t i);
/* concrete value at creation: number/bool in *d, or string (returns 1) */
int sym_var_concrete(uint32_t i, double *d, const char **s, size_t *len);

/* ---- checkpoints ---- */
/* comma-separated trace depths at which to checkpoint ("-" for none) */
void sym_cp_set(const char *spec);
/* true if the next symbolic branch (trace index sym_trace_len()) is a
   requested checkpoint; consumes the request */
bool sym_cp_take(void);

struct JSContext;
typedef struct SymHostHooks {
    /* Fork a suspended state at trace depth `depth`. Returns NULL in the
       original process (which continues its run), or a malloc'd resume
       payload (JSON) in a resumed run forked from the state. */
    char *(*checkpoint)(struct JSContext *ctx, uint32_t depth);
    /* the resumed run could not be set up: report and exit */
    void (*resume_failed)(struct JSContext *ctx, const char *why);
} SymHostHooks;
void JS_SymSetHostHooks(const SymHostHooks *hooks);

/* {"vars":[..],"nodes":[..],"strs":[..],"trace":[..],"events":[..],
    "cov":[..],"shape":n,"truncated":b}; each cov entry is
    slot * 8 + hit class (1, 2, 3, 4-7, 8-15, 16-31, 32-127, 128+
    executions) */
void sym_dump_json(FILE *f);

/* The next time the function object `func` collects its rest arguments,
   and if there are `count` of them, the array gets the shadow `sym` (their
   number). */
void JS_SymSetRest(const void *func, uint32_t sym, int count);

/* Functions from the file `name` (the JS prelude) are not traced: branches
   in them are not recorded and events are attributed to their caller. */
struct JSContext;
void JS_SymSetSkipFilename(struct JSContext *ctx, const char *name);

#endif
