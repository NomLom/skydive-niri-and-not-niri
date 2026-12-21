#pragma once
#include "json.hpp"
struct Drawings {
  int w, h;
  Array shapes, panels, clip, polygon;
  Json selecting, bg;
  std::map<string, Json> cursors;
  std::deque<string> closed;
  Object scene() const;
  Json edit(string type, const Object &cmd);
  void ink(const Object &, Json target, Json id);
  void animate(const Drawings &old, double speed, std::function<void(const Object &)> render,
               std::function<void(int)> wait);
};
inline string commandType(string type) {
  return type.starts_with("computer.") ? type.substr(9) : type;
}
inline bool drawing(string_view t) {
  return one(t, {"box", "fill", "rect", "line", "circle", "arc", "polyline", "platter", "label", "canvas",
                 "canvas.list", "ink", "annotations.clear"});
}
inline Object xy(double x, double y) {
  return {{"x", x}, {"y", y}};
}
