export interface ProjectConversation {
  id: string;
  title: string;
  updatedAt: string;
  workspaces?: string[];
  parentId?: string | null;
  project?: { id: string; name: string };
}

export function recentConversations<T extends ProjectConversation>(rows: readonly T[]): T[] {
  const time = (value: string) => Date.parse(value) || 0;
  return [...rows].sort((a, b) => time(b.updatedAt) - time(a.updatedAt) || a.id.localeCompare(b.id));
}

export function conversationWorkspaces(row: ProjectConversation, all: readonly ProjectConversation[]): string[] {
  const visited = new Set<string>();
  let current: ProjectConversation | undefined = row;
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    const paths = (current.workspaces ?? []).filter(path => typeof path === "string" && /^(?:[A-Za-z]:[\\/]|\/)/u.test(path));
    if (paths.length) return [...new Map(paths.map(path => [workspaceKey(path), path])).values()];
    current = current.parentId ? all.find(item => item.id === current!.parentId) : undefined;
  }
  return [];
}

function workspaceKey(path: string): string {
  const normalized = path.replace(/\\/gu, "/").replace(/\/+$/u, "");
  return /^[A-Za-z]:/u.test(normalized) ? normalized.toLowerCase() : normalized;
}

export function groupAntigravityProjects<T extends ProjectConversation>(rows: readonly T[], all: readonly T[] = rows, projects: readonly { id: string; name: string }[] = []) {
  const groups = new Map<string, { id: string; name: string; path: string | null; conversations: T[] }>();
  for (const project of projects) if (project.id && project.name && project.id !== "outside-of-project") groups.set(`project:${project.id}`, { id: `project:${project.id}`, name: project.name, path: null, conversations: [] });
  for (const row of recentConversations(rows)) {
    const paths = conversationWorkspaces(row, all);
    const project = conversationProject(row, all);
    const targets = project ? [{ id: project.id === "outside-of-project" ? "unassigned" : `project:${project.id}`, name: project.id === "outside-of-project" ? "未归属项目" : project.name, path: null }] : (paths.length ? paths : [null]).map(path => ({ id: path === null ? "unassigned" : workspaceKey(path), name: path === null ? "未归属项目" : path.replace(/[\\/]+$/u, "").split(/[\\/]/u).at(-1) || path, path }));
    for (const target of targets) {
      const { id } = target;
      const group = groups.get(id) ?? { ...target, conversations: [] };
      if (!group.conversations.some(item => item.id === row.id)) group.conversations.push(row);
      groups.set(id, group);
    }
  }
  return [...groups.values()].sort((a, b) => a.id === "unassigned" ? 1 : b.id === "unassigned" ? -1 : (Date.parse(b.conversations[0]?.updatedAt) || 0) - (Date.parse(a.conversations[0]?.updatedAt) || 0) || a.name.localeCompare(b.name, "zh-CN"));
}

export function conversationProject(row: ProjectConversation, all: readonly ProjectConversation[]) {
  const visited = new Set<string>();
  let current: ProjectConversation | undefined = row;
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    if (current.project?.id && current.project.name) return current.project;
    current = current.parentId ? all.find(item => item.id === current!.parentId) : undefined;
  }
  return undefined;
}
