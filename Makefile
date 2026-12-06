# Build for the patched QuickJS-ng engine and the ccrun host.
# Plain make (no cmake needed): `make` builds build/ccrun.

CC      ?= cc
BUILD   := build
QJS_DIR := engine/quickjs-ng
SYM_DIR := engine/sym

OPT     ?= -O2
CFLAGS  := $(OPT) -g -std=gnu11 -funsigned-char \
           -Wall -Wno-sign-compare -Wno-unused-parameter -Wno-implicit-fallthrough \
           -Wno-missing-field-initializers -Wno-unused-but-set-variable \
           -D_GNU_SOURCE -DQUICKJS_NG_BUILD -I$(QJS_DIR) -I$(SYM_DIR) -I$(BUILD)
LDLIBS  := -lm

QJS_SRCS := dtoa.c libregexp.c libunicode.c quickjs.c
SYM_SRCS := sym.c
QJS_OBJS := $(patsubst %.c,$(BUILD)/qjs/%.o,$(QJS_SRCS)) $(patsubst %.c,$(BUILD)/qjs/%.o,$(SYM_SRCS))

.PHONY: all clean test-engine
all: $(BUILD)/ccrun

$(BUILD)/qjs/%.o: $(QJS_DIR)/%.c $(wildcard $(QJS_DIR)/*.h) $(SYM_DIR)/sym.h | $(BUILD)/qjs
	$(CC) $(CFLAGS) -c -o $@ $<

$(BUILD)/qjs/%.o: $(SYM_DIR)/%.c $(SYM_DIR)/sym.h | $(BUILD)/qjs
	$(CC) $(CFLAGS) -c -o $@ $<

$(BUILD)/libqjs.a: $(QJS_OBJS)
	rm -f $@ && ar rcs $@ $^

# The JS prelude is embedded into the host as a C byte array.
$(BUILD)/prelude.h: host/prelude.js | $(BUILD)
	cd host && xxd -i prelude.js > ../$@

# The models (JS stand-ins for natives the engine cannot follow) likewise.
$(BUILD)/models.h: host/models.js | $(BUILD)
	cd host && xxd -i models.js > ../$@

$(BUILD)/ccrun: host/ccrun.c $(BUILD)/prelude.h $(BUILD)/models.h $(BUILD)/libqjs.a $(SYM_DIR)/sym.h
	$(CC) $(CFLAGS) -o $@ host/ccrun.c $(BUILD)/libqjs.a $(LDLIBS)

# Upstream test runner linked against the patched engine.
RUN262_SRCS := $(QJS_DIR)/run-test262.c $(QJS_DIR)/quickjs-libc.c
$(BUILD)/run-test262: $(RUN262_SRCS) $(BUILD)/libqjs.a
	$(CC) $(CFLAGS) -o $@ $(RUN262_SRCS) $(BUILD)/libqjs.a $(LDLIBS) -lpthread

# Concrete-semantics regression check: the shadow field must not change
# what ordinary JS does. Runs QuickJS-ng's tests/ directory like upstream.
test-engine: $(BUILD)/run-test262
	sh scripts/test-engine.sh $(BUILD)/run-test262

$(BUILD) $(BUILD)/qjs:
	mkdir -p $@

clean:
	rm -rf $(BUILD)
