#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include "drawing.h"

static uint32_t pixel(int x, int y) {
    cairo_surface_flush(drawing_layer);
    unsigned char *data = cairo_image_surface_get_data(drawing_layer);
    return ((uint32_t *)(data + y * cairo_image_surface_get_stride(drawing_layer)))[x];
}

int main(void) {
    assert(scene_render("{\"width\":100,\"height\":100,\"canvases\":[],\"shapes\":["
        "{\"kind\":\"fill\",\"points\":[{\"x\":10,\"y\":10},{\"x\":40,\"y\":40}],\"fill\":\"#ff0000\"},"
        "{\"kind\":\"eraser\",\"points\":[{\"x\":20,\"y\":15},{\"x\":20,\"y\":30}],\"width\":4},"
        "{\"kind\":\"circle\",\"points\":[{\"x\":70,\"y\":70}],\"radius\":10,\"end\":360,\"fill\":\"#00ff00\"},"
        "{\"kind\":\"label\",\"points\":[{\"x\":5,\"y\":50}],\"text\":\"Hi\",\"size\":16,\"stroke\":\"#ffffff\"}"
        "]}", 200, 200));
    assert(pixel(25, 25) == 0xffff0000);
    assert(pixel(40, 40) == 0);
    assert(pixel(140, 140) == 0xff00ff00);
    int glyph = 0;
    for (int x = 10; x < 80; ++x)
        for (int y = 100; y < 150; ++y) glyph += pixel(x, y) != 0;
    assert(glyph > 0);
    assert(!scene_render("{}", 200, 200));
    assert(pixel(140, 140) == 0xff00ff00);
    assert(scene_render("{\"width\":100,\"height\":100,\"canvases\":["
        "{\"x\":20,\"y\":20,\"width\":10,\"height\":10,\"id\":\"c\"}],\"shapes\":["
        "{\"kind\":\"fill\",\"canvas\":\"c\",\"points\":[{\"x\":0,\"y\":0},{\"x\":40,\"y\":40}],"
        "\"fill\":\"#0000ff\"}]}", 100, 100));
    assert(pixel(25, 25) == 0xff0000ff);
    assert(pixel(35, 35) == 0);
    assert(scene_render("{\"width\":100,\"height\":100,\"shapes\":[],\"canvases\":[]}", 100, 100));
    assert(pixel(25, 25) == 0);
    cairo_surface_destroy(drawing_layer);
    puts("Drawing pixels, scaling, eraser, text, canvas clipping and clear passed");
}
