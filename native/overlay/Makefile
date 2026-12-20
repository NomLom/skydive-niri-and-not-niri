CC ?= cc
PKGS = pangocairo cairo json-c
CPPFLAGS += $(shell pkg-config --cflags $(PKGS))
LDLIBS += $(shell pkg-config --libs $(PKGS)) -lm

skydive-ui: PKGS += x11 xext
skydive-ui: skydive-ui.c pointer_sprite.c pointer_sprite.h commands.h drawing.h x11.h
	$(CC) $(CPPFLAGS) -O3 -Wall $(CFLAGS) $(filter %.c,$^) $(LDFLAGS) $(LDLIBS) -o $@

drawing.test: drawing.test.c commands.h drawing.h
	$(CC) $(CPPFLAGS) -O2 -Wall -Wextra $(CFLAGS) $< $(LDFLAGS) $(LDLIBS) -o $@

.PHONY: test
test: drawing.test
	./drawing.test
