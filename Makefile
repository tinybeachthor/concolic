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
QJS_OBJS := $(patsubst %.c,$(BUILD)/qjs/%.o,$(QJS_SRCS))

.PHONY: all clean
all: $(BUILD)/ccrun

$(BUILD)/qjs/%.o: $(QJS_DIR)/%.c $(wildcard $(QJS_DIR)/*.h) | $(BUILD)/qjs
	$(CC) $(CFLAGS) -c -o $@ $<

$(BUILD)/libqjs.a: $(QJS_OBJS)
	rm -f $@ && ar rcs $@ $^

# The JS prelude is embedded into the host as a C byte array.
$(BUILD)/prelude.h: host/prelude.js | $(BUILD)
	cd host && xxd -i prelude.js > ../$@

$(BUILD)/ccrun: host/ccrun.c $(BUILD)/prelude.h $(BUILD)/libqjs.a
	$(CC) $(CFLAGS) -o $@ host/ccrun.c $(BUILD)/libqjs.a $(LDLIBS)

$(BUILD) $(BUILD)/qjs:
	mkdir -p $@

clean:
	rm -rf $(BUILD)
