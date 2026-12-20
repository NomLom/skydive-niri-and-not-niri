CC ?= cc
PKGS = pangocairo cairo glib-2.0 json-c
CPPFLAGS += $(shell pkg-config --cflags $(PKGS))
LDLIBS += $(shell pkg-config --libs $(PKGS)) -lm

skydive-ui: PKGS += x11 xext
skydive-ui: skydive-ui.c pointer_sprite.c pointer_sprite.h commands.h drawing.h x11.h | translations
	$(CC) $(CPPFLAGS) -O3 -Wall $(CFLAGS) $(filter %.c,$^) $(LDFLAGS) $(LDLIBS) -o $@

.PHONY: translations
translations:
	$(MAKE) -C ../../po

drawing.test: drawing.test.c commands.h drawing.h
	$(CC) $(CPPFLAGS) -O2 -Wall -Wextra $(CFLAGS) $< $(LDFLAGS) $(LDLIBS) -o $@

.PHONY: test
test: drawing.test
	$(MAKE) -C ../../po check
	./drawing.test
