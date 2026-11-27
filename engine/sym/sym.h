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

typedef enum SymKind {
    SK_NUM = 0,
    SK_BOOL = 1,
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
    S_OP_COUNT
} SymOp;

/* true once any symbolic input exists in this process */
extern bool sym_active;
/* set by natives that intentionally return a symbolic value */
extern bool sym_keep_ret;

uint32_t sym_var(const char *name, SymKind kind, double concrete);
uint32_t sym_num(double v);
uint32_t sym_bool(int b);
uint32_t sym_node(SymOp op, SymKind kind, uint32_t a, uint32_t b);
SymKind sym_kind(uint32_t id);

/* condition `e` evaluated to `taken` at bundle position line:col (pc in fn) */
void sym_branch(int line, int col, uint32_t pc, uint32_t e, int taken);
/* informational: symbolic data was lost or not modeled at line:col */
void sym_event(const char *kind, const char *detail, int line, int col);

/* {"vars":[..],"nodes":[..],"trace":[..],"events":[..],"truncated":b} */
void sym_dump_json(FILE *f);

#endif
