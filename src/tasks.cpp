#include "tasks.hpp"
TaskStore::Selection TaskStore::selected(const Selection &s, const Tasks &table) {
  if (!s.task)
    return s;
  auto it = table.find(TaskId::parse(s.task->row.at("id")));
  if (it != table.end() && it->second.since == s.task->since)
    return {s.local, it->second};
  return {};
}

Json TaskStore::title() const {
  auto s = selected(*selection, *tasks);
  return s.task ? Json(field(s.task->row, "title", field(s.task->row, "request"))) : nil;
}
void TaskStore::refresh(const History &sync, bool initial) {
  auto table = std::make_shared<Tasks>();
  std::optional<Remote> activated;
  for (auto &row : sync.snapshot.at("tasks").as_array()) {
    auto k = TaskId::parse(row.at("id"));
    auto it = tasks->find(k);
    bool same = it != tasks->end() && get(row, "state") == get(it->second.row, "state") &&
                get(row, "submission_id") == get(it->second.row, "submission_id");
    Remote r{row, same ? it->second.since : sync.revision()};
    (*table)[k] = r;
    if (!activated && get(row, "state") == "active" && (initial || !same))
      activated = r;
  }
  tasks = table;
  if (initial || activated)
    selection = std::make_shared<Selection>(
        Selection{activated ? db.local(get(activated->row, "submission_id")) : nil, activated});
}

void TaskStore::submit(string id, string text, string sub) {
  double now = g_get_real_time() / 1e6;
  db.query("INSERT INTO tasks(session_id,request,submission_id,source,state,created,activated) "
           "VALUES(?,?,?,'text','active',?,?)",
           {id, text, sub, now, now});
  selection = std::make_shared<Selection>(Selection{db.local(Json(sub)), {}});

  db.log(id, "input.text.append", Object{{"submission_id", sub}}, selection->local);
}
bool TaskStore::reject(string sub) {
  auto local = db.local(Json(sub));
  if (local.is_null())
    return false;
  db.query("UPDATE tasks SET state='dismissed',deactivated=? WHERE id=?", {g_get_real_time() / 1e6, local});
  if (local != selected(*selection, *tasks).local)
    return false;
  selection = std::make_shared<Selection>();
  return true;
}
Json TaskStore::local(const Snapshot &b, CommandKind type, std::optional<TaskId> target) const {
  if (!targetsTask(type))
    return selected(*b.selection, *b.tasks).local;
  if (!target)
    return nil;
  auto it = b.tasks->find(*target);
  return it == b.tasks->end() ? nil : db.local(get(it->second.row, "submission_id"));
}
bool TaskStore::complete(const Snapshot &b, CommandKind type, std::optional<TaskId> target, Json local) {
  auto sel = selected(*b.selection, *b.tasks);
  bool targeted = targetsTask(type);
  if (targeted && !target)
    return false;
  auto it = target ? b.tasks->find(*target) : b.tasks->end();
  if (type == CommandKind::ActivateTask) {
    if (it == b.tasks->end())
      return false;
    db.query("UPDATE tasks SET state='active',activated=?,deactivated=NULL WHERE id=?",
             {g_get_real_time() / 1e6, local});
    *b.selection = {local, it->second};
  } else if (targeted || type == CommandKind::Finish) {
    db.query("UPDATE tasks SET state=?,deactivated=? WHERE id=?",
             {type == CommandKind::DismissTask ? "dismissed" : "done", g_get_real_time() / 1e6, local});
    if (targeted && (!sel.task || target != TaskId::parse(sel.task->row.at("id"))) &&
        (local.is_null() || sel.local != local))
      return false;
    *b.selection = {};

    return b.selection == selection;
  }
  return false;
}
