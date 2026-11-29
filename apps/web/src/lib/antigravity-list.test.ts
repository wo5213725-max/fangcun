import test from "node:test";
import assert from "node:assert/strict";
import { conversationWorkspaces, groupAntigravityProjects, recentConversations } from "./antigravity-list";

test("recent sorts by update and groups Windows aliases without merging different drives", () => {
  const rows = [
    { id: "a", title: "old", updatedAt: "2026-11-01", workspaces: ["C:\\Project\\Film", "c:/project/film/"] },
    { id: "b", title: "new", updatedAt: "2026-11-03", workspaces: ["D:\\Project\\Film"] },
    { id: "c", title: "middle", updatedAt: "2026-11-02", workspaces: ["C:\\Project\\Film"] },
  ];
  assert.deepEqual(recentConversations(rows).map(row => row.id), ["b", "c", "a"]);
  const groups = groupAntigravityProjects(rows);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map(group => group.conversations.map(row => row.id)), [["b"], ["c", "a"]]);
  assert.equal(groups[0].name, groups[1].name);
});

test("children inherit actual parent workspaces and missing or cyclic metadata stays unassigned", () => {
  const rows = [
    { id: "parent", title: "parent", updatedAt: "2026-11-01", workspaces: ["G:\\SOP"] },
    { id: "child", title: "child", updatedAt: "2026-11-02", parentId: "parent" },
    { id: "loop", title: "loop", updatedAt: "2026-11-03", parentId: "loop" },
  ];
  assert.deepEqual(conversationWorkspaces(rows[1], rows), ["G:\\SOP"]);
  assert.deepEqual(conversationWorkspaces(rows[2], rows), []);
  const groups = groupAntigravityProjects(rows);
  assert.equal(groups.at(-1)?.name, "未归属项目");
  assert.deepEqual(groups[0].conversations.map(row => row.id), ["child", "parent"]);
});

test("multi-root conversations appear once under each genuine workspace", () => {
  const rows = [{ id: "one", title: "multi", updatedAt: "invalid", workspaces: ["G:/A", "G:/B", "relative/path"] }];
  assert.equal(groupAntigravityProjects(rows).length, 2);
  assert.equal(groupAntigravityProjects(rows).every(group => group.conversations.length === 1), true);
});

test("native project identity takes precedence over folders and is inherited by children", () => {
  const rows = [
    { id: "a", title: "A", updatedAt: "2026-11-01", project: { id: "p1", name: "电影项目" }, workspaces: ["G:/same"] },
    { id: "b", title: "B", updatedAt: "2026-11-02", project: { id: "p2", name: "另一个项目" }, workspaces: ["G:/same"] },
    { id: "c", title: "C", updatedAt: "2026-11-03", parentId: "a" },
  ];
  const groups = groupAntigravityProjects(rows);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].name, "电影项目");
  assert.deepEqual(groups[0].conversations.map(row => row.id), ["c", "a"]);
});

test("empty native projects remain visible and outside-project membership is explicit", () => {
  const rows = [{ id: "a", title: "a", updatedAt: "2026-11-01", project: { id: "outside-of-project", name: "Outside of Project" }, workspaces: ["G:/SOP"] }];
  const groups = groupAntigravityProjects(rows, rows, [{ id: "empty", name: "待开始" }]);
  assert.equal(groups[0].name, "待开始");
  assert.equal(groups[0].conversations.length, 0);
  assert.equal(groups[1].name, "未归属项目");
  assert.equal(groups.some(group => group.name === "SOP"), false);
});
